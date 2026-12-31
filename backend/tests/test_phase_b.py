import io
import json
import sys
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.config import get_settings
from app.db import SessionStore
from app.fhir import build_fhir_bundle
from app.main import app
from app.schemas import GeminiChatResponse, OcrResponse, SessionOut, StructuredSummary


def _login_doctor(client: TestClient):
    res = client.post(
        "/api/auth/login",
        json={"doctor_name": "Dr. Vitals", "access_code": get_settings().doctor_access_code},
    )
    assert res.status_code == 200


def test_vitals_validation_red_flags_adult_gating_and_fhir():
    with TestClient(app) as client:
        _login_doctor(client)

        # Create adult patient session (age 28)
        s = client.post(
            "/api/sessions",
            json={"language": "en", "mode": "Allopathy", "consent_version": "DPDP-2026-v1", "intake_stage": "demographics"},
        ).json()
        sid = s["id"]
        # Set patient_age=28 via intake
        client.post(
            "/api/chat",
            json={
                "session_id": sid,
                "language": "en",
                "mode": "Allopathy",
                "message": "28 female",
                "input_source": "demographics",
                "input_type": "demographics",
                "patient_age": "28",
                "patient_gender": "female",
            },
        )
        fin = client.post(f"/api/sessions/{sid}/finish").json()
        ver = fin["version"]

        # Validation error (422 with field name): sys <= dia
        bad_bp = client.patch(
            f"/api/sessions/{sid}",
            json={"version": ver, "vitals": {"bp_systolic": 90, "bp_diastolic": 100}},
        )
        assert bad_bp.status_code == 422
        assert bad_bp.json()["detail"]["field"] == "bp_systolic"

        # Hypoxia + High Fever + Hypertensive crisis + Tachycardia
        rf_res = client.patch(
            f"/api/sessions/{sid}",
            json={
                "version": ver,
                "vitals": {
                    "bp_systolic": 190,
                    "bp_diastolic": 125,
                    "spo2": 88,
                    "pulse_bpm": 140,
                    "temp_c": 40.5,
                },
            },
        )
        assert rf_res.status_code == 200
        rf_sess = rf_res.json()
        ver = rf_sess["version"]
        assert rf_sess["red_flag"] is True
        active_ids = {vf["rule_id"] for vf in rf_sess["vital_flags_json"] if vf["status"] == "active"}
        assert active_ids == {
            "RF_VITAL_HYPOXIA",
            "RF_VITAL_HIGH_FEVER",
            "RF_VITAL_HYPERTENSIVE_CRISIS",
            "RF_VITAL_TACHYCARDIA",
        }

        # Blocked from signing until acknowledged
        blk = client.post(f"/api/sessions/{sid}/approve", json={"version": ver})
        assert blk.status_code == 409
        assert blk.json()["code"] == "sign_blocked"

        # Correcting vitals resolves flags and clears red_flag
        fixed = client.patch(
            f"/api/sessions/{sid}",
            json={
                "version": ver,
                "vitals": {
                    "bp_systolic": 120,
                    "bp_diastolic": 80,
                    "spo2": 98,
                    "pulse_bpm": 76,
                    "temp_c": 37.0,
                },
            },
        )
        assert fixed.status_code == 200
        fixed_sess = fixed.json()
        ver = fixed_sess["version"]
        assert fixed_sess["red_flag"] is False
        assert all(vf["status"] == "resolved" for vf in fixed_sess["vital_flags_json"])

        # Sign succeeds now and includes vitals in FHIR Observations
        signed = client.post(f"/api/sessions/{sid}/approve", json={"version": ver})
        assert signed.status_code == 200
        signed_obj = SessionOut.model_validate(signed.json())
        bundle, _ = build_fhir_bundle(signed_obj)
        vital_obs = [
            e["resource"]
            for e in bundle["entry"]
            if e["resource"]["resourceType"] == "Observation"
            and "https://nrces.in/ndhm/fhir/r4/StructureDefinition/ObservationVitalSigns"
            in (e["resource"].get("meta", {}).get("profile") or [])
        ]
        codes = {o["code"]["coding"][0]["code"]: o for o in vital_obs}
        assert {"85354-9", "59408-5", "8867-4", "8310-5"} <= set(codes.keys())
        bp_comps = {c["code"]["coding"][0]["code"]: c["valueQuantity"] for c in codes["85354-9"]["component"]}
        assert bp_comps["8480-6"]["value"] == 120
        assert bp_comps["8480-6"]["code"] == "mm[Hg]"
        assert bp_comps["8462-4"]["value"] == 80

        # Pediatric (<18) skips adult-only BP & pulse rules
        s_kid = client.post(
            "/api/sessions",
            json={"language": "en", "mode": "Allopathy", "consent_version": "DPDP-2026-v1", "intake_stage": "demographics"},
        ).json()
        kid_id = s_kid["id"]
        client.post(
            "/api/chat",
            json={
                "session_id": kid_id,
                "language": "en",
                "mode": "Allopathy",
                "message": "<18 male",
                "input_source": "demographics",
                "input_type": "demographics",
                "patient_age": "<18",
                "patient_gender": "male",
            },
        )
        kid_fin = client.post(f"/api/sessions/{kid_id}/finish").json()
        kid_vitals = client.patch(
            f"/api/sessions/{kid_id}",
            json={
                "version": kid_fin["version"],
                "vitals": {"bp_systolic": 185, "bp_diastolic": 122, "pulse_bpm": 145},
            },
        )
        assert kid_vitals.status_code == 200
        assert kid_vitals.json()["red_flag"] is False


def test_idempotency_ledger_and_retention_wal_wipe(tmp_path):
    db_file = tmp_path / "wipe_test.db"
    local_store = SessionStore(str(db_file))
    marker = "UNIQUE_PHI_MARKER_Z9X8C7"

    with patch("app.main.store", local_store):
        with TestClient(app) as client:
            sess = client.post(
                "/api/sessions",
                json={"language": "en", "mode": "Allopathy", "consent_version": "DPDP-2026-v1"},
            ).json()
            sid = sess["id"]

            # Malformed client_request_id -> 422 invalid_request_id
            bad_req = client.post(
                "/api/chat",
                json={
                    "session_id": sid,
                    "language": "en",
                    "mode": "Allopathy",
                    "message": "hello",
                    "input_source": "text",
                    "client_request_id": "not-a-uuid",
                },
            )
            assert bad_req.status_code == 422
            assert bad_req.json()["detail"]["code"] == "invalid_request_id"

            # Repeated valid UUID on /api/chat calls LLM only once
            req_uuid = str(uuid.uuid4())
            fake_resp = GeminiChatResponse(
                reply_text="How long have you had this?",
                quick_replies=["Today", "2 days"],
                input_type="chips",
                stage="CLINICAL_PROBING",
                is_complete=False,
                red_flag=False,
                structured_summary=StructuredSummary(chief_complaint="Fever"),
            )
            with patch("app.main.generate_chat_turn", return_value=fake_resp) as mock_llm:
                r1 = client.post(
                    "/api/chat",
                    json={
                        "session_id": sid,
                        "language": "en",
                        "mode": "Allopathy",
                        "message": f"Fever {marker}",
                        "input_source": "text",
                        "client_request_id": req_uuid,
                    },
                )
                assert r1.status_code == 200
                r2 = client.post(
                    "/api/chat",
                    json={
                        "session_id": sid,
                        "language": "en",
                        "mode": "Allopathy",
                        "message": f"Fever {marker}",
                        "input_source": "text",
                        "client_request_id": req_uuid,
                    },
                )
                assert r2.status_code == 200
                assert r2.json()["reply_text"] == r1.json()["reply_text"]
                assert mock_llm.call_count == 1

            # Repeated valid UUID on /api/ocr calls OCR only once
            ocr_uuid = str(uuid.uuid4())
            fake_ocr = OcrResponse(documents=[])
            with patch("app.main.extract_ocr_from_image", return_value=fake_ocr) as mock_ocr:
                o1 = client.post(
                    "/api/ocr",
                    data={"session_id": sid, "client_request_id": ocr_uuid},
                    files={"file": ("rx.png", io.BytesIO(b"\x89PNG\r\n\x1a\n1234"), "image/png")},
                )
                assert o1.status_code == 200
                o2 = client.post(
                    "/api/ocr",
                    data={"session_id": sid, "client_request_id": ocr_uuid},
                    files={"file": ("rx.png", io.BytesIO(b"\x89PNG\r\n\x1a\n1234"), "image/png")},
                )
                assert o2.status_code == 200
                assert mock_ocr.call_count == 1

            # Repeated valid UUID on /finish
            fin_uuid = str(uuid.uuid4())
            f1 = client.post(f"/api/sessions/{sid}/finish", json={"client_request_id": fin_uuid})
            f2 = client.post(f"/api/sessions/{sid}/finish", json={"client_request_id": fin_uuid})
            assert f1.status_code == 200 and f2.status_code == 200

    # Backdate created_at so retention wipe deletes everything, then checkpoint WAL
    old_ts = (datetime.now(timezone.utc) - timedelta(hours=48)).isoformat()
    conn = local_store._connect()
    try:
        conn.execute("UPDATE sessions SET created_at = ? WHERE id = ?", (old_ts, sid))
        conn.commit()
    finally:
        conn.close()

    deleted = local_store.purge_expired(retention_hours=24)
    assert deleted >= 1
    busy, _, _ = local_store._wal_checkpoint()
    assert busy == 0

    # Verify marker is absent from both DB file and WAL file bytes
    db_bytes = db_file.read_bytes()
    assert marker.encode("utf-8") not in db_bytes
    wal_file = Path(str(db_file) + "-wal")
    if wal_file.exists():
        assert marker.encode("utf-8") not in wal_file.read_bytes()


def test_allow_sample_data_precedence(monkeypatch):
    # 1. Default follows DEMO_MODE
    monkeypatch.delenv("ALLOW_SAMPLE_DATA", raising=False)
    monkeypatch.delenv("ENABLE_SAMPLE_DATA", raising=False)
    monkeypatch.setenv("DEMO_MODE", "true")
    get_settings.cache_clear()
    assert get_settings().allow_sample_data is True

    # 2. Deprecated ENABLE_SAMPLE_DATA fallback
    monkeypatch.setenv("DEMO_MODE", "false")
    monkeypatch.setenv("ENABLE_SAMPLE_DATA", "true")
    get_settings.cache_clear()
    assert get_settings().allow_sample_data is True

    # 3. Canonical ALLOW_SAMPLE_DATA overrides ENABLE_SAMPLE_DATA
    monkeypatch.setenv("ALLOW_SAMPLE_DATA", "false")
    monkeypatch.setenv("ENABLE_SAMPLE_DATA", "true")
    get_settings.cache_clear()
    assert get_settings().allow_sample_data is False

    monkeypatch.delenv("ALLOW_SAMPLE_DATA", raising=False)
    monkeypatch.delenv("ENABLE_SAMPLE_DATA", raising=False)
    monkeypatch.delenv("DEMO_MODE", raising=False)
    get_settings.cache_clear()
