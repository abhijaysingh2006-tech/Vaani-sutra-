import asyncio
import hashlib
import json
import logging
import random
import sqlite3
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

logger = logging.getLogger("vaani_sutra")

import httpx

from app.ayush_codebook import load_ayush_codebook
from app.clinical_logic import (
    enrich_ocr_items_with_ids,
    mark_provenance_edited,
    sort_ocr_documents,
)
from app.config import get_settings
from app.schemas import (
    ClinicalMode,
    DualCodeRef,
    DualCodeResolved,
    IntakeStage,
    InterviewStage,
    LanguageCode,
    MedicationFhirStatus,
    OcrResponse,
    PatientConfirmationStatus,
    SessionOut,
    SessionStatus,
    StructuredSummary,
    UnresolvedQuestion,
    VitalsData,
)
from app.vital_rules import evaluate_vital_red_flags


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _utc_iso(dt: Optional[datetime] = None) -> str:
    return (dt or _utc_now()).isoformat()


def _generate_token(prefix: str = "P", digits: int = 4) -> str:
    low = 10 ** (digits - 1)
    high = (10**digits) - 1
    return f"{prefix}-{random.randint(low, high)}"


class SignedLockError(Exception):
    """Raised when mutating an already-signed session."""


class VersionConflictError(Exception):
    """Raised on optimistic concurrency version mismatch, carrying latest session."""

    def __init__(self, latest: SessionOut) -> None:
        super().__init__(f"Version conflict: current {latest.version}")
        self.latest = latest


class SignBlockersError(Exception):
    """Raised when Approve & Sign is blocked by unacknowledged red flags or unverified OCR."""

    def __init__(self, blockers: list[dict[str, str]]) -> None:
        super().__init__("Sign blocked")
        self.blockers = blockers


def compute_content_hash(
    summary: StructuredSummary,
    ocr: OcrResponse,
    *,
    acknowledged_by: Optional[str] = None,
    acknowledged_at: Optional[str] = None,
    version: Optional[int] = None,
    approved_at: Optional[str] = None,
    signed_by_name: Optional[str] = None,
    signed_by_hpr_id: Optional[str] = None,
    dual_codes: Optional[list[dict[str, Any]]] = None,
    codebook_version: Optional[str] = None,
    abha_address: Optional[str] = None,
    vitals: Optional[dict[str, Any]] = None,
    vital_flags: Optional[list[dict[str, Any]]] = None,
) -> str:
    verified_docs = []
    for doc in ocr.documents:
        verified_meds = [m.model_dump() for m in doc.medications if m.review_status in ("verified", "edited")]
        verified_kfs = [f.model_dump() for f in doc.key_findings if f.review_status in ("verified", "edited")]
        if verified_meds or verified_kfs:
            verified_docs.append({"date": doc.date, "type": doc.type, "medications": verified_meds, "key_findings": verified_kfs})
    payload = json.dumps(
        {
            "summary": summary.model_dump(),
            "verified_ocr": verified_docs,
            "acknowledgements": {"acknowledged_by": acknowledged_by, "acknowledged_at": acknowledged_at},
            "signer": {"signed_by_name": signed_by_name, "signed_by_hpr_id": signed_by_hpr_id},
            "dual_codes": dual_codes or [],
            "codebook_version": codebook_version,
            "abha_address": abha_address,
            "vitals": vitals,
            "vital_flags": vital_flags or [],
            "version": version,
            "approved_at": approved_at,
        },
        sort_keys=True,
        ensure_ascii=False,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


class EventBroadcaster:
    """Simple async fan-out for SSE subscribers."""

    def __init__(self) -> None:
        self._subscribers: set[asyncio.Queue[dict[str, Any]]] = set()

    def subscribe(self) -> asyncio.Queue[dict[str, Any]]:
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=100)
        self._subscribers.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue[dict[str, Any]]) -> None:
        self._subscribers.discard(q)

    async def publish(self, event_type: str, session_id: str) -> None:
        msg = {"type": event_type, "session_id": session_id, "ts": _utc_iso()}
        dead: list[asyncio.Queue[dict[str, Any]]] = []
        for q in list(self._subscribers):
            try:
                q.put_nowait(msg)
            except asyncio.QueueFull:
                dead.append(q)
        for q in dead:
            self._subscribers.discard(q)


broadcaster = EventBroadcaster()


class SessionStore:
    def __init__(self, db_path: Optional[str] = None) -> None:
        settings = get_settings()
        self.db_path = db_path or settings.sqlite_path
        self._use_supabase = settings.use_supabase and db_path is None
        self._supabase_url = settings.supabase_url.rstrip("/")
        self._supabase_key = settings.supabase_secret_key
        self._init_sqlite()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, check_same_thread=False, timeout=5.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout=5000;")
        conn.execute("PRAGMA foreign_keys=ON;")
        conn.execute("PRAGMA secure_delete=ON;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        return conn

    def _wal_checkpoint(self) -> tuple[int, int, int]:
        if self.db_path == ":memory:":
            return (0, 0, 0)
        conn = self._connect()
        try:
            row = conn.execute("PRAGMA wal_checkpoint(TRUNCATE);").fetchone()
            busy = int(row[0]) if row else 0
            if busy == 1:
                logger.warning("SQLite wal_checkpoint(TRUNCATE) reported busy=1; retrying shortly.")
                conn.close()
                time.sleep(0.05)
                conn = self._connect()
                row = conn.execute("PRAGMA wal_checkpoint(TRUNCATE);").fetchone()
                busy = int(row[0]) if row else 0
                if busy == 1:
                    logger.warning("SQLite wal_checkpoint(TRUNCATE) still busy=1 after retry.")
            return (int(row[0]), int(row[1]), int(row[2])) if row else (0, 0, 0)
        finally:
            conn.close()

    def _init_sqlite(self) -> None:
        conn = self._connect()
        try:
            if self.db_path != ":memory:":
                jm_row = conn.execute("PRAGMA journal_mode=WAL;").fetchone()
                jm_val = str(jm_row[0]).lower() if jm_row else ""
                if jm_val != "wal":
                    logger.warning("SQLite journal_mode is '%s' instead of 'wal' (path=%s).", jm_val, self.db_path)
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS sessions (
                    id TEXT PRIMARY KEY,
                    token TEXT NOT NULL,
                    language TEXT NOT NULL,
                    mode TEXT NOT NULL,
                    status TEXT NOT NULL,
                    red_flag INTEGER NOT NULL DEFAULT 0,
                    red_flag_reason TEXT,
                    summary_json TEXT NOT NULL,
                    ocr_json TEXT NOT NULL,
                    history_json TEXT NOT NULL DEFAULT '[]',
                    provenance_json TEXT NOT NULL DEFAULT '{}',
                    unresolved_json TEXT NOT NULL DEFAULT '[]',
                    triage_audit_json TEXT NOT NULL DEFAULT '[]',
                    patient_confirmation TEXT,
                    patient_confirmation_at TEXT,
                    correction_used INTEGER NOT NULL DEFAULT 0,
                    body_map_used INTEGER NOT NULL DEFAULT 0,
                    site_locked INTEGER NOT NULL DEFAULT 0,
                    acknowledged_by TEXT,
                    acknowledged_at TEXT,
                    stage TEXT NOT NULL DEFAULT 'CHIEF_COMPLAINT',
                    turn_count INTEGER NOT NULL DEFAULT 0,
                    consent_version TEXT,
                    consent_at TEXT,
                    version INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    approved_by TEXT,
                    approved_at TEXT,
                    signed_by_name TEXT,
                    signed_by_hpr_id TEXT,
                    dual_codes_json TEXT NOT NULL DEFAULT '[]',
                    codebook_version TEXT,
                    abha_address TEXT,
                    vitals_json TEXT,
                    vital_flags_json TEXT NOT NULL DEFAULT '[]',
                    content_hash TEXT,
                    fhir_bundle_id TEXT,
                    fhir_bundle_json TEXT,
                    red_flag_at TEXT,
                    awaiting_since TEXT,
                    is_sample INTEGER NOT NULL DEFAULT 0,
                    patient_age TEXT,
                    patient_gender TEXT,
                    doctor_preference TEXT,
                    intake_stage TEXT
                );
                """
            )
            # Safe migrations for pre-existing DBs
            existing_cols = {r["name"] for r in conn.execute("PRAGMA table_info(sessions)").fetchall()}
            migrations = [
                ("provenance_json", "TEXT NOT NULL DEFAULT '{}'"),
                ("unresolved_json", "TEXT NOT NULL DEFAULT '[]'"),
                ("triage_audit_json", "TEXT NOT NULL DEFAULT '[]'"),
                ("patient_confirmation", "TEXT"),
                ("patient_confirmation_at", "TEXT"),
                ("correction_used", "INTEGER NOT NULL DEFAULT 0"),
                ("body_map_used", "INTEGER NOT NULL DEFAULT 0"),
                ("site_locked", "INTEGER NOT NULL DEFAULT 0"),
                ("acknowledged_by", "TEXT"),
                ("acknowledged_at", "TEXT"),
                ("fhir_bundle_json", "TEXT"),
                ("red_flag_at", "TEXT"),
                ("awaiting_since", "TEXT"),
                ("is_sample", "INTEGER NOT NULL DEFAULT 0"),
                ("patient_age", "TEXT"),
                ("patient_gender", "TEXT"),
                ("doctor_preference", "TEXT"),
                ("intake_stage", "TEXT"),
                ("signed_by_name", "TEXT"),
                ("signed_by_hpr_id", "TEXT"),
                ("dual_codes_json", "TEXT NOT NULL DEFAULT '[]'"),
                ("codebook_version", "TEXT"),
                ("abha_address", "TEXT"),
                ("vitals_json", "TEXT"),
                ("vital_flags_json", "TEXT NOT NULL DEFAULT '[]'"),
            ]
            for col_name, col_def in migrations:
                if col_name not in existing_cols:
                    conn.execute(f"ALTER TABLE sessions ADD COLUMN {col_name} {col_def}")
            # Deduplicate any legacy duplicate tokens before creating UNIQUE index
            dup_rows = conn.execute(
                """
                SELECT id FROM sessions
                WHERE rowid NOT IN (SELECT MIN(rowid) FROM sessions GROUP BY token)
                """
            ).fetchall()
            for dr in dup_rows:
                conn.execute(
                    "UPDATE sessions SET token = ? WHERE id = ?",
                    (_generate_token("P", 5), dr["id"]),
                )
            conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token);")
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS request_ledger (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                    client_request_id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    ref_ids_json TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    UNIQUE(session_id, client_request_id)
                );
                """
            )
            conn.commit()
        finally:
            conn.close()

    def purge_expired(self, retention_hours: Optional[int] = None) -> int:
        hours = retention_hours if retention_hours is not None else get_settings().retention_hours
        cutoff = (_utc_now() - timedelta(hours=hours)).isoformat()
        ledger_cutoff = (_utc_now() - timedelta(minutes=15)).isoformat()
        conn = self._connect()
        try:
            conn.execute("DELETE FROM request_ledger WHERE created_at < ?", (ledger_cutoff,))
            cur = conn.execute("DELETE FROM sessions WHERE created_at < ?", (cutoff,))
            conn.commit()
            deleted = cur.rowcount
        finally:
            conn.close()
        self._wal_checkpoint()
        return deleted

    def get_ledger_entry(self, session_id: str, client_request_id: str) -> Optional[dict[str, Any]]:
        conn = self._connect()
        try:
            row = conn.execute(
                "SELECT kind, ref_ids_json, created_at FROM request_ledger WHERE session_id = ? AND client_request_id = ?",
                (session_id, client_request_id),
            ).fetchone()
            if not row:
                return None
            return {
                "kind": row["kind"],
                "ref_ids": json.loads(row["ref_ids_json"] or "{}"),
                "created_at": row["created_at"],
            }
        finally:
            conn.close()

    def save_ledger_entry(
        self,
        session_id: str,
        client_request_id: str,
        kind: str,
        ref_ids: dict[str, Any],
    ) -> None:
        now = _utc_iso()
        ledger_cutoff = (_utc_now() - timedelta(minutes=15)).isoformat()
        conn = self._connect()
        try:
            conn.execute("DELETE FROM request_ledger WHERE created_at < ?", (ledger_cutoff,))
            conn.execute(
                """
                INSERT OR IGNORE INTO request_ledger (session_id, client_request_id, kind, ref_ids_json, created_at)
                VALUES (?, ?, ?, ?, ?)
                """,
                (session_id, client_request_id, kind, json.dumps(ref_ids, ensure_ascii=False), now),
            )
            # Keep at most 20 rows per session
            conn.execute(
                """
                DELETE FROM request_ledger
                WHERE session_id = ? AND id NOT IN (
                    SELECT id FROM request_ledger WHERE session_id = ? ORDER BY id DESC LIMIT 20
                )
                """,
                (session_id, session_id),
            )
            conn.commit()
        finally:
            conn.close()

    def purge_expired_ledger(self, minutes: int = 15) -> int:
        cutoff = (_utc_now() - timedelta(minutes=minutes)).isoformat()
        conn = self._connect()
        try:
            cur = conn.execute("DELETE FROM request_ledger WHERE created_at < ?", (cutoff,))
            conn.commit()
            deleted = cur.rowcount
        finally:
            conn.close()
        self._wal_checkpoint()
        return deleted

    def _row_to_session(self, row: sqlite3.Row) -> SessionOut:
        summary_data = json.loads(row["summary_json"] or "{}")
        ocr_data = json.loads(row["ocr_json"] or '{"documents": []}')
        history_data = json.loads(row["history_json"] or "[]")
        prov_data = json.loads(row["provenance_json"] or "{}")
        unresolved_raw = json.loads(row["unresolved_json"] or "[]")
        triage_audit = json.loads(row["triage_audit_json"] or "[]")

        fhir_bundle_raw = row["fhir_bundle_json"] if "fhir_bundle_json" in row.keys() else None

        return SessionOut(
            id=row["id"],
            token=row["token"],
            language=row["language"],
            mode=row["mode"],
            status=row["status"],
            red_flag=bool(row["red_flag"]),
            red_flag_reason=row["red_flag_reason"],
            summary_json=StructuredSummary.model_validate(summary_data),
            ocr_json=sort_ocr_documents(OcrResponse.model_validate(ocr_data)),
            history_json=history_data,
            provenance_json=prov_data,
            unresolved_json=[UnresolvedQuestion.model_validate(u) for u in unresolved_raw],
            triage_audit_json=triage_audit,
            patient_confirmation=row["patient_confirmation"],
            patient_confirmation_at=row["patient_confirmation_at"],
            correction_used=bool(row["correction_used"]),
            body_map_used=bool(row["body_map_used"]),
            site_locked=bool(row["site_locked"]),
            acknowledged_by=row["acknowledged_by"],
            acknowledged_at=row["acknowledged_at"],
            consent_version=row["consent_version"],
            consent_at=row["consent_at"],
            version=row["version"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
            approved_by=row["approved_by"],
            approved_at=row["approved_at"],
            signed_by_name=row["signed_by_name"] if "signed_by_name" in row.keys() else row["approved_by"],
            signed_by_hpr_id=row["signed_by_hpr_id"] if "signed_by_hpr_id" in row.keys() else None,
            dual_codes_json=[
                DualCodeRef.model_validate(item)
                for item in json.loads(
                    (row["dual_codes_json"] if "dual_codes_json" in row.keys() else "[]") or "[]"
                )
            ],
            dual_codes_resolved=[
                DualCodeResolved.model_validate(item)
                for item in load_ayush_codebook().resolve_items(
                    json.loads((row["dual_codes_json"] if "dual_codes_json" in row.keys() else "[]") or "[]")
                )
            ],
            codebook_version=row["codebook_version"] if "codebook_version" in row.keys() else None,
            abha_address=row["abha_address"] if "abha_address" in row.keys() else None,
            vitals_json=(
                VitalsData.model_validate(json.loads(row["vitals_json"]))
                if ("vitals_json" in row.keys() and row["vitals_json"])
                else None
            ),
            vital_flags_json=json.loads(
                (row["vital_flags_json"] if "vital_flags_json" in row.keys() else "[]") or "[]"
            ),
            turn_count=row["turn_count"],
            content_hash=row["content_hash"],
            fhir_bundle_id=row["fhir_bundle_id"],
            fhir_bundle=json.loads(fhir_bundle_raw) if fhir_bundle_raw else None,
            red_flag_at=row["red_flag_at"] if "red_flag_at" in row.keys() else None,
            awaiting_since=row["awaiting_since"] if "awaiting_since" in row.keys() else None,
            is_sample=bool(row["is_sample"]) if "is_sample" in row.keys() else False,
            patient_age=row["patient_age"] if "patient_age" in row.keys() else None,
            patient_gender=row["patient_gender"] if "patient_gender" in row.keys() else None,
            doctor_preference=row["doctor_preference"] if "doctor_preference" in row.keys() else None,
            intake_stage=row["intake_stage"] if "intake_stage" in row.keys() else None,
        )

    def create_session(
        self,
        language: LanguageCode = "en",
        mode: ClinicalMode = "Integrated",
        consent_version: str = "DPDP-2026-v1",
        consent_at: Optional[str] = None,
        session_id: Optional[str] = None,
        token: Optional[str] = None,
        intake_stage: Optional[IntakeStage] = None,
    ) -> SessionOut:
        now = _utc_iso()
        sid = session_id or str(uuid.uuid4())
        summary = StructuredSummary().model_dump_json()
        ocr = OcrResponse().model_dump_json()

        row = None
        for attempt in range(10):
            digits = 5 if attempt >= 3 else 4
            tok = token or _generate_token("P", digits)
            try:
                with self._connect() as conn:
                    conn.execute(
                        """
                        INSERT INTO sessions (
                            id, token, language, mode, status, red_flag, red_flag_reason,
                            summary_json, ocr_json, history_json, provenance_json, unresolved_json,
                            triage_audit_json, stage, turn_count,
                            consent_version, consent_at, version, created_at, updated_at, is_sample,
                            intake_stage
                        ) VALUES (?, ?, ?, ?, 'in_progress', 0, NULL, ?, ?, '[]', '{}', '[]', '[]', 'CHIEF_COMPLAINT', 0, ?, ?, 1, ?, ?, 0, ?)
                        """,
                        (sid, tok, language, mode, summary, ocr, consent_version, consent_at or now, now, now, intake_stage),
                    )
                    conn.commit()
                    row = conn.execute("SELECT * FROM sessions WHERE id = ?", (sid,)).fetchone()
                break
            except sqlite3.IntegrityError:
                if token is not None or attempt == 9:
                    raise
                continue
        assert row is not None
        session = self._row_to_session(row)
        self._sync_supabase_upsert(session)
        return session

    def get_session(self, session_id: str) -> Optional[SessionOut]:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        if not row:
            return None
        return self._row_to_session(row)

    def get_internal_state(self, session_id: str) -> Optional[dict[str, Any]]:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        if not row:
            return None
        return {
            "session": self._row_to_session(row),
            "history": json.loads(row["history_json"] or "[]"),
            "provenance": json.loads(row["provenance_json"] or "{}"),
            "unresolved": [
                UnresolvedQuestion.model_validate(u)
                for u in json.loads(row["unresolved_json"] or "[]")
            ],
            "triage_audit": json.loads(row["triage_audit_json"] or "[]"),
            "stage": row["stage"],
            "turn_count": row["turn_count"],
            "correction_used": bool(row["correction_used"]),
            "body_map_used": bool(row["body_map_used"]),
            "site_locked": bool(row["site_locked"]),
            "patient_age": row["patient_age"] if "patient_age" in row.keys() else None,
            "patient_gender": row["patient_gender"] if "patient_gender" in row.keys() else None,
            "doctor_preference": row["doctor_preference"] if "doctor_preference" in row.keys() else None,
            "intake_stage": row["intake_stage"] if "intake_stage" in row.keys() else None,
        }

    def update_intake_fields(
        self,
        session_id: str,
        *,
        patient_age: Optional[str] = None,
        patient_gender: Optional[str] = None,
        doctor_preference: Optional[str] = None,
        intake_stage: Optional[IntakeStage] = None,
    ) -> SessionOut:
        now = _utc_iso()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if not row:
                raise KeyError("Session not found")
            new_age = patient_age if patient_age is not None else row["patient_age"]
            new_gender = patient_gender if patient_gender is not None else row["patient_gender"]
            new_pref = doctor_preference if doctor_preference is not None else row["doctor_preference"]
            new_stage = intake_stage if intake_stage is not None else row["intake_stage"]
            conn.execute(
                """
                UPDATE sessions
                SET patient_age = ?, patient_gender = ?, doctor_preference = ?, intake_stage = ?,
                    version = version + 1, updated_at = ?
                WHERE id = ?
                """,
                (new_age, new_gender, new_pref, new_stage, now, session_id),
            )
            conn.commit()
            updated = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        session = self._row_to_session(updated)
        self._sync_supabase_upsert(session)
        return session

    def list_sessions(self) -> list[SessionOut]:
        self.purge_expired()
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT * FROM sessions
                ORDER BY red_flag DESC, updated_at DESC
                """
            ).fetchall()
        return [self._row_to_session(r) for r in rows]

    def update_chat_turn(
        self,
        session_id: str,
        history: list[dict[str, Any]],
        stage: InterviewStage,
        turn_count: int,
        summary: StructuredSummary,
        provenance: dict[str, Any],
        unresolved: list[UnresolvedQuestion],
        triage_audit: list[dict[str, Any]],
        red_flag: bool,
        red_flag_reason: Optional[str],
        correction_used: Optional[bool] = None,
        body_map_used: Optional[bool] = None,
        site_locked: Optional[bool] = None,
    ) -> SessionOut:
        now = _utc_iso()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if not row:
                raise KeyError("Session not found")

            new_red_flag = bool(row["red_flag"]) or red_flag
            new_reason = red_flag_reason or row["red_flag_reason"]
            existing_rf_at = row["red_flag_at"] if "red_flag_at" in row.keys() else None
            new_rf_at = existing_rf_at or (now if new_red_flag else None)
            new_corr = row["correction_used"] if correction_used is None else (1 if correction_used else 0)
            new_bmu = row["body_map_used"] if body_map_used is None else (1 if body_map_used else 0)
            new_sl = row["site_locked"] if site_locked is None else (1 if site_locked else 0)

            conn.execute(
                """
                UPDATE sessions
                SET history_json = ?, stage = ?, turn_count = ?, summary_json = ?,
                    provenance_json = ?, unresolved_json = ?, triage_audit_json = ?,
                    red_flag = ?, red_flag_reason = ?, red_flag_at = ?, correction_used = ?,
                    body_map_used = ?, site_locked = ?,
                    version = version + 1, updated_at = ?
                WHERE id = ?
                """,
                (
                    json.dumps(history, ensure_ascii=False),
                    stage,
                    turn_count,
                    summary.model_dump_json(),
                    json.dumps(provenance, ensure_ascii=False),
                    json.dumps([u.model_dump() for u in unresolved], ensure_ascii=False),
                    json.dumps(triage_audit, ensure_ascii=False),
                    1 if new_red_flag else 0,
                    new_reason,
                    new_rf_at,
                    new_corr,
                    new_bmu,
                    new_sl,
                    now,
                    session_id,
                ),
            )
            conn.commit()
            updated = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        session = self._row_to_session(updated)
        self._sync_supabase_upsert(session)
        return session

    def set_red_flag_immediate(self, session_id: str, reason: str) -> SessionOut:
        now = _utc_iso()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if not row:
                raise KeyError("Session not found")
            conn.execute(
                """
                UPDATE sessions
                SET red_flag = 1,
                    red_flag_reason = COALESCE(red_flag_reason, ?),
                    red_flag_at = COALESCE(red_flag_at, ?),
                    version = version + 1, updated_at = ?
                WHERE id = ?
                """,
                (reason, now, now, session_id),
            )
            conn.commit()
            updated = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        session = self._row_to_session(updated)
        self._sync_supabase_upsert(session)
        return session

    def confirm_session(self, session_id: str, status_choice: str) -> SessionOut:
        now = _utc_iso()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if not row:
                raise KeyError("Session not found")
            final_conf: PatientConfirmationStatus
            if status_choice == "confirmed" and bool(row["correction_used"]):
                final_conf = "corrected"
            elif status_choice == "confirmed":
                final_conf = "confirmed"
            else:
                final_conf = "skipped"
            conn.execute(
                """
                UPDATE sessions
                SET patient_confirmation = ?, patient_confirmation_at = ?,
                    version = version + 1, updated_at = ?
                WHERE id = ?
                """,
                (final_conf, now, now, session_id),
            )
            conn.commit()
            updated = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        session = self._row_to_session(updated)
        self._sync_supabase_upsert(session)
        return session

    def finish_session(self, session_id: str) -> SessionOut:
        now = _utc_iso()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if not row:
                raise KeyError("Session not found")
            new_status = "awaiting_doctor" if row["status"] == "in_progress" else row["status"]
            conn.execute(
                """
                UPDATE sessions
                SET status = ?, awaiting_since = COALESCE(awaiting_since, ?),
                    version = version + 1, updated_at = ?
                WHERE id = ?
                """,
                (new_status, now, now, session_id),
            )
            conn.commit()
            updated = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        session = self._row_to_session(updated)
        self._sync_supabase_upsert(session)
        return session

    def abandon_session(self, session_id: str) -> dict[str, Any]:
        now = _utc_iso()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if not row:
                raise KeyError("Session not found")
            if row["status"] != "in_progress":
                raise ValueError(f"Cannot abandon session with status '{row['status']}'")
            if bool(row["red_flag"]):
                conn.execute(
                    """
                    UPDATE sessions
                    SET status = 'abandoned', version = version + 1, updated_at = ?
                    WHERE id = ?
                    """,
                    (now, session_id),
                )
                conn.commit()
                updated = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
                session = self._row_to_session(updated)
                self._sync_supabase_upsert(session)
                return {"action": "abandoned", "session": session}
            conn.execute("DELETE FROM sessions WHERE id = ?", (session_id,))
            conn.commit()
        return {"action": "deleted", "session_id": session_id}

    def acknowledge_session(self, session_id: str, doctor_name: str) -> SessionOut:
        now = _utc_iso()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if not row:
                raise KeyError("Session not found")
            if row["status"] in ("approved", "exported"):
                raise SignedLockError("already_signed")
            # Idempotent: if already acknowledged, return existing without overwriting timestamp/version
            if row["acknowledged_by"] and row["acknowledged_at"]:
                return self._row_to_session(row)
            conn.execute(
                """
                UPDATE sessions
                SET acknowledged_by = ?, acknowledged_at = ?,
                    version = version + 1, updated_at = ?
                WHERE id = ?
                """,
                (doctor_name, now, now, session_id),
            )
            conn.commit()
            updated = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        session = self._row_to_session(updated)
        self._sync_supabase_upsert(session)
        return session

    def patch_unresolved(self, session_id: str, field_path: str, resolved: bool, doctor_name: str) -> SessionOut:
        now = _utc_iso()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if not row:
                raise KeyError("Session not found")
            if row["status"] in ("approved", "exported"):
                raise SignedLockError("already_signed")
            items = [
                UnresolvedQuestion.model_validate(u)
                for u in json.loads(row["unresolved_json"] or "[]")
            ]
            found = False
            for item in items:
                if item.field_path == field_path:
                    item.resolved = resolved
                    item.resolved_by = doctor_name if resolved else None
                    item.resolved_at = now if resolved else None
                    found = True
                    break
            if not found:
                raise KeyError("Unresolved field_path not found")
            conn.execute(
                """
                UPDATE sessions
                SET unresolved_json = ?, version = version + 1, updated_at = ?
                WHERE id = ?
                """,
                (json.dumps([u.model_dump() for u in items], ensure_ascii=False), now, session_id),
            )
            conn.commit()
            updated = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        session = self._row_to_session(updated)
        self._sync_supabase_upsert(session)
        return session

    def patch_ocr_item(
        self,
        session_id: str,
        item_id: str,
        review_status: str,
        edited_values: Optional[dict[str, Any]],
        med_status: Optional[MedicationFhirStatus],
        expected_version: int,
        doctor_name: str,
    ) -> SessionOut:
        now = _utc_iso()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if not row:
                raise KeyError("Session not found")
            if row["status"] in ("approved", "exported"):
                raise SignedLockError("already_signed")
            if row["version"] != expected_version:
                raise VersionConflictError(self._row_to_session(row))

            ocr = OcrResponse.model_validate_json(row["ocr_json"] or '{"documents": []}')
            found = False
            for doc in ocr.documents:
                for med in doc.medications:
                    if med.item_id == item_id:
                        med.review_status = review_status  # type: ignore[assignment]
                        med.reviewed_by = doctor_name
                        med.reviewed_at = now
                        if med_status is not None:
                            med.med_status = med_status
                        if review_status == "edited" and edited_values is not None:
                            med.edited = dict(edited_values)
                            for k in ("name", "dosage", "frequency", "frequency_expanded", "duration"):
                                if k in edited_values:
                                    setattr(med, k, edited_values[k])
                            if "date" in edited_values or "date_original" in edited_values:
                                new_date = edited_values.get("date_original", edited_values.get("date"))
                                med.date_original = new_date
                                doc.date = new_date
                        found = True
                        break
                if found:
                    break
                for kf in doc.key_findings:
                    if kf.item_id == item_id:
                        kf.review_status = review_status  # type: ignore[assignment]
                        kf.reviewed_by = doctor_name
                        kf.reviewed_at = now
                        if review_status == "edited" and edited_values is not None:
                            kf.edited = dict(edited_values)
                            for k in ("name", "value", "unit", "reference_range", "flag"):
                                if k in edited_values:
                                    setattr(kf, k, edited_values[k])
                            if "date" in edited_values or "date_original" in edited_values:
                                new_date = edited_values.get("date_original", edited_values.get("date"))
                                kf.date_original = new_date
                                doc.date = new_date
                        found = True
                        break
                if found:
                    break

            if not found:
                raise KeyError(f"OCR item {item_id} not found")

            sort_ocr_documents(ocr)

            conn.execute(
                """
                UPDATE sessions
                SET ocr_json = ?, version = version + 1, updated_at = ?
                WHERE id = ? AND version = ?
                """,
                (ocr.model_dump_json(), now, session_id, expected_version),
            )
            conn.commit()
            updated = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        session = self._row_to_session(updated)
        self._sync_supabase_upsert(session)
        return session

    def patch_session(
        self,
        session_id: str,
        expected_version: int,
        status: Optional[SessionStatus] = None,
        summary: Optional[StructuredSummary] = None,
        ocr: Optional[OcrResponse] = None,
        red_flag: Optional[bool] = None,
        red_flag_reason: Optional[str] = None,
        dual_codes: Optional[list[dict[str, Any]]] = None,
        abha_address: Optional[str] = None,
        abha_address_set: bool = False,
        vitals: Optional[dict[str, Any]] = None,
    ) -> SessionOut:
        now = _utc_iso()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if not row:
                raise KeyError("Session not found")
            if row["status"] in ("approved", "exported"):
                raise SignedLockError("already_signed")
            if row["version"] != expected_version:
                raise VersionConflictError(self._row_to_session(row))

            old_summary = StructuredSummary.model_validate_json(row["summary_json"] or "{}")
            prov_store = json.loads(row["provenance_json"] or "{}")
            if summary is not None:
                prov_store = mark_provenance_edited(prov_store, old_summary, summary)

            new_status = status if status is not None else row["status"]
            new_summary = summary.model_dump_json() if summary is not None else row["summary_json"]
            new_ocr = ocr.model_dump_json() if ocr is not None else row["ocr_json"]
            new_rf = (1 if red_flag else 0) if red_flag is not None else row["red_flag"]
            new_rf_reason = red_flag_reason if red_flag_reason is not None else row["red_flag_reason"]
            new_rf_at = row["red_flag_at"] if "red_flag_at" in row.keys() else None
            new_ack_by = row["acknowledged_by"]
            new_ack_at = row["acknowledged_at"]
            new_dual_codes = (
                json.dumps(dual_codes, ensure_ascii=False)
                if dual_codes is not None
                else (row["dual_codes_json"] if "dual_codes_json" in row.keys() else "[]")
            )
            new_abha = (
                abha_address
                if abha_address_set
                else (row["abha_address"] if "abha_address" in row.keys() else None)
            )
            new_vitals_json = row["vitals_json"] if "vitals_json" in row.keys() else None
            vital_flags = json.loads((row["vital_flags_json"] if "vital_flags_json" in row.keys() else "[]") or "[]")

            if vitals is not None:
                vitals_payload = dict(vitals)
                vitals_payload["recorded_at"] = now
                new_vitals_json = json.dumps(vitals_payload, ensure_ascii=False)

                triggered, _adult = evaluate_vital_red_flags(
                    vitals_payload, row["patient_age"] if "patient_age" in row.keys() else None
                )
                triggered_ids = {t["rule_id"] for t in triggered}
                still_active_ids: set[str] = set()
                for vf in vital_flags:
                    if vf.get("status") == "active":
                        if vf.get("rule_id") not in triggered_ids:
                            vf["status"] = "resolved"
                            vf["resolved_at"] = now
                        else:
                            still_active_ids.add(str(vf.get("rule_id")))

                newly_opened = False
                for t in triggered:
                    if t["rule_id"] not in still_active_ids:
                        vital_flags.append({
                            "source": "vitals",
                            "rule_id": t["rule_id"],
                            "rule_version": t["rule_version"],
                            "reason": t["reason"],
                            "status": "active",
                            "triggered_at": now,
                        })
                        newly_opened = True

                active_vital_flags = [vf for vf in vital_flags if vf.get("status") == "active"]
                triage_audit = json.loads(row["triage_audit_json"] or "[]")
                has_symptom_rf = any(bool(a.get("final_flag")) for a in triage_audit)

                if active_vital_flags:
                    new_rf = 1
                    new_rf_at = new_rf_at or now
                    if not new_rf_reason or any(vf["reason"] == new_rf_reason for vf in vital_flags):
                        new_rf_reason = active_vital_flags[0]["reason"]
                    if newly_opened:
                        new_ack_by = None
                        new_ack_at = None
                elif not has_symptom_rf:
                    new_rf = 0
                    new_rf_reason = None

            new_vital_flags_json = json.dumps(vital_flags, ensure_ascii=False)

            conn.execute(
                """
                UPDATE sessions
                SET status = ?, summary_json = ?, ocr_json = ?, provenance_json = ?,
                    red_flag = ?, red_flag_reason = ?, red_flag_at = ?,
                    acknowledged_by = ?, acknowledged_at = ?,
                    dual_codes_json = ?, abha_address = ?,
                    vitals_json = ?, vital_flags_json = ?,
                    version = version + 1, updated_at = ?
                WHERE id = ? AND version = ?
                """,
                (
                    new_status,
                    new_summary,
                    new_ocr,
                    json.dumps(prov_store, ensure_ascii=False),
                    new_rf,
                    new_rf_reason,
                    new_rf_at,
                    new_ack_by,
                    new_ack_at,
                    new_dual_codes,
                    new_abha,
                    new_vitals_json,
                    new_vital_flags_json,
                    now,
                    session_id,
                    expected_version,
                ),
            )
            conn.commit()
            updated = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        session = self._row_to_session(updated)
        self._sync_supabase_upsert(session)
        return session

    def append_ocr(self, session_id: str, ocr_result: OcrResponse) -> SessionOut:
        now = _utc_iso()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if not row:
                raise KeyError("Session not found")
            if row["status"] in ("approved", "exported"):
                raise SignedLockError("already_signed")
            existing = OcrResponse.model_validate_json(row["ocr_json"] or '{"documents": []}')
            enriched = enrich_ocr_items_with_ids(ocr_result, doc_offset=len(existing.documents))
            existing.documents.extend(enriched.documents)
            conn.execute(
                """
                UPDATE sessions
                SET ocr_json = ?, version = version + 1, updated_at = ?
                WHERE id = ?
                """,
                (existing.model_dump_json(), now, session_id),
            )
            conn.commit()
            updated = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        session = self._row_to_session(updated)
        self._sync_supabase_upsert(session)
        return session

    def approve_session(
        self,
        session_id: str,
        doctor_name: Optional[str] = None,
        expected_version: Optional[int] = None,
        *,
        signer_name: Optional[str] = None,
        signer_hpr_id: Optional[str] = None,
        require_signer_name: bool = False,
    ) -> SessionOut:
        now = _utc_iso()
        resolved_name = (
            signer_name.strip() if signer_name and signer_name.strip() else (doctor_name.strip() if doctor_name and doctor_name.strip() else None)
        )
        resolved_hpr = signer_hpr_id.strip() if signer_hpr_id and signer_hpr_id.strip() else None
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if not row:
                raise KeyError("Session not found")
            if row["status"] in ("approved", "exported"):
                raise SignedLockError("already_signed")
            if expected_version is not None and row["version"] != expected_version:
                raise VersionConflictError(self._row_to_session(row))

            summary = StructuredSummary.model_validate_json(row["summary_json"])
            ocr = sort_ocr_documents(OcrResponse.model_validate_json(row["ocr_json"]))

            blockers: list[dict[str, str]] = []
            if require_signer_name and not resolved_name:
                blockers.append({"type": "signer_name_missing", "id": "signer_name"})
            if bool(row["red_flag"]) and not row["acknowledged_by"]:
                triage_audit = json.loads(row["triage_audit_json"] or "[]")
                vital_flags = json.loads((row["vital_flags_json"] if "vital_flags_json" in row.keys() else "[]") or "[]")
                rule_id = "RED_FLAG"
                for vf in reversed(vital_flags):
                    if vf.get("status") == "active" and vf.get("rule_id"):
                        rule_id = str(vf["rule_id"])
                        break
                if rule_id == "RED_FLAG":
                    for entry in reversed(triage_audit):
                        ids = entry.get("matched_rule_ids") or []
                        if ids:
                            rule_id = str(ids[0])
                            break
                blockers.append({"type": "red_flag_unacknowledged", "id": rule_id})

            for doc in ocr.documents:
                for med in doc.medications:
                    if med.review_status == "pending":
                        blockers.append({"type": "ocr_unverified", "id": med.item_id or ""})
                for kf in doc.key_findings:
                    if kf.review_status == "pending":
                        blockers.append({"type": "ocr_unverified", "id": kf.item_id or ""})

            if blockers:
                raise SignBlockersError(blockers)

            new_version = int(row["version"]) + 1
            raw_dual = json.loads((row["dual_codes_json"] if "dual_codes_json" in row.keys() else "[]") or "[]")
            cb_ver = load_ayush_codebook().codebook_version if raw_dual else None
            abha_val = row["abha_address"] if "abha_address" in row.keys() else None
            vitals_val = json.loads(row["vitals_json"]) if ("vitals_json" in row.keys() and row["vitals_json"]) else None
            vital_flags_val = json.loads((row["vital_flags_json"] if "vital_flags_json" in row.keys() else "[]") or "[]")
            c_hash = compute_content_hash(
                summary,
                ocr,
                acknowledged_by=row["acknowledged_by"],
                acknowledged_at=row["acknowledged_at"],
                version=new_version,
                approved_at=now,
                signed_by_name=resolved_name,
                signed_by_hpr_id=resolved_hpr,
                dual_codes=raw_dual,
                codebook_version=cb_ver,
                abha_address=abha_val,
                vitals=vitals_val,
                vital_flags=vital_flags_val,
            )
            conn.execute(
                """
                UPDATE sessions
                SET status = 'approved', approved_by = ?, approved_at = ?,
                    signed_by_name = ?, signed_by_hpr_id = ?, codebook_version = ?, content_hash = ?,
                    version = ?, updated_at = ?
                WHERE id = ?
                """,
                (resolved_name, now, resolved_name, resolved_hpr, cb_ver, c_hash, new_version, now, session_id),
            )
            conn.commit()
            updated = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        session = self._row_to_session(updated)
        self._sync_supabase_upsert(session)
        return session

    def mark_exported(
        self,
        session_id: str,
        fhir_bundle_id: str,
        fhir_bundle: Optional[dict[str, Any]] = None,
    ) -> SessionOut:
        now = _utc_iso()
        bundle_json = json.dumps(fhir_bundle, ensure_ascii=False) if fhir_bundle is not None else None
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
            if not row:
                raise KeyError("Session not found")
            conn.execute(
                """
                UPDATE sessions
                SET status = 'exported', fhir_bundle_id = ?,
                    fhir_bundle_json = COALESCE(?, fhir_bundle_json),
                    version = version + 1, updated_at = ?
                WHERE id = ?
                """,
                (fhir_bundle_id, bundle_json, now, session_id),
            )
            conn.commit()
            updated = conn.execute("SELECT * FROM sessions WHERE id = ?", (session_id,)).fetchone()
        session = self._row_to_session(updated)
        self._sync_supabase_upsert(session)
        return session

    def delete_session(self, session_id: str) -> bool:
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM sessions WHERE id = ?", (session_id,))
            conn.commit()
            deleted = cur.rowcount > 0
        if deleted and self._use_supabase:
            try:
                httpx.delete(
                    f"{self._supabase_url}/rest/v1/sessions",
                    params={"id": f"eq.{session_id}"},
                    headers={
                        "apikey": self._supabase_key,
                        "Authorization": f"Bearer {self._supabase_key}",
                    },
                    timeout=3.0,
                )
            except Exception:
                pass
        return deleted

    def _sync_supabase_upsert(self, session: SessionOut) -> None:
        if not self._use_supabase:
            return
        try:
            payload = {
                "id": session.id,
                "token": session.token,
                "language": session.language,
                "mode": session.mode,
                "status": session.status,
                "red_flag": session.red_flag,
                "red_flag_reason": session.red_flag_reason,
                "summary_json": session.summary_json.model_dump(),
                "ocr_json": session.ocr_json.model_dump(),
                "consent_version": session.consent_version,
                "consent_at": session.consent_at,
                "version": session.version,
                "created_at": session.created_at,
                "updated_at": session.updated_at,
                "approved_by": session.approved_by,
                "approved_at": session.approved_at,
                "patient_age": session.patient_age,
                "patient_gender": session.patient_gender,
                "doctor_preference": session.doctor_preference,
                "intake_stage": session.intake_stage,
            }
            httpx.post(
                f"{self._supabase_url}/rest/v1/sessions",
                json=payload,
                headers={
                    "apikey": self._supabase_key,
                    "Authorization": f"Bearer {self._supabase_key}",
                    "Prefer": "resolution=merge-duplicates",
                },
                timeout=3.0,
            )
        except Exception:
            pass

    def _sample_templates(self) -> list[dict[str, Any]]:
        """Three canned demo sessions: chest pain (Hindi red flag), headache (English), digestion (Kannada + OCR)."""
        now = _utc_now()
        return [
            {
                "id": f"sample-hi-{uuid.uuid4().hex[:6]}",
                "token": "P-9104",
                "language": "hi",
                "mode": "Integrated",
                "status": "awaiting_doctor",
                "red_flag": True,
                "red_flag_reason": "Chest pain with breathlessness or sweating detected",
                "created_at": (now - timedelta(minutes=6)).isoformat(),
                "summary": {
                    "chief_complaint": "सीने में दर्द, सांस लेने में तकलीफ और पसीना",
                    "socrates": {
                        "site": "Central chest",
                        "onset": "Sudden, 30 minutes ago",
                        "character": "Tight, squeezing discomfort",
                        "radiation": "Left shoulder",
                        "associated": "Sweating and shortness of breath",
                        "timing": "Continuous since onset",
                        "factors": "Worse on exertion",
                        "severity": "9/10",
                    },
                    "ayurveda": {
                        "prakriti_cues": "Pitta-Vata cues noted (to be confirmed by doctor)",
                        "agni": "Mandagni",
                        "kostha": "Madhyama",
                        "nidra": "Disturbed",
                        "ahara": "Regular, spicy preference",
                        "satva": "Anxious due to acute pain",
                        "vikriti_notes": "Acute Vata-Kapha aggravation in Uras",
                        "other_pariksha_cues": {"vaya": "Middle-aged"},
                    },
                    "past_history": ["Hypertension (5 years)"],
                    "allergies": ["NONE_REPORTED"],
                    "current_medications": ["Amlodipine 5mg OD"],
                },
                "ocr": {"documents": []},
                "history": [
                    {
                        "id": "u_01",
                        "role": "patient",
                        "text": "मुझे सीने में दर्द और सांस लेने में तकलीफ और पसीना आ रहा है",
                        "language": "hi",
                        "input_source": "voice",
                        "ts_utc": (now - timedelta(minutes=6)).isoformat(),
                    }
                ],
                "provenance": {
                    "by_field": {
                        "chief_complaint": {
                            "utterance_id": "u_01",
                            "quote": "सीने में दर्द और सांस लेने में तकलीफ और पसीना",
                            "language": "hi",
                            "ts_utc": (now - timedelta(minutes=6)).isoformat(),
                            "edited_by_doctor": False,
                            "history": [],
                        }
                    },
                    "unverified": [],
                },
                "triage_audit": [
                    {
                        "turn": 1,
                        "utterance_id": "u_01",
                        "rule_version": "1.0.0",
                        "matched_rule_ids": ["RF_CHEST_DYSPNEA"],
                        "rule_flag": True,
                        "llm_flag": False,
                        "final_flag": True,
                        "evaluated_at": (now - timedelta(minutes=6)).isoformat(),
                    }
                ],
            },
            {
                "id": f"sample-en-{uuid.uuid4().hex[:6]}",
                "token": "P-4821",
                "language": "en",
                "mode": "Allopathy",
                "status": "awaiting_doctor",
                "red_flag": False,
                "red_flag_reason": None,
                "created_at": (now - timedelta(minutes=14)).isoformat(),
                "summary": {
                    "chief_complaint": "Throbbing headache behind both eyes since yesterday",
                    "socrates": {
                        "site": "Frontal / behind both eyes",
                        "onset": "Gradual, 24 hours ago",
                        "character": "Throbbing",
                        "radiation": "None",
                        "associated": "Mild light sensitivity",
                        "timing": "Intermittent, worse in afternoon",
                        "factors": "Better with rest in dark room",
                        "severity": "5/10",
                    },
                    "ayurveda": {"other_pariksha_cues": {}},
                    "past_history": ["Occasional tension headaches"],
                    "allergies": ["Sulfa drugs"],
                    "current_medications": ["NONE_REPORTED"],
                },
                "ocr": {"documents": []},
                "history": [],
                "provenance": {},
                "triage_audit": [],
            },
            {
                "id": f"sample-kn-{uuid.uuid4().hex[:6]}",
                "token": "P-3379",
                "language": "kn",
                "mode": "Ayurveda",
                "status": "awaiting_doctor",
                "red_flag": False,
                "red_flag_reason": None,
                "created_at": (now - timedelta(minutes=22)).isoformat(),
                "summary": {
                    "chief_complaint": "ಹೊಟ್ಟೆ ಉಬ್ಬರ ಮತ್ತು ಜೀರ್ಣಕ್ರಿಯೆ ಸಮಸ್ಯೆ",
                    "socrates": {
                        "site": "Upper abdomen",
                        "onset": "Gradual over 2 weeks",
                        "character": "Heaviness and bloating after meals",
                        "radiation": "None",
                        "associated": "Mild sour belching",
                        "timing": "Post-prandial",
                        "factors": "Worse after heavy or fried food",
                        "severity": "4/10",
                    },
                    "ayurveda": {
                        "prakriti_cues": "Kapha-Vata cues (for doctor confirmation)",
                        "agni": "Mandagni (sluggish digestive fire)",
                        "kostha": "Krura Kostha (constipation tendency)",
                        "nidra": "Alpa Nidra (light sleep)",
                        "ahara": "Irregular meal timings",
                        "satva": "Madhyama",
                        "vikriti_notes": "Kapha-Vata vitiation in Annavaha Srotas",
                        "other_pariksha_cues": {
                            "sara": "Madhyama",
                            "samhanana": "Madhyama",
                            "ahara_shakti": "Reduced Abhyavaharana & Jarana shakti",
                            "vyayama_shakti": "Moderate",
                            "vaya": "Adult",
                        },
                    },
                    "past_history": ["Gastritis (2024)"],
                    "allergies": ["NONE_REPORTED"],
                    "current_medications": ["Triphala Churna at bedtime"],
                },
                "ocr": {
                    "documents": [
                        {
                            "date": "2026-10-12",
                            "type": "Prescription",
                            "doctor_or_lab": "Ayush Wellness Clinic",
                            "legibility": "medium",
                            "medications": [
                                {
                                    "name": "Triphala Churna",
                                    "dosage": "5g",
                                    "frequency": "HS",
                                    "frequency_expanded": "At bedtime",
                                    "duration": "30 days",
                                    "raw_text": "Triphala Churna 5g HS x 30d",
                                    "confidence": 0.91,
                                },
                                {
                                    "name": "Hingwashtak Churna",
                                    "dosage": "3g",
                                    "frequency": "BD",
                                    "frequency_expanded": "Twice daily before meals",
                                    "duration": "15 days",
                                    "raw_text": "Hingwashtak 3g BD a/c",
                                    "confidence": 0.58,
                                },
                            ],
                            "key_findings": [
                                {
                                    "name": "HbA1c",
                                    "value": "5.9",
                                    "unit": "%",
                                    "reference_range": "4.0-5.6%",
                                    "flag": "Borderline",
                                    "confidence": 0.62,
                                }
                            ],
                        }
                    ]
                },
                "history": [],
                "provenance": {},
                "triage_audit": [],
            },
        ]

    def _insert_sample_template(self, s: dict[str, Any], slot_id: Optional[str] = None) -> SessionOut:
        summary_obj = StructuredSummary.model_validate(s["summary"])
        ocr_obj = enrich_ocr_items_with_ids(OcrResponse.model_validate(s["ocr"]))
        sid = slot_id or f"sample-{s['language']}-{uuid.uuid4().hex[:8]}"
        rf_at = s["created_at"] if s["red_flag"] else None
        row = None
        for attempt in range(10):
            digits = 5 if attempt >= 3 else 4
            tok = _generate_token("S", digits)
            try:
                with self._connect() as conn:
                    if slot_id:
                        conn.execute("DELETE FROM sessions WHERE id = ?", (sid,))
                    conn.execute(
                        """
                        INSERT INTO sessions (
                            id, token, language, mode, status, red_flag, red_flag_reason, red_flag_at,
                            awaiting_since, is_sample,
                            summary_json, ocr_json, history_json, provenance_json, unresolved_json,
                            triage_audit_json, patient_confirmation, patient_confirmation_at,
                            stage, turn_count, consent_version, consent_at, version, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, '[]', ?, 'confirmed', ?, 'READY_FOR_SUMMARY', 5, 'DPDP-2026-v1', ?, 1, ?, ?)
                        """,
                        (
                            sid,
                            tok,
                            s["language"],
                            s["mode"],
                            s["status"],
                            1 if s["red_flag"] else 0,
                            s["red_flag_reason"],
                            rf_at,
                            s["created_at"],
                            summary_obj.model_dump_json(),
                            ocr_obj.model_dump_json(),
                            json.dumps(s["history"], ensure_ascii=False),
                            json.dumps(s["provenance"], ensure_ascii=False),
                            json.dumps(s["triage_audit"], ensure_ascii=False),
                            s["created_at"],
                            s["created_at"],
                            s["created_at"],
                            s["created_at"],
                        ),
                    )
                    conn.commit()
                    row = conn.execute("SELECT * FROM sessions WHERE id = ?", (sid,)).fetchone()
                break
            except sqlite3.IntegrityError:
                if attempt == 9:
                    raise
                continue
        assert row is not None
        session = self._row_to_session(row)
        self._sync_supabase_upsert(session)
        return session

    def create_next_sample_patient(self) -> SessionOut:
        templates = self._sample_templates()
        with self._connect() as conn:
            cnt = conn.execute("SELECT COUNT(*) AS c FROM sessions WHERE is_sample = 1").fetchone()["c"]
        idx = int(cnt) % len(templates)
        return self._insert_sample_template(templates[idx], slot_id=f"sample-slot-{idx}")

    def load_sample_patients(self) -> list[SessionOut]:
        return [self._insert_sample_template(s, slot_id=f"sample-slot-{i}") for i, s in enumerate(self._sample_templates())]
