import os
import sys
from pathlib import Path

from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.config import get_settings
from app.db import SessionStore
from app.fhir import build_fhir_bundle
from app.main import app


def _login_doctor(client: TestClient, doctor_name: str | None = None, hpr_id: str | None = None):
    payload: dict[str, object] = {"access_code": get_settings().doctor_access_code}
    if doctor_name is not None:
        payload["doctor_name"] = doctor_name
    if hpr_id is not None:
        payload["hpr_id"] = hpr_id
    return client.post("/api/auth/login", json=payload)


def test_sqlite_wal_and_connection_pragmas(tmp_path):
    db_file = tmp_path / "wal_test.db"
    store = SessionStore(str(db_file))
    conn = store._connect()
    try:
        jm = conn.execute("PRAGMA journal_mode;").fetchone()[0]
        bt = conn.execute("PRAGMA busy_timeout;").fetchone()[0]
        fk = conn.execute("PRAGMA foreign_keys;").fetchone()[0]
        sd = conn.execute("PRAGMA secure_delete;").fetchone()[0]
        assert str(jm).lower() == "wal"
        assert int(bt) == 5000
        assert int(fk) == 1
        assert int(sd) == 1
    finally:
        conn.close()


def test_signer_identity_backward_compatible_and_require_signer_name(monkeypatch):
    with TestClient(app) as client:
        # 1. Login without doctor_name succeeds
        r = _login_doctor(client)
        assert r.status_code == 200
        assert r.json()["authenticated"] is True
        assert r.json()["doctor_name"] is None

        # Create & finish session
        s = client.post("/api/sessions", json={"language": "en", "mode": "Integrated", "consent_version": "DPDP-2026-v1"}).json()
        sid = s["id"]
        fin = client.post(f"/api/sessions/{sid}/finish")
        assert fin.status_code == 200
        ver = fin.json()["version"]

        # With REQUIRE_SIGNER_NAME=false (default), signing without name succeeds with signed_by_name=None
        app_res = client.post(f"/api/sessions/{sid}/approve", json={"version": ver})
        assert app_res.status_code == 200
        approved = app_res.json()
        assert approved["signed_by_name"] is None
        assert approved["signed_by_hpr_id"] is None

        # Practitioner in FHIR bundle uses "Not recorded" and omits HPR identifier
        from app.schemas import SessionOut
        bundle, _ = build_fhir_bundle(SessionOut.model_validate(approved))
        prac = next(e["resource"] for e in bundle["entry"] if e["resource"]["resourceType"] == "Practitioner")
        assert prac["name"][0]["text"] == "Not recorded"
        assert "identifier" not in prac

        # 2. With REQUIRE_SIGNER_NAME=true, blank name returns 409 signer_name_missing
        monkeypatch.setenv("REQUIRE_SIGNER_NAME", "true")
        get_settings.cache_clear()
        try:
            s2 = client.post("/api/sessions", json={"language": "en", "mode": "Integrated", "consent_version": "DPDP-2026-v1"}).json()
            sid2 = s2["id"]
            fin2 = client.post(f"/api/sessions/{sid2}/finish")
            ver2 = fin2.json()["version"]
            blk = client.post(f"/api/sessions/{sid2}/approve", json={"version": ver2})
            assert blk.status_code == 409
            assert any(b["type"] == "signer_name_missing" for b in blk.json()["blockers"])

            # Providing signer_name & signer_hpr_id in body succeeds and hashes both
            ok = client.post(
                f"/api/sessions/{sid2}/approve",
                json={"version": ver2, "signer_name": "Dr. Rao", "signer_hpr_id": "HPR-99-001"},
            )
            assert ok.status_code == 200
            signed2 = ok.json()
            assert signed2["signed_by_name"] == "Dr. Rao"
            assert signed2["signed_by_hpr_id"] == "HPR-99-001"
            bundle2, _ = build_fhir_bundle(SessionOut.model_validate(signed2))
            prac2 = next(e["resource"] for e in bundle2["entry"] if e["resource"]["resourceType"] == "Practitioner")
            assert prac2["name"][0]["text"] == "Dr. Rao"
            assert prac2["identifier"][0]["value"] == "HPR-99-001"
        finally:
            monkeypatch.delenv("REQUIRE_SIGNER_NAME", raising=False)
            get_settings.cache_clear()
