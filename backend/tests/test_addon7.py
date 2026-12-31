import asyncio
import base64
import time
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import httpx
import pytest
from fastapi.testclient import TestClient

from app.config import get_settings
from app.db import SessionStore
from app.fhir import (
    DOCTOR_PREF_EXTENSION_URL,
    PATIENT_AGE_EXTENSION_URL,
    build_fhir_bundle,
)
from app.intake_parsers import (
    normalize_age_digits,
    parse_demographics,
    parse_doctor_pref,
)
from app.main import app, get_sarvam_client
from app.tts_service import sniff_audio_content_type, tts_cache


@pytest.fixture(autouse=True)
def _reset_tts_cache():
    tts_cache.clear()
    yield
    tts_cache.clear()


def _make_mock_sarvam_transport(audio_bytes: bytes, call_counter: dict[str, int], delay_s: float = 0.0):
    b64 = base64.b64encode(audio_bytes).decode("ascii")

    async def handler(request: httpx.Request) -> httpx.Response:
        call_counter["count"] += 1
        if delay_s > 0:
            await asyncio.sleep(delay_s)
        return httpx.Response(200, json={"audios": [b64]})

    return httpx.MockTransport(handler)


def test_tts_cache_hit_and_latency(monkeypatch):
    monkeypatch.setenv("SARVAM_API_KEY", "test-sarvam-key")
    get_settings.cache_clear()
    counter = {"count": 0}
    mp3_bytes = b"ID3\x03\x00\x00\x00\x00\x00\x00fake-mp3-data"
    mock_client = httpx.AsyncClient(transport=_make_mock_sarvam_transport(mp3_bytes, counter))
    app.dependency_overrides[get_sarvam_client] = lambda: mock_client
    try:
        with TestClient(app) as client:
            r1 = client.post(
                "/api/voice/tts",
                json={"text": "Before we begin, what is your age and gender?", "language": "en", "prompt_id": "demographics"},
            )
            assert r1.status_code == 200
            assert r1.headers["x-tts-cache"] == "miss"
            assert r1.headers["content-type"].startswith("audio/mpeg")
            assert counter["count"] == 1

            t0 = time.perf_counter()
            r2 = client.post(
                "/api/voice/tts",
                json={"text": "Before we begin, what is your age and gender?", "language": "en", "prompt_id": "demographics"},
            )
            elapsed_ms = (time.perf_counter() - t0) * 1000
            assert r2.status_code == 200
            assert r2.headers["x-tts-cache"] == "hit"
            assert counter["count"] == 1
            assert elapsed_ms < 50.0
    finally:
        app.dependency_overrides.pop(get_sarvam_client, None)
        get_settings.cache_clear()


@pytest.mark.asyncio
async def test_tts_single_flight_collapses_concurrent(monkeypatch):
    monkeypatch.setenv("SARVAM_API_KEY", "test-sarvam-key")
    get_settings.cache_clear()
    counter = {"count": 0}
    wav_bytes = b"RIFF\x24\x00\x00\x00WAVEfmt "
    mock_client = httpx.AsyncClient(transport=_make_mock_sarvam_transport(wav_bytes, counter, delay_s=0.05))
    try:
        results = await asyncio.gather(
            *[
                tts_cache.synthesize(mock_client, "Consent text", "en", prompt_id="consent")
                for _ in range(5)
            ]
        )
        assert counter["count"] == 1
        assert all(entry is not None and entry.content_type == "audio/wav" for entry, _ in results)
    finally:
        await mock_client.aclose()
        get_settings.cache_clear()


def test_tts_non_allowlisted_prompt_never_cached(monkeypatch):
    monkeypatch.setenv("SARVAM_API_KEY", "test-sarvam-key")
    get_settings.cache_clear()
    counter = {"count": 0}
    mp3_bytes = b"\xff\xfb\x90\x00fake-mpeg"
    mock_client = httpx.AsyncClient(transport=_make_mock_sarvam_transport(mp3_bytes, counter))
    app.dependency_overrides[get_sarvam_client] = lambda: mock_client
    try:
        with TestClient(app) as client:
            for _ in range(2):
                r = client.post(
                    "/api/voice/tts",
                    json={"text": "Patient custom reply", "language": "en", "prompt_id": "llm_reply"},
                )
                assert r.status_code == 200
                assert r.headers["x-tts-cache"] == "miss"
            assert counter["count"] == 2
    finally:
        app.dependency_overrides.pop(get_sarvam_client, None)
        get_settings.cache_clear()


def test_tts_warm_limits_and_pinned_survives_lru_churn(monkeypatch):
    monkeypatch.setenv("SARVAM_API_KEY", "test-sarvam-key")
    get_settings.cache_clear()
    counter = {"count": 0}
    wav_bytes = b"RIFF\x24\x00\x00\x00WAVEfmt "
    mock_client = httpx.AsyncClient(transport=_make_mock_sarvam_transport(wav_bytes, counter))
    app.dependency_overrides[get_sarvam_client] = lambda: mock_client
    try:
        with TestClient(app) as client:
            # Over 8 items -> 400
            r_over = client.post(
                "/api/tts/warm",
                json=[{"prompt_id": "consent", "lang": "en", "text": f"t{i}"} for i in range(9)],
            )
            assert r_over.status_code == 400

            # Warm 1 pinned + 1 non-allowlisted (ignored)
            r_warm = client.post(
                "/api/tts/warm",
                json=[
                    {"prompt_id": "consent", "lang": "en", "text": "Pinned consent"},
                    {"prompt_id": "bad_id", "lang": "en", "text": "Should be ignored"},
                ],
            )
            assert r_warm.status_code == 200
            assert r_warm.json()["warmed"] == 1
            assert counter["count"] == 1

            # Churn LRU past 256 entries
            for i in range(270):
                k = tts_cache.make_key("en", f"churn {i}")
                tts_cache.put_lru(k, tts_cache.get(tts_cache.make_key("en", "Pinned consent")))  # type: ignore[arg-type]

            # Pinned entry must still be a cache hit without calling Sarvam again
            r_hit = client.post(
                "/api/voice/tts",
                json={"text": "Pinned consent", "language": "en", "prompt_id": "consent"},
            )
            assert r_hit.status_code == 200
            assert r_hit.headers["x-tts-cache"] == "hit"
            assert counter["count"] == 1
    finally:
        app.dependency_overrides.pop(get_sarvam_client, None)
        get_settings.cache_clear()


def test_content_type_sniffing_wav_when_mp3_requested():
    assert sniff_audio_content_type(b"RIFF\x00\x00\x00\x00WAVE") == "audio/wav"
    assert sniff_audio_content_type(b"ID3\x04\x00") == "audio/mpeg"
    assert sniff_audio_content_type(b"\xff\xfb\x90\x00") == "audio/mpeg"


def test_intake_stage_dispatch_zero_llm_calls_and_noop_mismatch():
    with TestClient(app) as client:
        with patch("app.main.generate_chat_turn", side_effect=AssertionError("LLM must not be called")):
            sess = client.post(
                "/api/sessions",
                json={"language": "en", "mode": "Integrated", "intake_stage": "demographics"},
            ).json()
            sid = sess["id"]

            # Mismatched input_type -> no-op
            r_mismatch = client.post(
                "/api/chat",
                json={
                    "session_id": sid,
                    "language": "en",
                    "mode": "Integrated",
                    "message": "Female Doctor",
                    "input_source": "doctor_preference",
                    "input_type": "doctor_preference",
                    "doctor_preference": "female",
                },
            )
            assert r_mismatch.status_code == 200
            assert r_mismatch.json()["input_type"] == "demographics"

            # Valid demographics -> advances to doctor_preference
            r_demo = client.post(
                "/api/chat",
                json={
                    "session_id": sid,
                    "language": "en",
                    "mode": "Integrated",
                    "message": "28, female",
                    "input_source": "demographics",
                    "input_type": "demographics",
                    "patient_age": "28",
                    "patient_gender": "female",
                },
            )
            assert r_demo.status_code == 200
            assert r_demo.json()["input_type"] == "doctor_preference"
            assert r_demo.json()["intake_stage"] == "doctor_preference"

            # Valid doctor_preference -> advances to done + CHIEF_COMPLAINT
            r_pref = client.post(
                "/api/chat",
                json={
                    "session_id": sid,
                    "language": "en",
                    "mode": "Integrated",
                    "message": "Female Doctor",
                    "input_source": "doctor_preference",
                    "input_type": "doctor_preference",
                    "doctor_preference": "female",
                },
            )
            assert r_pref.status_code == 200
            assert r_pref.json()["intake_stage"] == "done"
            assert r_pref.json()["stage"] == "CHIEF_COMPLAINT"


def test_null_intake_stage_behaves_as_legacy():
    with TestClient(app) as client:
        sess = client.post(
            "/api/sessions",
            json={"language": "en", "mode": "Integrated"},
        ).json()
        assert sess["intake_stage"] is None
        r = client.post(
            "/api/chat",
            json={
                "session_id": sess["id"],
                "language": "en",
                "mode": "Integrated",
                "message": "I have fever since yesterday",
                "input_source": "text",
            },
        )
        assert r.status_code == 200
        assert r.json()["input_type"] != "demographics"


@pytest.mark.parametrize(
    "lang,text,expected",
    [
        ("en", "28 male", {"age": "28", "gender": "male"}),
        ("en", "female", {"gender": "female"}),  # male/female trap: must NOT match male
        ("hi", "28 साल पुरुष", {"age": "28", "gender": "male"}),
        ("hi", "२८ महिला", {"age": "28", "gender": "female"}),  # Devanagari digits
        ("kn", "೨೮ ಮಹಿಳೆ", {"age": "28", "gender": "female"}),  # Kannada digits
        ("ta", "௨௮ பெண்", {"age": "28", "gender": "female"}),  # Tamil digits
        ("te", "౨౮ పురుషుడు", {"age": "28", "gender": "male"}),  # Telugu digits
        ("mr", "३५ स्त्री", {"age": "35", "gender": "female"}),
    ],
)
def test_parser_demographics_all_languages(lang, text, expected):
    assert parse_demographics(text, lang) == expected


def test_parser_partials_and_superscript_rejection():
    assert normalize_age_digits("28²") is None
    assert normalize_age_digits("²") is None
    assert parse_demographics("28²", "en") == {}

    step1 = parse_demographics("34", "en", {})
    assert step1 == {"age": "34"}
    step2 = parse_demographics("female", "en", step1)
    assert step2 == {"age": "34", "gender": "female"}

    assert parse_doctor_pref("female doctor", "en") == "female"
    assert parse_doctor_pref("कोई भी", "hi") == "any"
    assert parse_doctor_pref("ಪುರುಷ ವೈದ್ಯರು", "kn") == "male"


def test_retention_wipe_deletes_new_columns(tmp_path):
    db_file = str(tmp_path / "ret_test.db")
    s = SessionStore(db_path=db_file)
    sess = s.create_session(language="hi", mode="Integrated", intake_stage="demographics")
    s.update_intake_fields(
        sess.id,
        patient_age="28",
        patient_gender="female",
        doctor_preference="female",
        intake_stage="done",
    )
    # Backdate created_at to exceed retention
    old_ts = (datetime.now(timezone.utc) - timedelta(hours=30)).isoformat()
    with s._connect() as conn:
        conn.execute("UPDATE sessions SET created_at = ? WHERE id = ?", (old_ts, sess.id))
        conn.commit()
    purged = s.purge_expired(retention_hours=24)
    assert purged == 1
    assert s.get_session(sess.id) is None


def test_fhir_gender_and_age_extensions(tmp_path):
    db_file = str(tmp_path / "fhir_test.db")
    s = SessionStore(db_path=db_file)

    cases = [
        ("28", "female", "female", "female", {"valueAge": {"value": 28, "unit": "years", "system": "http://unitsofmeasure.org", "code": "a"}}),
        ("<18", "male", "male", "male", {"valueRange": {"high": {"value": 17, "unit": "years", "system": "http://unitsofmeasure.org", "code": "a"}}}),
        ("61+", "other", "other", "any", {"valueRange": {"low": {"value": 61, "unit": "years", "system": "http://unitsofmeasure.org", "code": "a"}}}),
        ("18-30", "prefer_not_to_say", "unknown", None, {"valueRange": {"low": {"value": 18, "unit": "years", "system": "http://unitsofmeasure.org", "code": "a"}, "high": {"value": 30, "unit": "years", "system": "http://unitsofmeasure.org", "code": "a"}}}),
    ]

    for age, gender, expected_fhir_gender, doc_pref, expected_age_shape in cases:
        sess = s.create_session(language="en", mode="Integrated", intake_stage="demographics")
        updated = s.update_intake_fields(
            sess.id,
            patient_age=age,
            patient_gender=gender,
            doctor_preference=doc_pref,
            intake_stage="done",
        )
        bundle, _ = build_fhir_bundle(updated)
        patient = next(e["resource"] for e in bundle["entry"] if e["resource"]["resourceType"] == "Patient")
        encounter = next(e["resource"] for e in bundle["entry"] if e["resource"]["resourceType"] == "Encounter")

        assert patient["gender"] == expected_fhir_gender
        assert "birthDate" not in patient
        assert patient["extension"][0]["url"] == PATIENT_AGE_EXTENSION_URL
        for k, v in expected_age_shape.items():
            assert patient["extension"][0][k] == v

        if doc_pref is not None:
            assert encounter["extension"] == [{"url": DOCTOR_PREF_EXTENSION_URL, "valueCode": doc_pref}]
        else:
            assert "extension" not in encounter
