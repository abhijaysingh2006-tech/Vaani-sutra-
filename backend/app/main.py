import asyncio
import base64
import hmac
import json
import logging
import re
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from typing import Any, Optional

import httpx
from fastapi import Depends, FastAPI, File, Form, HTTPException, Query, Request, Response, UploadFile, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse

from app.auth import (
    COOKIE_NAME,
    create_signed_cookie_value,
    login_rate_limiter,
    parse_signed_cookie_value,
    rate_limiter,
    require_doctor_auth,
    require_doctor_claims,
    validate_hpr_id,
)
from app.ayush_codebook import MAX_DUAL_CODES_PER_SESSION, load_ayush_codebook
from app.clinical_logic import (
    BODY_ZONE_LABELS,
    compute_unresolved_questions,
    validate_and_merge_provenance,
    validate_body_zones,
)
from app.config import get_settings
from app.db import (
    SessionStore,
    SignBlockersError,
    SignedLockError,
    VersionConflictError,
    broadcaster,
)
from app.fhir import build_abdm_document_bundle, build_fhir_bundle, export_fhir_bundle
from app.gemini_service import extract_ocr_from_image, generate_chat_turn
from app.intake_parsers import (
    INTAKE_PROMPTS,
    VALID_DOCTOR_PREFS,
    VALID_GENDERS,
    normalize_age_digits,
    parse_demographics,
    parse_doctor_pref,
)
from app.safety import (
    RED_FLAG_PATIENT_MESSAGES,
    SELF_HARM_SUPPORT_MESSAGES,
    get_fallback_question,
    validate_stage_transition,
)
from app.schemas import (
    ApproveSessionRequest,
    ChatRequest,
    ChatResponse,
    ConfirmSessionRequest,
    DoctorLoginRequest,
    FhirExportRequest,
    FinishSessionRequest,
    OcrItemPatchRequest,
    OcrResponse,
    ProvenanceItem,
    SessionCreateRequest,
    SessionOut,
    SessionPatchRequest,
    TriageEvaluateRequest,
    UnresolvedPatchRequest,
)
from app.vital_rules import validate_vitals_dict
from app.triage import TRIAGE_RULES_VERSION, TriageEvaluationResult, evaluate_triage
from app.tts_service import SARVAM_LANG_MAP, tts_cache

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("vaani_sutra")

store = SessionStore()

ALLOWED_IMAGE_TYPES = {"image/jpeg", "image/png", "image/webp"}
MAX_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MB


def _create_sarvam_client() -> httpx.AsyncClient:
    try:
        return httpx.AsyncClient(
            http2=True,
            limits=httpx.Limits(max_keepalive_connections=10, keepalive_expiry=60),
            timeout=httpx.Timeout(10.0, connect=3.0),
        )
    except ImportError:
        return httpx.AsyncClient(
            limits=httpx.Limits(max_keepalive_connections=10, keepalive_expiry=60),
            timeout=httpx.Timeout(10.0, connect=3.0),
        )


def get_sarvam_client(request: Request) -> httpx.AsyncClient:
    client = getattr(request.app.state, "sarvam_client", None)
    if client is None:
        client = _create_sarvam_client()
        request.app.state.sarvam_client = client
    return client


def _utc_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@asynccontextmanager
async def lifespan(app_instance: FastAPI):
    settings = get_settings()
    if settings.doctor_access_code_is_default:
        logger.warning(
            "DOCTOR_ACCESS_CODE is unset; defaulting to 'demo1234' for local development. "
            "Set DOCTOR_ACCESS_CODE in .env before deploying."
        )
    purged = store.purge_expired()
    if purged:
        logger.info("Purged %d expired sessions on startup", purged)
    app_instance.state.sarvam_client = _create_sarvam_client()
    try:
        yield
    finally:
        client = getattr(app_instance.state, "sarvam_client", None)
        if client is not None:
            await client.aclose()


app = FastAPI(title="Vaani Sutra — Patient Case-Taking API", version="1.1.0", lifespan=lifespan)

settings = get_settings()
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["*"],
    expose_headers=["Date"],
)


@app.get("/api/health")
def health_check() -> dict[str, Any]:
    s = get_settings()
    return {
        "status": "ok",
        "integrations": {
            "gemini": bool(s.gemini_api_key) or s.demo_mode,
            "sarvam": bool(s.sarvam_api_key),
            "supabase": s.use_supabase,
            "fhir_base_url": s.fhir_base_url,
            "is_public_fhir": s.is_public_fhir,
            "is_trusted_fhir_host": s.is_trusted_fhir_host,
            "demo_mode": s.demo_mode,
        },
        "triage_rules_version": TRIAGE_RULES_VERSION,
        "retention_hours": s.retention_hours,
        "token_pause_max_sec": s.token_pause_max_sec,
    }


# --- Doctor Auth ---

@app.post("/api/auth/login")
def doctor_login(body: DoctorLoginRequest, request: Request, response: Response) -> dict[str, Any]:
    s = get_settings()
    client_ip = request.client.host if request.client else "unknown"
    login_rate_limiter.check_allowed(client_ip)

    doc_name = (body.doctor_name or "").strip()
    hpr_val = validate_hpr_id(body.hpr_id)
    if not hmac.compare_digest(body.access_code.encode("utf-8"), s.doctor_access_code.encode("utf-8")):
        login_rate_limiter.record_failure(client_ip)
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid access code")

    login_rate_limiter.record_success(client_ip)
    cookie_val = create_signed_cookie_value(doctor_name=doc_name, hpr_id=hpr_val)
    response.set_cookie(
        key=COOKIE_NAME,
        value=cookie_val,
        httponly=True,
        samesite="lax",
        max_age=86400,
        path="/",
    )
    return {"authenticated": True, "doctor_name": doc_name or None, "hpr_id": hpr_val}


@app.post("/api/auth/logout")
def doctor_logout(response: Response) -> dict[str, Any]:
    response.delete_cookie(key=COOKIE_NAME, path="/")
    return {"authenticated": False, "doctor_name": None, "hpr_id": None}


@app.get("/api/auth/me")
def doctor_auth_status(request: Request) -> dict[str, Any]:
    s = get_settings()
    cookie = request.cookies.get(COOKIE_NAME)
    parsed = parse_signed_cookie_value(cookie)
    base = {
        "idle_lock_minutes": s.doctor_idle_lock_minutes,
        "allow_sample_data": s.allow_sample_data,
        "demo_mode": s.demo_mode,
        "is_public_fhir": s.is_public_fhir,
        "is_trusted_fhir_host": s.is_trusted_fhir_host,
        "require_signer_name": s.require_signer_name,
    }
    if not parsed:
        return {"authenticated": False, "doctor_name": None, "hpr_id": None, **base}
    return {
        "authenticated": True,
        "doctor_name": parsed["doctor_name"] or None,
        "hpr_id": parsed["hpr_id"] or None,
        **base,
    }


# --- Sessions ---

@app.post("/api/sessions", response_model=SessionOut, status_code=status.HTTP_201_CREATED)
async def create_session(body: SessionCreateRequest) -> SessionOut:
    session = store.create_session(
        language=body.language,
        mode=body.mode,
        consent_version=body.consent_version,
        consent_at=body.consent_at or None,
        intake_stage=body.intake_stage,
    )
    logger.info("Created session id=%s token=%s mode=%s lang=%s", session.id, session.token, session.mode, session.language)
    await broadcaster.publish("session_created", session.id)
    return session


@app.get("/api/sessions", response_model=list[SessionOut])
def list_sessions(_doctor: str = Depends(require_doctor_auth)) -> list[SessionOut]:
    return store.list_sessions()


@app.get("/api/sessions/stream")
async def stream_sessions(request: Request, _doctor: str = Depends(require_doctor_auth)) -> StreamingResponse:
    q = broadcaster.subscribe()
    hb_sec = get_settings().sse_heartbeat_sec

    async def event_generator():
        try:
            yield f"data: {json.dumps({'type': 'connected', 'server_time': _utc_iso()})}\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    msg = await asyncio.wait_for(q.get(), timeout=hb_sec)
                    sess = store.get_session(msg["session_id"]) if msg.get("session_id") else None
                    enriched = {
                        **msg,
                        "version": sess.version if sess else None,
                        "server_time": _utc_iso(),
                    }
                    yield f"data: {json.dumps(enriched)}\n\n"
                except asyncio.TimeoutError:
                    yield f"data: {json.dumps({'type': 'heartbeat', 'server_time': _utc_iso()})}\n\n"
        finally:
            broadcaster.unsubscribe(q)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/api/sessions/sample", response_model=SessionOut)
async def create_single_sample_session(_doctor: str = Depends(require_doctor_auth)) -> SessionOut:
    if not get_settings().enable_sample_data:
        raise HTTPException(status_code=404, detail="Not found")
    created = store.create_next_sample_patient()
    await broadcaster.publish("session_created", created.id)
    logger.info("Loaded sample patient token=%s", created.token)
    return created


@app.post("/api/sessions/load-samples", response_model=list[SessionOut])
async def load_sample_sessions(_doctor: str = Depends(require_doctor_auth)) -> list[SessionOut]:
    if not get_settings().enable_sample_data:
        raise HTTPException(status_code=404, detail="Not found")
    created = store.load_sample_patients()
    for s in created:
        await broadcaster.publish("session_created", s.id)
    logger.info("Loaded %d sample patient sessions", len(created))
    return created


@app.get("/api/sessions/{session_id}", response_model=SessionOut)
def get_session(session_id: str, _doctor: str = Depends(require_doctor_auth)) -> SessionOut:
    session = store.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")
    return session


_ABHA_ADDRESS_RE = re.compile(r"^[a-z0-9._]{4,}@[a-z]{2,}$", re.IGNORECASE)


def _validate_client_request_id(req_id: Optional[str]) -> Optional[str]:
    if req_id is None:
        return None
    cleaned = req_id.strip()
    if not cleaned or len(cleaned) > 64:
        raise HTTPException(status_code=422, detail={"detail": "invalid_request_id", "code": "invalid_request_id"})
    try:
        uuid.UUID(cleaned)
    except ValueError:
        raise HTTPException(status_code=422, detail={"detail": "invalid_request_id", "code": "invalid_request_id"})
    return cleaned


@app.get("/api/ayush-codes/status")
def ayush_codes_status(_doctor: str = Depends(require_doctor_auth)) -> dict[str, Any]:
    return load_ayush_codebook().status()


@app.get("/api/ayush-codes")
def search_ayush_codes(
    q: str = Query(..., min_length=2, max_length=100),
    _doctor: str = Depends(require_doctor_auth),
) -> list[dict[str, Any]]:
    return load_ayush_codebook().search(q, limit=20)


@app.patch("/api/sessions/{session_id}", response_model=SessionOut)
async def patch_session(
    session_id: str,
    body: SessionPatchRequest,
    _doctor: str = Depends(require_doctor_auth),
) -> SessionOut:
    dual_codes_payload: Optional[list[dict[str, Any]]] = None
    if body.dual_codes is not None:
        if len(body.dual_codes) > MAX_DUAL_CODES_PER_SESSION:
            raise HTTPException(
                status_code=422,
                detail=f"At most {MAX_DUAL_CODES_PER_SESSION} clinical codes allowed per session.",
            )
        cb = load_ayush_codebook()
        if not cb.loaded:
            raise HTTPException(
                status_code=422,
                detail={"detail": "Ayush codebook is not loaded", "code": "unknown_code"},
            )
        seen_nc: set[str] = set()
        dual_codes_payload = []
        for item in body.dual_codes:
            nc = item.namaste_code.strip()
            if nc in seen_nc:
                raise HTTPException(
                    status_code=422,
                    detail={"detail": f"Duplicate NAMASTE code: {nc}", "code": "duplicate_code"},
                )
            seen_nc.add(nc)
            entry = cb.get_entry(nc)
            if not entry:
                raise HTTPException(
                    status_code=422,
                    detail={"detail": f"Unknown NAMASTE code: {nc}", "code": "unknown_code"},
                )
            if item.tm2_code is not None and (entry.get("tm2_code") or None) != item.tm2_code:
                raise HTTPException(
                    status_code=422,
                    detail={"detail": f"Mismatched TM2 code for {nc}", "code": "unknown_code"},
                )
            dual_codes_payload.append({"namaste_code": nc, "tm2_code": entry.get("tm2_code")})

    abha_set = "abha_address" in body.model_fields_set
    abha_val: Optional[str] = None
    if abha_set:
        raw_abha = (body.abha_address or "").strip()
        if raw_abha:
            if not _ABHA_ADDRESS_RE.match(raw_abha):
                raise HTTPException(
                    status_code=422,
                    detail="Invalid ABHA address format (expected e.g. name@abdm).",
                )
            abha_val = raw_abha.lower()

    vitals_payload: Optional[dict[str, Any]] = None
    if body.vitals is not None:
        vitals_payload = body.vitals.model_dump(exclude={"recorded_at"})
        v_errs = validate_vitals_dict(vitals_payload)
        if v_errs:
            field_name, msg = v_errs[0]
            raise HTTPException(
                status_code=422,
                detail={"detail": msg, "field": field_name},
            )

    try:
        updated = store.patch_session(
            session_id=session_id,
            expected_version=body.version,
            status=body.status,
            summary=body.summary_json,
            ocr=body.ocr_json,
            red_flag=body.red_flag,
            red_flag_reason=body.red_flag_reason,
            dual_codes=dual_codes_payload,
            abha_address=abha_val,
            abha_address_set=abha_set,
            vitals=vitals_payload,
        )
    except KeyError:
        raise HTTPException(status_code=404, detail="Session not found")
    except SignedLockError:
        return JSONResponse(status_code=409, content={"detail": "already_signed", "code": "already_signed"})  # type: ignore[return-value]
    except VersionConflictError as exc:
        return JSONResponse(  # type: ignore[return-value]
            status_code=409,
            content={"detail": "version_conflict", "code": "version_conflict", "latest": exc.latest.model_dump()},
        )

    has_active_vital_rf = any(vf.get("status") == "active" for vf in (updated.vital_flags_json or []))
    await broadcaster.publish("red_flag" if (vitals_payload is not None and updated.red_flag and has_active_vital_rf) else "session_updated", session_id)
    return updated


@app.post("/api/sessions/{session_id}/confirm", response_model=SessionOut)
async def confirm_session(session_id: str, body: ConfirmSessionRequest) -> SessionOut:
    try:
        updated = store.confirm_session(session_id, body.status)
    except KeyError:
        raise HTTPException(status_code=404, detail="Session not found")
    await broadcaster.publish("session_updated", session_id)
    return updated


@app.post("/api/sessions/{session_id}/finish", response_model=SessionOut)
async def finish_session(
    session_id: str,
    body: Optional[FinishSessionRequest] = None,
) -> SessionOut:
    req_id = _validate_client_request_id(body.client_request_id if body else None)
    if req_id:
        existing_ledger = store.get_ledger_entry(session_id, req_id)
        if existing_ledger:
            existing_sess = store.get_session(session_id)
            if existing_sess:
                return existing_sess
    try:
        updated = store.finish_session(session_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="Session not found")
    if req_id:
        store.save_ledger_entry(session_id, req_id, "finish", {"session_id": session_id})
    await broadcaster.publish("session_updated", session_id)
    logger.info("Finished session id=%s status=%s", updated.id, updated.status)
    return updated


@app.post("/api/sessions/{session_id}/abandon")
async def abandon_session(session_id: str) -> dict[str, Any]:
    try:
        res = store.abandon_session(session_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="Session not found")
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc))

    if res["action"] == "abandoned":
        await broadcaster.publish("session_updated", session_id)
        logger.info("Abandoned red-flag session id=%s", session_id)
        return {"action": "abandoned", "status": "abandoned", "session_id": session_id}

    await broadcaster.publish("session_deleted", session_id)
    logger.info("Deleted abandoned non-red-flag session id=%s", session_id)
    return {"action": "deleted", "session_id": session_id}


@app.post("/api/sessions/{session_id}/acknowledge", response_model=SessionOut)
async def acknowledge_session(
    session_id: str,
    doctor_name: str = Depends(require_doctor_auth),
) -> SessionOut:
    try:
        updated = store.acknowledge_session(session_id, doctor_name)
    except KeyError:
        raise HTTPException(status_code=404, detail="Session not found")
    except SignedLockError:
        return JSONResponse(status_code=409, content={"detail": "already_signed", "code": "already_signed"})  # type: ignore[return-value]
    await broadcaster.publish("session_updated", session_id)
    return updated


@app.patch("/api/sessions/{session_id}/unresolved", response_model=SessionOut)
async def patch_unresolved(
    session_id: str,
    body: UnresolvedPatchRequest,
    doctor_name: str = Depends(require_doctor_auth),
) -> SessionOut:
    try:
        updated = store.patch_unresolved(session_id, body.field_path, body.resolved, doctor_name)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except SignedLockError:
        return JSONResponse(status_code=409, content={"detail": "already_signed", "code": "already_signed"})  # type: ignore[return-value]
    await broadcaster.publish("session_updated", session_id)
    return updated


@app.patch("/api/sessions/{session_id}/ocr/items/{item_id}", response_model=SessionOut)
async def patch_ocr_item(
    session_id: str,
    item_id: str,
    body: OcrItemPatchRequest,
    doctor_name: str = Depends(require_doctor_auth),
) -> SessionOut:
    if body.review_status == "edited" and not body.edited_values:
        raise HTTPException(status_code=400, detail="edited_values is required when review_status is 'edited'")
    try:
        updated = store.patch_ocr_item(
            session_id=session_id,
            item_id=item_id,
            review_status=body.review_status,
            edited_values=body.edited_values,
            med_status=body.med_status,
            expected_version=body.expected_version,
            doctor_name=doctor_name,
        )
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except SignedLockError:
        return JSONResponse(status_code=409, content={"detail": "already_signed", "code": "already_signed"})  # type: ignore[return-value]
    except VersionConflictError as exc:
        return JSONResponse(  # type: ignore[return-value]
            status_code=409,
            content={"detail": "version_conflict", "code": "version_conflict", "latest": exc.latest.model_dump()},
        )
    await broadcaster.publish("session_updated", session_id)
    return updated


@app.post("/api/sessions/{session_id}/approve", response_model=SessionOut)
async def approve_session(
    session_id: str,
    body: ApproveSessionRequest,
    claims: dict[str, str] = Depends(require_doctor_claims),
) -> SessionOut:
    s = get_settings()
    raw_name = body.signer_name if body.signer_name is not None else body.doctor_name
    resolved_name = (raw_name or "").strip() or claims.get("doctor_name") or None
    resolved_hpr = validate_hpr_id(body.signer_hpr_id) or claims.get("hpr_id") or None
    try:
        approved = store.approve_session(
            session_id=session_id,
            doctor_name=resolved_name,
            expected_version=body.version,
            signer_name=resolved_name,
            signer_hpr_id=resolved_hpr,
            require_signer_name=s.require_signer_name,
        )
    except KeyError:
        raise HTTPException(status_code=404, detail="Session not found")
    except SignedLockError:
        return JSONResponse(status_code=409, content={"detail": "already_signed", "code": "already_signed"})  # type: ignore[return-value]
    except VersionConflictError as exc:
        return JSONResponse(  # type: ignore[return-value]
            status_code=409,
            content={"detail": "version_conflict", "code": "version_conflict", "latest": exc.latest.model_dump()},
        )
    except SignBlockersError as exc:
        return JSONResponse(  # type: ignore[return-value]
            status_code=409,
            content={
                "detail": "Sign blocked by unacknowledged red flag or unverified OCR items",
                "code": "sign_blocked",
                "blockers": exc.blockers,
            },
        )

    logger.info("Approved session id=%s version=%d", approved.id, approved.version)
    await broadcaster.publish("session_approved", session_id)
    return approved


@app.delete("/api/sessions/{session_id}")
async def delete_session(session_id: str, _doctor: str = Depends(require_doctor_auth)) -> dict[str, bool]:
    ok = store.delete_session(session_id)
    if not ok:
        raise HTTPException(status_code=404, detail="Session not found")
    await broadcaster.publish("session_deleted", session_id)
    return {"deleted": True}


# --- Triage Evaluate ---

@app.post("/api/triage/evaluate", response_model=TriageEvaluationResult)
async def triage_evaluate_endpoint(request: Request, body: TriageEvaluateRequest) -> TriageEvaluationResult:
    rate_limiter.check(request, "triage")

    if body.session_id and body.utterance_id:
        state = store.get_internal_state(body.session_id)
        if not state:
            raise HTTPException(status_code=404, detail="Session not found")
        patient_utts = [h for h in state["history"] if h.get("role") == "patient"]
        utt_idx = next((i for i, h in enumerate(patient_utts) if h.get("id") == body.utterance_id), None)
        if utt_idx is None:
            raise HTTPException(status_code=404, detail="Patient utterance not found")
        utt = patient_utts[utt_idx]
        recent = patient_utts[max(0, utt_idx - 2) : utt_idx]
        return evaluate_triage(
            utt.get("text", ""),
            utterance_id=body.utterance_id,
            zones=utt.get("zones"),
            recent_patient_utterances=recent,
        )

    if body.text is not None:
        # { text, language } form requires doctor auth and writes no audit entry
        cookie = request.cookies.get(COOKIE_NAME)
        if not parse_signed_cookie_value(cookie):
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Doctor authentication required")
        return evaluate_triage(body.text, utterance_id=None)

    raise HTTPException(status_code=400, detail="Provide either (session_id, utterance_id) or (text, language)")


# --- Chat ---

@app.post("/api/chat", response_model=ChatResponse)
async def chat_turn(request: Request, body: ChatRequest) -> ChatResponse:
    rate_limiter.check(request, "chat")
    req_id = _validate_client_request_id(body.client_request_id)

    state = store.get_internal_state(body.session_id)
    if not state:
        raise HTTPException(status_code=404, detail="Session not found")

    session: SessionOut = state["session"]
    if session.status in ("approved", "exported"):
        raise HTTPException(status_code=409, detail="already_signed")
    history: list[dict[str, Any]] = state["history"]

    if req_id:
        ledger = store.get_ledger_entry(body.session_id, req_id)
        if ledger:
            ref = ledger["ref_ids"]
            u_id_ref = ref.get("utterance_id")
            a_id_ref = ref.get("assistant_id")
            a_msg = next((h for h in reversed(history) if h.get("id") == a_id_ref), None)
            reply_txt = (a_msg or {}).get("text") or INTAKE_PROMPTS.get(body.language, INTAKE_PROMPTS["en"]).get(
                session.intake_stage or "chief_complaint_open", ""
            )
            return ChatResponse(
                reply_text=reply_txt,
                quick_replies=ref.get("quick_replies", []),
                input_type=ref.get("input_type", "chips"),
                stage=state["stage"],
                is_complete=state["stage"] == "READY_FOR_SUMMARY",
                red_flag=session.red_flag,
                red_flag_reason=session.red_flag_reason,
                structured_summary=session.summary_json,
                utterance_id=u_id_ref,
                unresolved_questions=state["unresolved"],
                intake_stage=session.intake_stage,
            )
    prov_store: dict[str, Any] = state["provenance"]
    existing_unresolved = state["unresolved"]
    triage_audit: list[dict[str, Any]] = state["triage_audit"]
    current_stage = state["stage"]
    correction_used: bool = state["correction_used"]
    body_map_used: bool = state["body_map_used"]
    site_locked: bool = state["site_locked"]
    intake_stage = state.get("intake_stage")

    # Deterministic pre-interview intake stages (never call LLM, never log values)
    if intake_stage is not None and intake_stage != "done":
        prompts = INTAKE_PROMPTS.get(body.language, INTAKE_PROMPTS["en"])
        # Mismatched structured input_type -> no-op, return current question
        if body.input_type is not None and body.input_type != intake_stage:
            return ChatResponse(
                reply_text=prompts[intake_stage],
                quick_replies=[],
                input_type=intake_stage,
                stage="CHIEF_COMPLAINT",
                is_complete=False,
                red_flag=session.red_flag,
                red_flag_reason=session.red_flag_reason,
                structured_summary=session.summary_json,
                intake_stage=intake_stage,
            )

        if intake_stage == "demographics":
            if body.patient_age is not None or body.patient_gender is not None:
                norm_age = normalize_age_digits(body.patient_age or "")
                gender_ok = body.patient_gender in VALID_GENDERS
                if norm_age and gender_ok:
                    store.update_intake_fields(
                        body.session_id,
                        patient_age=norm_age,
                        patient_gender=body.patient_gender,
                        intake_stage="doctor_preference",
                    )
                    await broadcaster.publish("session_updated", body.session_id)
                    return ChatResponse(
                        reply_text=prompts["doctor_preference"],
                        quick_replies=[],
                        input_type="doctor_preference",
                        stage="CHIEF_COMPLAINT",
                        is_complete=False,
                        red_flag=session.red_flag,
                        red_flag_reason=session.red_flag_reason,
                        structured_summary=session.summary_json,
                        intake_stage="doctor_preference",
                    )
                prefill = {}
                if norm_age:
                    prefill["age"] = norm_age
                if gender_ok and body.patient_gender:
                    prefill["gender"] = body.patient_gender
                return ChatResponse(
                    reply_text=prompts["demographics"],
                    quick_replies=[],
                    input_type="demographics",
                    stage="CHIEF_COMPLAINT",
                    is_complete=False,
                    red_flag=session.red_flag,
                    red_flag_reason=session.red_flag_reason,
                    structured_summary=session.summary_json,
                    intake_stage="demographics",
                    prefill=prefill or None,
                )

            current_demo = {
                "age": state.get("patient_age"),
                "gender": state.get("patient_gender"),
            }
            merged = parse_demographics(body.message, body.language, current_demo)
            if merged.get("age") and merged.get("gender"):
                store.update_intake_fields(
                    body.session_id,
                    patient_age=merged["age"],
                    patient_gender=merged["gender"],
                    intake_stage="doctor_preference",
                )
                await broadcaster.publish("session_updated", body.session_id)
                return ChatResponse(
                    reply_text=prompts["doctor_preference"],
                    quick_replies=[],
                    input_type="doctor_preference",
                    stage="CHIEF_COMPLAINT",
                    is_complete=False,
                    red_flag=session.red_flag,
                    red_flag_reason=session.red_flag_reason,
                    structured_summary=session.summary_json,
                    intake_stage="doctor_preference",
                )
            if merged.get("age") or merged.get("gender"):
                store.update_intake_fields(
                    body.session_id,
                    patient_age=merged.get("age"),
                    patient_gender=merged.get("gender"),
                    intake_stage="demographics",
                )
                return ChatResponse(
                    reply_text=prompts["demographics"],
                    quick_replies=[],
                    input_type="demographics",
                    stage="CHIEF_COMPLAINT",
                    is_complete=False,
                    red_flag=session.red_flag,
                    red_flag_reason=session.red_flag_reason,
                    structured_summary=session.summary_json,
                    intake_stage="demographics",
                    prefill=merged,
                )
            return ChatResponse(
                reply_text=prompts["voice_reprompt"],
                quick_replies=[],
                input_type="demographics",
                stage="CHIEF_COMPLAINT",
                is_complete=False,
                red_flag=session.red_flag,
                red_flag_reason=session.red_flag_reason,
                structured_summary=session.summary_json,
                intake_stage="demographics",
                prefill=None,
            )

        if intake_stage == "doctor_preference":
            pref = body.doctor_preference
            if pref is None:
                pref = parse_doctor_pref(body.message, body.language)
            if pref in VALID_DOCTOR_PREFS:
                store.update_intake_fields(
                    body.session_id,
                    doctor_preference=pref,
                    intake_stage="done",
                )
                await broadcaster.publish("session_updated", body.session_id)
                cc_reply, cc_chips, cc_itype = get_fallback_question(body.language, "CHIEF_COMPLAINT")
                return ChatResponse(
                    reply_text=cc_reply,
                    quick_replies=cc_chips,
                    input_type=cc_itype,  # type: ignore[arg-type]
                    stage="CHIEF_COMPLAINT",
                    is_complete=False,
                    red_flag=session.red_flag,
                    red_flag_reason=session.red_flag_reason,
                    structured_summary=session.summary_json,
                    intake_stage="done",
                )
            return ChatResponse(
                reply_text=prompts["voice_reprompt"],
                quick_replies=[],
                input_type="doctor_preference",
                stage="CHIEF_COMPLAINT",
                is_complete=False,
                red_flag=session.red_flag,
                red_flag_reason=session.red_flag_reason,
                structured_summary=session.summary_json,
                intake_stage="doctor_preference",
            )

    # Validate body_zones when input_source == "body_map"
    validated_zones: list[str] | None = None
    if body.input_source == "body_map":
        try:
            validated_zones = validate_body_zones(body.body_zones)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    # Correction guard
    if body.is_correction:
        if current_stage != "READY_FOR_SUMMARY" or correction_used:
            raise HTTPException(
                status_code=400,
                detail="Correction turn is only allowed once at READY_FOR_SUMMARY.",
            )
        turn_count = int(state["turn_count"])
    else:
        turn_count = int(state["turn_count"]) + 1

    # Assign deterministic server-side utterance IDs
    prior_patient_utts = [h for h in history if h.get("role") == "patient"]
    patient_count = len(prior_patient_utts)
    ai_count = sum(1 for h in history if h.get("role") == "assistant")
    u_id = f"u_{patient_count + 1:02d}"
    a_id = f"a_{ai_count + 1:02d}"
    now_iso = _utc_iso()
    norm_source = "text" if body.input_source == "keyboard" else body.input_source

    utt_entry: dict[str, Any] = {
        "id": u_id,
        "role": "patient",
        "text": body.message,
        "language": body.language,
        "input_source": norm_source,
        "ts_utc": now_iso,
    }
    if validated_zones is not None:
        utt_entry["zones"] = validated_zones
    history.append(utt_entry)

    # 1. Server-side versioned triage check BEFORE calling LLM
    triage_res = evaluate_triage(
        body.message,
        utterance_id=u_id,
        zones=validated_zones,
        recent_patient_utterances=prior_patient_utts,
    )
    if triage_res.red_flag:
        reason = triage_res.reason or "Urgent clinical red flag detected"
        store.set_red_flag_immediate(body.session_id, reason)
        await broadcaster.publish("red_flag", body.session_id)
        logger.warning("Red flag triggered on session id=%s turn=%d rule=%s", body.session_id, turn_count, triage_res.matched_rule_id)

        updated_summary = session.summary_json.model_copy(deep=True)
        new_prov_items: list[ProvenanceItem] = []
        if not updated_summary.chief_complaint or body.is_correction:
            updated_summary.chief_complaint = body.message[:200]
            new_prov_items.append(
                ProvenanceItem(field_path="chief_complaint", utterance_id=u_id, quote=body.message[:200])
            )

        prov_store, verified_prov = validate_and_merge_provenance(prov_store, new_prov_items, history)
        updated_summary.provenance = verified_prov
        unresolved = compute_unresolved_questions(body.mode, updated_summary, [], existing_unresolved)

        triage_audit.append(
            {
                "turn": turn_count,
                "utterance_id": u_id,
                "rule_version": triage_res.rule_version,
                "matched_rule_ids": [m.rule_id for m in triage_res.matches],
                "rule_flag": True,
                "llm_flag": False,
                "final_flag": True,
                "evaluated_at": now_iso,
            }
        )

        reply_text = (
            SELF_HARM_SUPPORT_MESSAGES[body.language]
            if triage_res.is_self_harm
            else RED_FLAG_PATIENT_MESSAGES[body.language]
        )
        history.append(
            {
                "id": a_id,
                "role": "assistant",
                "text": reply_text,
                "language": body.language,
                "input_source": "system",
                "ts_utc": now_iso,
            }
        )

        store.update_chat_turn(
            session_id=body.session_id,
            history=history,
            stage="READY_FOR_SUMMARY",
            turn_count=turn_count,
            summary=updated_summary,
            provenance=prov_store,
            unresolved=unresolved,
            triage_audit=triage_audit,
            red_flag=True,
            red_flag_reason=reason,
            correction_used=True if body.is_correction else None,
        )
        return ChatResponse(
            reply_text=reply_text,
            quick_replies=[],
            input_type="none",
            stage="READY_FOR_SUMMARY",
            is_complete=True,
            red_flag=True,
            red_flag_reason=reason,
            structured_summary=updated_summary,
            unsure_fields=[],
            confirmation_card=None,
            utterance_id=u_id,
            unresolved_questions=unresolved,
        )

    # 2. Normal LLM turn (or correction turn) using server-stored history
    resp = generate_chat_turn(
        language=body.language,
        mode=body.mode,
        current_stage=current_stage,
        turn_count=turn_count,
        history=history,
        existing_summary=session.summary_json,
        latest_message=body.message,
        latest_utterance_id=u_id,
        is_correction=body.is_correction,
    )

    if not body.is_correction:
        final_stage, is_complete = validate_stage_transition(current_stage, resp.stage, turn_count)
        resp.stage = final_stage
        resp.is_complete = is_complete or resp.is_complete
    else:
        resp.stage = "READY_FOR_SUMMARY"
        resp.is_complete = True

    if resp.stage != "READY_FOR_SUMMARY":
        resp.confirmation_card = None

    if resp.red_flag:
        resp.red_flag_reason = resp.red_flag_reason or "LLM flagged urgent clinical concern"

    # Body-map submission: server sets socrates.site, provenance, and lock
    new_body_map_used = body_map_used
    new_site_locked = site_locked
    extra_unsure: list[str] = []
    if validated_zones is not None:
        new_body_map_used = True
        if validated_zones == ["unsure"]:
            resp.structured_summary.socrates.site = ""
            new_site_locked = False
            extra_unsure.append("socrates.site")
            # Remove any LLM provenance for socrates.site on unsure
            resp.structured_summary.provenance = [
                p for p in resp.structured_summary.provenance if p.field_path != "socrates.site"
            ]
        else:
            canonical_site = "; ".join(BODY_ZONE_LABELS[z] for z in validated_zones)
            resp.structured_summary.socrates.site = canonical_site
            new_site_locked = True
            resp.structured_summary.provenance = [
                p for p in resp.structured_summary.provenance if p.field_path != "socrates.site"
            ] + [ProvenanceItem(field_path="socrates.site", utterance_id=u_id, quote=body.message[:200])]
    elif site_locked:
        # Lock socrates.site unless this is a correction turn with a valid provenance quote for socrates.site
        corr_site_prov = next(
            (p for p in resp.structured_summary.provenance if p.field_path == "socrates.site"),
            None,
        )
        if not (body.is_correction and corr_site_prov):
            resp.structured_summary.socrates.site = session.summary_json.socrates.site
            resp.structured_summary.provenance = [
                p for p in resp.structured_summary.provenance if p.field_path != "socrates.site"
            ]

    # Server guard for returning input_type == "body_map"
    if resp.input_type == "body_map":
        can_use_body_map = (
            resp.stage == "CLINICAL_PROBING"
            and not resp.structured_summary.socrates.site.strip()
            and not new_body_map_used
            and not body.is_correction
        )
        if not can_use_body_map:
            resp.input_type = "chips" if resp.quick_replies else "free_text"

    # Server provenance validation & merge
    prov_store, verified_prov = validate_and_merge_provenance(
        prov_store, resp.structured_summary.provenance, history
    )
    resp.structured_summary.provenance = verified_prov

    # Server unresolved questions computation
    all_unsure = list(dict.fromkeys((resp.unsure_fields or []) + extra_unsure))
    unresolved = compute_unresolved_questions(
        body.mode, resp.structured_summary, all_unsure, existing_unresolved
    )

    # Triage audit entry
    triage_audit.append(
        {
            "turn": turn_count,
            "utterance_id": u_id,
            "rule_version": triage_res.rule_version,
            "matched_rule_ids": [],
            "rule_flag": False,
            "llm_flag": resp.red_flag,
            "final_flag": resp.red_flag,
            "evaluated_at": now_iso,
        }
    )

    history.append(
        {
            "id": a_id,
            "role": "assistant",
            "text": resp.reply_text,
            "language": body.language,
            "input_source": "system",
            "ts_utc": now_iso,
        }
    )

    store.update_chat_turn(
        session_id=body.session_id,
        history=history,
        stage=resp.stage,
        turn_count=turn_count,
        summary=resp.structured_summary,
        provenance=prov_store,
        unresolved=unresolved,
        triage_audit=triage_audit,
        red_flag=resp.red_flag,
        red_flag_reason=resp.red_flag_reason,
        correction_used=True if body.is_correction else None,
        body_map_used=new_body_map_used,
        site_locked=new_site_locked,
    )
    if req_id:
        store.save_ledger_entry(
            body.session_id,
            req_id,
            "chat",
            {
                "utterance_id": u_id,
                "assistant_id": a_id,
                "input_type": resp.input_type,
                "quick_replies": resp.quick_replies,
            },
        )
    await broadcaster.publish("red_flag" if resp.red_flag else "session_updated", body.session_id)
    logger.info("Chat turn session=%s turn=%d stage=%s red_flag=%s", body.session_id, turn_count, resp.stage, resp.red_flag)

    return ChatResponse(
        **resp.model_dump(),
        utterance_id=u_id,
        unresolved_questions=unresolved,
    )


# --- OCR ---

@app.post("/api/ocr", response_model=OcrResponse)
async def ocr_upload(
    request: Request,
    file: UploadFile = File(...),
    session_id: Optional[str] = Form(default=None),
    client_request_id: Optional[str] = Form(default=None),
) -> OcrResponse:
    rate_limiter.check(request, "ocr")
    req_id = _validate_client_request_id(client_request_id)

    if session_id and req_id:
        ledger = store.get_ledger_entry(session_id, req_id)
        if ledger:
            existing_sess = store.get_session(session_id)
            if existing_sess:
                return existing_sess.ocr_json

    if file.content_type not in ALLOWED_IMAGE_TYPES:
        raise HTTPException(status_code=400, detail="Unsupported image type. Use JPEG, PNG, or WEBP.")

    data = await file.read()
    if not data or len(data) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=400, detail="Image must be non-empty and under 10 MB.")

    result = extract_ocr_from_image(data, file.content_type)
    del data

    if session_id:
        try:
            updated = store.append_ocr(session_id, result)
            if req_id:
                store.save_ledger_entry(
                    session_id,
                    req_id,
                    "ocr",
                    {"doc_count": len(updated.ocr_json.documents)},
                )
            await broadcaster.publish("session_updated", session_id)
            logger.info("OCR attached to session=%s docs=%d", session_id, len(result.documents))
            return updated.ocr_json
        except KeyError:
            raise HTTPException(status_code=404, detail="Session not found")
        except SignedLockError:
            return JSONResponse(status_code=409, content={"detail": "already_signed", "code": "already_signed"})  # type: ignore[return-value]

    return result


# --- Voice (Sarvam proxy or fallback) ---

@app.post("/api/voice/stt")
async def voice_stt(
    request: Request,
    file: UploadFile = File(...),
    language: str = Form(default="en"),
) -> dict[str, Any]:
    rate_limiter.check(request, "voice")
    s = get_settings()
    if not s.sarvam_api_key:
        return {"fallback": True}

    audio_bytes = await file.read()
    lang_code = SARVAM_LANG_MAP.get(language, "en-IN")
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.post(
                "https://api.sarvam.ai/speech-to-text",
                headers={"api-subscription-key": s.sarvam_api_key},
                files={"file": (file.filename or "audio.webm", audio_bytes, file.content_type or "audio/webm")},
                data={"language_code": lang_code, "model": "saarika:v2"},
            )
            if resp.status_code != 200:
                return {"fallback": True}
            data = resp.json()
            return {"fallback": False, "transcript": data.get("transcript", "")}
    except Exception:
        return {"fallback": True}


@app.post("/api/voice/tts")
async def voice_tts(
    request: Request,
    sarvam_client: httpx.AsyncClient = Depends(get_sarvam_client),
) -> Response:
    rate_limiter.check(request, "voice")
    s = get_settings()
    if not s.sarvam_api_key:
        return JSONResponse({"fallback": True}, headers={"X-TTS-Cache": "miss"})

    body = await request.json()
    text = str(body.get("text", "")).strip()
    language = str(body.get("language", "en"))
    prompt_id = body.get("prompt_id")
    if prompt_id is not None:
        prompt_id = str(prompt_id).strip() or None
    if not text:
        return JSONResponse({"fallback": True}, headers={"X-TTS-Cache": "miss"})

    entry, cache_status = await tts_cache.synthesize(
        sarvam_client,
        text,
        language,
        prompt_id=prompt_id,
    )
    if entry is None:
        return JSONResponse({"fallback": True}, headers={"X-TTS-Cache": cache_status})
    return Response(
        content=entry.audio_bytes,
        media_type=entry.content_type,
        headers={"X-TTS-Cache": cache_status},
    )


@app.post("/api/tts/warm")
async def warm_tts(
    request: Request,
    sarvam_client: httpx.AsyncClient = Depends(get_sarvam_client),
) -> dict[str, Any]:
    rate_limiter.check(request, "voice")
    body = await request.json()
    if not isinstance(body, list):
        raise HTTPException(status_code=400, detail="Request body must be a JSON array")
    if len(body) > 8:
        raise HTTPException(status_code=400, detail="Maximum 8 items allowed per warm request")
    items = [it for it in body if isinstance(it, dict)]
    result = await tts_cache.warm_prompts(sarvam_client, items)
    return {"status": "ok", **result}


# --- FHIR R4 Export ---

@app.post("/api/fhir/export/{session_id}")
async def export_fhir(
    session_id: str,
    body: FhirExportRequest,
    _doctor: str = Depends(require_doctor_auth),
) -> dict[str, Any]:
    session = store.get_session(session_id)
    if not session:
        raise HTTPException(status_code=404, detail="Session not found")

    if session.status not in ("approved", "exported"):
        raise HTTPException(
            status_code=400,
            detail="Session must be approved by a doctor before FHIR R4 export.",
        )

    s = get_settings()
    if not body.dry_run and s.is_public_fhir and not body.confirm_public_sandbox:
        raise HTTPException(
            status_code=400,
            detail="Public FHIR sandbox (hapi.fhir.org) requires explicit confirmation for demo-only data.",
        )

    effective_include_abha = bool(body.include_abha and s.is_trusted_fhir_host)
    bundle, ocr_items_excluded = build_fhir_bundle(session, include_abha=effective_include_abha)
    document_bundle = build_abdm_document_bundle(bundle, session)
    if body.dry_run:
        return {
            "ok": True,
            "dry_run": True,
            "include_abha_applied": effective_include_abha,
            "ocr_items_excluded": ocr_items_excluded,
            "bundle": bundle,
            "document_bundle": document_bundle,
        }

    result = await export_fhir_bundle(bundle, ocr_items_excluded)
    result["document_bundle"] = document_bundle
    result["include_abha_applied"] = effective_include_abha
    if result.get("ok"):
        store.mark_exported(session_id, result["bundle_id"], bundle)
        await broadcaster.publish("session_exported", session_id)
        logger.info("FHIR exported session=%s bundle_id=%s", session_id, result["bundle_id"])
    return result
