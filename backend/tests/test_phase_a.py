import importlib.util
import json
import sys
from pathlib import Path

from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
ROOT_DIR = BACKEND_DIR.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.config import get_settings
from app.main import app


def _load_build_script():
    script_path = ROOT_DIR / "scripts" / "build_ayush_codebook.py"
    spec = importlib.util.spec_from_file_location("build_ayush_codebook", script_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _login_doctor(client: TestClient):
    res = client.post(
        "/api/auth/login",
        json={"doctor_name": "Dr. Ayush", "access_code": get_settings().doctor_access_code},
    )
    assert res.status_code == 200


def test_build_ayush_codebook_matched_unmatched_ambiguous_and_empty(tmp_path):
    mod = _load_build_script()
    src_dir = tmp_path / "source"
    src_dir.mkdir()
    curated = src_dir / "curated_terms.txt"
    curated.write_text("Jwara\nAmlapitta\nUnmatchedTerm\n", encoding="utf-8")
    out_path = tmp_path / "ayush_dual_codes.json"

    # 1. No source file -> empty schema
    rep_empty = mod.build_codebook(source_dir=src_dir, curated_path=curated, output_path=out_path)
    assert rep_empty["status"] == "no_source"
    data_empty = json.loads(out_path.read_text(encoding="utf-8"))
    assert data_empty["codebook_loaded"] is False
    assert data_empty["entries"] == []

    # 2. CSV with 1 matched, 1 ambiguous (2 rows for Amlapitta), 1 unmatched
    csv_file = src_dir / "namaste_test.csv"
    csv_file.write_text(
        "namaste_code,namaste_term_sa,namaste_term_en,tm2_code,tm2_title\n"
        "TEST-0001,Jwara,Fever,TM2-TEST-1,Fever pattern (TM2)\n"
        "TEST-0002,Amlapitta,Hyperacidity,,\n"
        "TEST-0003,Amlapitta,Acid reflux,,\n",
        encoding="utf-8",
    )
    rep = mod.build_codebook(source_dir=src_dir, curated_path=curated, output_path=out_path, report_path=None)
    assert rep["status"] == "built"
    assert len(rep["matched"]) == 1
    assert len(rep["unmatched"]) == 1 and rep["unmatched"][0]["term"] == "UnmatchedTerm"
    assert len(rep["ambiguous"]) == 1
    assert rep["ambiguous"][0]["term"] == "Amlapitta"
    assert {c["namaste_code"] for c in rep["ambiguous"][0]["candidates"]} == {"TEST-0002", "TEST-0003"}
    # Never auto-picks ambiguous
    built = json.loads(out_path.read_text(encoding="utf-8"))
    assert len(built["entries"]) == 1
    assert built["entries"][0]["namaste_code"] == "TEST-0001"


def test_ayush_codebook_search_patch_lock_and_fhir(tmp_path, monkeypatch):
    cb_path = tmp_path / "fixture_codebook.json"
    entries = [
        {
            "namaste_code": "TEST-0001",
            "namaste_term_sa": "Āmlapitta",
            "namaste_term_en": "Acid dyspepsia",
            "tm2_code": "SM12.0",
            "tm2_title": "Acid dyspepsia pattern (TM2)",
            "source": "fixture.csv",
        },
        {
            "namaste_code": "TEST-0002",
            "namaste_term_sa": "Jwara",
            "namaste_term_en": "Fever",
            "tm2_code": None,
            "tm2_title": None,
            "source": "fixture.csv",
        },
    ]
    for i in range(3, 14):
        entries.append(
            {
                "namaste_code": f"TEST-{i:04d}",
                "namaste_term_sa": f"Term{i}",
                "namaste_term_en": f"English{i}",
                "tm2_code": None,
                "tm2_title": None,
                "source": "fixture.csv",
            }
        )
    cb_path.write_text(
        json.dumps(
            {
                "codebook_loaded": True,
                "codebook_version": "fixture-v1",
                "source": "fixture.csv",
                "entries": entries,
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("AYUSH_CODEBOOK_PATH", str(cb_path))
    get_settings.cache_clear()
    try:
        with TestClient(app) as client:
            _login_doctor(client)

            st = client.get("/api/ayush-codes/status")
            assert st.status_code == 200
            assert st.json()["loaded"] is True
            assert st.json()["codebook_version"] == "fixture-v1"

            # Diacritic folding: amlapitta matches Āmlapitta
            srch = client.get("/api/ayush-codes", params={"q": "amlapitta"})
            assert srch.status_code == 200
            assert len(srch.json()) >= 1
            assert srch.json()[0]["namaste_code"] == "TEST-0001"

            sess = client.post("/api/sessions", json={"language": "en", "mode": "Ayurveda", "consent_version": "DPDP-2026-v1"}).json()
            sid = sess["id"]
            fin = client.post(f"/api/sessions/{sid}/finish").json()
            ver = fin["version"]

            # Unknown code -> 422
            bad = client.patch(
                f"/api/sessions/{sid}",
                json={"version": ver, "dual_codes": [{"namaste_code": "NO-SUCH-CODE"}]},
            )
            assert bad.status_code == 422

            # Duplicate -> 422
            dup = client.patch(
                f"/api/sessions/{sid}",
                json={"version": ver, "dual_codes": [{"namaste_code": "TEST-0001"}, {"namaste_code": "TEST-0001"}]},
            )
            assert dup.status_code == 422

            # > 10 codes -> 422
            too_many = [{"namaste_code": f"TEST-{i:04d}"} for i in range(1, 12)]
            over = client.patch(f"/api/sessions/{sid}", json={"version": ver, "dual_codes": too_many})
            assert over.status_code == 422

            # Valid patch with 2 codes (one with TM2, one without) + valid ABHA
            ok = client.patch(
                f"/api/sessions/{sid}",
                json={
                    "version": ver,
                    "dual_codes": [
                        {"namaste_code": "TEST-0001", "tm2_code": "SM12.0"},
                        {"namaste_code": "TEST-0002", "tm2_code": None},
                    ],
                    "abha_address": "patient.one@abdm",
                },
            )
            assert ok.status_code == 200
            ver = ok.json()["version"]

            # Sign
            signed = client.post(f"/api/sessions/{sid}/approve", json={"version": ver}).json()
            assert signed["codebook_version"] == "fixture-v1"
            assert signed["content_hash"]

            # Signed lock blocks further dual_codes patch
            locked = client.patch(
                f"/api/sessions/{sid}",
                json={"version": signed["version"], "dual_codes": []},
            )
            assert locked.status_code == 409
            assert locked.json()["code"] == "already_signed"

            # Dry-run export on public/untrusted host omits ABHA
            exp_pub = client.post(
                f"/api/fhir/export/{sid}",
                json={"confirm_public_sandbox": True, "include_abha": True, "dry_run": True},
            ).json()
            assert exp_pub["include_abha_applied"] is False
            bundle = exp_pub["bundle"]
            doc_bundle = exp_pub["document_bundle"]

            # Composition is FIRST with NRCeS OPConsultRecord profile and SNOMED 371530004
            first_res = bundle["entry"][0]["resource"]
            assert first_res["resourceType"] == "Composition"
            assert "https://nrces.in/ndhm/fhir/r4/StructureDefinition/OPConsultRecord" in first_res["meta"]["profile"]
            assert first_res["type"]["coding"][0]["code"] == "371530004"

            # DocumentBundle has type=document and no request elements
            assert doc_bundle["type"] == "document"
            assert all("request" not in e for e in doc_bundle["entry"])

            # Patient has no ABHA identifier on untrusted host
            pat = next(e["resource"] for e in bundle["entry"] if e["resource"]["resourceType"] == "Patient")
            assert not any(i.get("system") == "https://healthid.ndhm.gov.in" for i in pat["identifier"])

            # Dual Conditions: TEST-0001 has NAMASTE + ICD-11; TEST-0002 has NAMASTE only
            dual_conds = [
                e["resource"]
                for e in bundle["entry"]
                if e["resource"]["resourceType"] == "Condition" and e["resource"]["code"].get("coding")
            ]
            assert len(dual_conds) == 2
            c1 = next(c for c in dual_conds if c["code"]["coding"][0]["code"] == "TEST-0001")
            assert len(c1["code"]["coding"]) == 2
            assert c1["code"]["coding"][1]["system"] == "http://id.who.int/icd/release/11/mms"
            c2 = next(c for c in dual_conds if c["code"]["coding"][0]["code"] == "TEST-0002")
            assert len(c2["code"]["coding"]) == 1

            # Trusted host + include_abha=True includes ABHA
            monkeypatch.setenv("FHIR_BASE_URL", "https://trusted-fhir.example.org/fhir")
            monkeypatch.setenv("FHIR_TRUSTED_HOSTS", "trusted-fhir.example.org")
            get_settings.cache_clear()
            exp_trusted = client.post(
                f"/api/fhir/export/{sid}",
                json={"confirm_public_sandbox": False, "include_abha": True, "dry_run": True},
            ).json()
            assert exp_trusted["include_abha_applied"] is True
            pat_t = next(e["resource"] for e in exp_trusted["bundle"]["entry"] if e["resource"]["resourceType"] == "Patient")
            assert any(
                i.get("system") == "https://healthid.ndhm.gov.in" and i.get("value") == "patient.one@abdm"
                for i in pat_t["identifier"]
            )
    finally:
        monkeypatch.delenv("AYUSH_CODEBOOK_PATH", raising=False)
        monkeypatch.delenv("FHIR_BASE_URL", raising=False)
        monkeypatch.delenv("FHIR_TRUSTED_HOSTS", raising=False)
        get_settings.cache_clear()


def test_build_is_deterministic_no_timestamp(tmp_path):
    mod = _load_build_script()
    src_dir = tmp_path / "source"
    src_dir.mkdir()
    curated = src_dir / "curated_terms.txt"
    curated.write_text("Jwara\n", encoding="utf-8")
    csv_file = src_dir / "namaste_test.csv"
    csv_file.write_text(
        "NAMC_CODE,NAMC_term,NAMC _term_diacritical\n"
        "TEST-0001,JWARAH,jvaraḥ\n",
        encoding="utf-8",
    )
    out1 = tmp_path / "out1.json"
    out2 = tmp_path / "out2.json"
    mod.build_codebook(source_dir=src_dir, curated_path=curated, output_path=out1, report_path=None)
    mod.build_codebook(source_dir=src_dir, curated_path=curated, output_path=out2, report_path=None)
    b1 = out1.read_bytes()
    b2 = out2.read_bytes()
    assert b1 == b2
    parsed = json.loads(b1.decode("utf-8"))
    assert "timestamp" not in parsed and "generated_at" not in parsed


def test_minimal_codebook_and_null_english_fallback(tmp_path, monkeypatch):
    cb_path = tmp_path / "minimal_codebook.json"
    cb_path.write_text(
        json.dumps(
            {
                "codebook_loaded": True,
                "codebook_version": "min-v1",
                "entries": [
                    {
                        "namaste_code": "TEST-MIN-1",
                        "namaste_term_sa": "jvaraḥ",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("AYUSH_CODEBOOK_PATH", str(cb_path))
    get_settings.cache_clear()
    try:
        with TestClient(app) as client:
            _login_doctor(client)
            srch = client.get("/api/ayush-codes", params={"q": "Jwara"})
            assert srch.status_code == 200
            assert len(srch.json()) == 1
            assert srch.json()[0]["namaste_code"] == "TEST-MIN-1"
            assert srch.json()[0]["namaste_term_en"] is None

            sess = client.post("/api/sessions", json={"language": "en", "mode": "Ayurveda", "consent_version": "DPDP-2026-v1"}).json()
            sid = sess["id"]
            fin = client.post(f"/api/sessions/{sid}/finish").json()
            patched = client.patch(
                f"/api/sessions/{sid}",
                json={"version": fin["version"], "dual_codes": [{"namaste_code": "TEST-MIN-1"}]},
            ).json()
            signed = client.post(f"/api/sessions/{sid}/approve", json={"version": patched["version"]}).json()
            exp = client.post(
                f"/api/fhir/export/{sid}",
                json={"confirm_public_sandbox": True, "dry_run": True},
            ).json()
            dual_cond = next(
                e["resource"]
                for e in exp["bundle"]["entry"]
                if e["resource"]["resourceType"] == "Condition" and e["resource"]["code"].get("coding")
            )
            assert dual_cond["code"]["text"] == "jvaraḥ"
    finally:
        monkeypatch.delenv("AYUSH_CODEBOOK_PATH", raising=False)
        get_settings.cache_clear()


def test_definition_short_search_is_lowest_ranked(tmp_path, monkeypatch):
    cb_path = tmp_path / "rank_codebook.json"
    cb_path.write_text(
        json.dumps(
            {
                "codebook_loaded": True,
                "codebook_version": "rank-v1",
                "entries": [
                    {
                        "namaste_code": "TEST-DEF",
                        "namaste_term_sa": "nidrānāśaḥ",
                        "definition_short": "loss of sleep (insomnia)",
                    },
                    {
                        "namaste_code": "TEST-TERM",
                        "namaste_term_sa": "insomnia-like",
                        "definition_short": "other",
                    },
                ],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("AYUSH_CODEBOOK_PATH", str(cb_path))
    get_settings.cache_clear()
    try:
        with TestClient(app) as client:
            _login_doctor(client)
            res = client.get("/api/ayush-codes", params={"q": "insomnia"}).json()
            assert [r["namaste_code"] for r in res] == ["TEST-TERM", "TEST-DEF"]
    finally:
        monkeypatch.delenv("AYUSH_CODEBOOK_PATH", raising=False)
        get_settings.cache_clear()
