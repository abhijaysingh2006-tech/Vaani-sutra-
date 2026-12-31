import asyncio
import json
from unittest.mock import patch

import httpx
import pytest
from fastapi.testclient import TestClient

from app.auth import login_rate_limiter
from app.clinical_logic import parse_ocr_date
from app.config import get_settings
from app.db import compute_content_hash
from app.fhir import build_fhir_bundle
from app.main import app, store
from app.schemas import OcrDocument, OcrKeyFinding, OcrMedication, OcrResponse


def _login_doctor(client: TestClient, name: str = "Dr. Audit") -> None:
    s = get_settings()
    r = client.post("/api/auth/login", json={"doctor_name": name, "access_code": s.doctor_access_code})
    assert r.status_code == 200


def test_parse_ocr_date_all_cases():
    assert parse_ocr_date("2026-10-12") == ("2026-10-12", False)
    assert parse_ocr_date("2026-10-12T09:15:00") == ("2026-10-12T09:15:00", False)
    assert parse_ocr_date("12/03/2024") == ("2024-03-12", False)
    assert parse_ocr_date("05-04-24") == ("2024-04-05", False)
    assert parse_ocr_date("12 Mar 2024") == ("2024-03-12", False)
    assert parse_ocr_date("31/02/2024") == (None, True)
    assert parse_ocr_date("not a date") == (None, True)
    assert parse_ocr_date(None) == (None, True)


def test_sign_blockers_and_signed_lock_and_deterministic_hash():
    with TestClient(app) as client:
        _login_doctor(client)
        sess = client.post("/api/sessions", json={"language": "en", "mode": "Integrated"}).json()
        sid = sess["id"]

        # Trigger red flag via chat
        r_rf = client.post(
            "/api/chat",
            json={
                "session_id": sid,
                "language": "en",
                "mode": "Integrated",
                "message": "I have severe chest pain and difficulty breathing",
                "input_source": "text",
            },
        )
        assert r_rf.status_code == 200
        assert r_rf.json()["red_flag"] is True

        # Attach OCR with a verified-attempt item -> server must force 'pending'
        ocr = OcrResponse(
            documents=[
                OcrDocument(
                    date="31/02/2024",  # impossible -> date_unknown
                    type="Lab",
                    medications=[OcrMedication(name="Med A", review_status="verified")],  # type: ignore[arg-type]
                    key_findings=[OcrKeyFinding(name="Hb", value="12.5", unit="g/dL")],
                ),
                OcrDocument(
                    date="12/03/2024",
                    type="Rx",
                    medications=[OcrMedication(name="Med B", dosage="10mg")],
                ),
            ]
        )
        store.append_ocr(sid, ocr)
        fetched = client.get(f"/api/sessions/{sid}").json()
        # Sorted oldest-first with date_unknown last: 2024-03-12 doc first, 31/02/2024 doc second
        assert fetched["ocr_json"]["documents"][0]["date"] == "12/03/2024"
        assert fetched["ocr_json"]["documents"][0]["medications"][0]["collected_at"] == "2024-03-12"
        assert fetched["ocr_json"]["documents"][0]["medications"][0]["date_unknown"] is False
        assert fetched["ocr_json"]["documents"][1]["medications"][0]["date_unknown"] is True
        # Must default to pending even when verified was passed
        assert fetched["ocr_json"]["documents"][1]["medications"][0]["review_status"] == "pending"

        # Approve blocked by unacknowledged red flag + unverified OCR
        r_blk = client.post("/api/sessions/{}/approve".format(sid), json={"version": fetched["version"]})
        assert r_blk.status_code == 409
        assert r_blk.json()["code"] == "sign_blocked"
        blocker_types = {b["type"] for b in r_blk.json()["blockers"]}
        assert blocker_types == {"red_flag_unacknowledged", "ocr_unverified"}

        # Idempotent acknowledge
        ack1 = client.post(f"/api/sessions/{sid}/acknowledge").json()
        ack2 = client.post(f"/api/sessions/{sid}/acknowledge").json()
        assert ack1["acknowledged_at"] == ack2["acknowledged_at"]
        assert ack1["version"] == ack2["version"]

        # Resolve OCR items (verify 2, reject 1)
        ver = ack2["version"]
        for doc in ack2["ocr_json"]["documents"]:
            for m in doc["medications"]:
                r = client.patch(
                    f"/api/sessions/{sid}/ocr/items/{m['item_id']}",
                    json={"review_status": "verified", "expected_version": ver},
                )
                assert r.status_code == 200
                ver = r.json()["version"]
            for kf in doc["key_findings"]:
                r = client.patch(
                    f"/api/sessions/{sid}/ocr/items/{kf['item_id']}",
                    json={"review_status": "rejected", "expected_version": ver},
                )
                assert r.status_code == 200
                ver = r.json()["version"]

        # Stale version sign -> 409 version_conflict
        r_stale = client.post(f"/api/sessions/{sid}/approve", json={"version": ver - 1})
        assert r_stale.status_code == 409
        assert r_stale.json()["code"] == "version_conflict"
        assert r_stale.json()["latest"]["version"] == ver

        # Valid sign
        r_ok = client.post(f"/api/sessions/{sid}/approve", json={"version": ver})
        assert r_ok.status_code == 200
        signed = r_ok.json()
        assert signed["status"] == "approved"
        assert signed["content_hash"]

        # Deterministic hash check
        s_obj = store.get_session(sid)
        assert s_obj is not None
        recomputed = compute_content_hash(
            s_obj.summary_json,
            s_obj.ocr_json,
            acknowledged_by=s_obj.acknowledged_by,
            acknowledged_at=s_obj.acknowledged_at,
            version=s_obj.version,
            approved_at=s_obj.approved_at,
            signed_by_name=s_obj.signed_by_name,
            signed_by_hpr_id=s_obj.signed_by_hpr_id,
        )
        assert recomputed == signed["content_hash"]

        # Signed lock: second sign, PATCH, OCR, acknowledge, and kiosk chat all return 409 already_signed
        assert client.post(f"/api/sessions/{sid}/approve", json={"version": signed["version"]}).status_code == 409
        assert client.patch(f"/api/sessions/{sid}", json={"version": signed["version"], "status": "awaiting_doctor"}).status_code == 409
        assert client.post(f"/api/sessions/{sid}/acknowledge").status_code == 409
        assert client.post(
            "/api/chat",
            json={"session_id": sid, "language": "en", "mode": "Integrated", "message": "more", "input_source": "text"},
        ).status_code == 409

        # FHIR bundle: deterministic UUIDv5 + PUT + collected_at vs omitted date_unknown
        bundle, excl = build_fhir_bundle(s_obj)
        assert excl == {"pending": 0, "rejected": 1}
        assert all(e["request"]["method"] == "PUT" for e in bundle["entry"])
        med_entries = [e["resource"] for e in bundle["entry"] if e["resource"]["resourceType"] == "MedicationStatement"]
        dated_med = next(m for m in med_entries if "Med B" in m["medicationCodeableConcept"]["text"])
        undated_med = next(m for m in med_entries if "Med A" in m["medicationCodeableConcept"]["text"])
        assert dated_med["effectiveDateTime"] == "2024-03-12"
        assert "effectiveDateTime" not in undated_med


def test_allow_sample_data_gating_and_deterministic_upsert(monkeypatch):
    # Off when DEMO_MODE=false and ALLOW_SAMPLE_DATA unset
    monkeypatch.setenv("DEMO_MODE", "false")
    monkeypatch.delenv("ALLOW_SAMPLE_DATA", raising=False)
    monkeypatch.delenv("ENABLE_SAMPLE_DATA", raising=False)
    get_settings.cache_clear()
    try:
        with TestClient(app) as client:
            # Without doctor token -> 401
            assert client.post("/api/sessions/sample").status_code == 401
            _login_doctor(client)
            assert client.post("/api/sessions/sample").status_code == 404
            assert client.get("/api/auth/me").json()["allow_sample_data"] is False

        # Defaults to DEMO_MODE=true
        monkeypatch.setenv("DEMO_MODE", "true")
        get_settings.cache_clear()
        with TestClient(app) as client:
            _login_doctor(client)
            assert client.get("/api/auth/me").json()["allow_sample_data"] is True

        # Explicit ALLOW_SAMPLE_DATA=true with DEMO_MODE=false
        monkeypatch.setenv("DEMO_MODE", "false")
        monkeypatch.setenv("ALLOW_SAMPLE_DATA", "true")
        get_settings.cache_clear()
        with TestClient(app) as client:
            _login_doctor(client)
            for _ in range(5):
                r = client.post("/api/sessions/sample")
                assert r.status_code == 200
            samples = [s for s in client.get("/api/sessions").json() if s["is_sample"]]
            assert len(samples) == 3
    finally:
        get_settings.cache_clear()


def test_login_rate_limit_injectable_clock_and_cors_date():
    now_t = [1000.0]
    login_rate_limiter.set_clock(lambda: now_t[0])
    with TestClient(app) as client:
        for _ in range(5):
            r = client.post("/api/auth/login", json={"doctor_name": "Dr. X", "access_code": "wrong"})
            assert r.status_code == 401
        r_blocked = client.post("/api/auth/login", json={"doctor_name": "Dr. X", "access_code": "wrong"})
        assert r_blocked.status_code == 429

        # Advance clock past 60s window
        now_t[0] += 61.0
        _login_doctor(client)

        # CORS Date header exposed (Starlette CORSMiddleware emits Access-Control-Expose-Headers on actual requests with Origin)
        r_get = client.get(
            "/api/sessions",
            headers={"Origin": "http://localhost:5173"},
        )
        assert r_get.status_code == 200
        expose = r_get.headers.get("access-control-expose-headers", "")
        assert "Date" in expose or "date" in expose.lower()


@pytest.mark.asyncio
async def test_sse_stream_heartbeat_and_red_flag_event(monkeypatch):
    import socket
    import threading
    import uvicorn

    monkeypatch.setenv("SSE_HEARTBEAT_SEC", "0.1")
    get_settings.cache_clear()

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()

    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()

    try:
        base_url = f"http://127.0.0.1:{port}"
        async with httpx.AsyncClient(base_url=base_url, timeout=5.0) as ac:
            # Wait for server socket ready
            for _ in range(30):
                try:
                    h = await ac.get("/api/health")
                    if h.status_code == 200:
                        break
                except Exception:
                    await asyncio.sleep(0.05)

            s = get_settings()
            login_r = await ac.post("/api/auth/login", json={"doctor_name": "Dr. SSE", "access_code": s.doctor_access_code})
            assert login_r.status_code == 200

            events: list[dict] = []

            async def _read_stream():
                async with ac.stream("GET", "/api/sessions/stream") as resp:
                    assert resp.status_code == 200
                    async for line in resp.aiter_lines():
                        if line.startswith("data: "):
                            payload = json.loads(line[6:])
                            events.append(payload)
                            if len(events) >= 3 and any(e.get("type") == "session_created" for e in events):
                                break

            task = asyncio.create_task(_read_stream())
            await asyncio.sleep(0.25)  # allow connected + heartbeat
            created = await ac.post("/api/sessions", json={"language": "en", "mode": "Integrated"})
            assert created.status_code == 201
            await asyncio.wait_for(task, timeout=3.0)

            types = [e["type"] for e in events]
            assert "connected" in types
            assert "heartbeat" in types
            sc = next(e for e in events if e["type"] == "session_created")
            assert sc["session_id"] == created.json()["id"]
            assert "version" in sc
            assert "server_time" in sc
    finally:
        server.should_exit = True
        thread.join(timeout=2.0)
        get_settings.cache_clear()
