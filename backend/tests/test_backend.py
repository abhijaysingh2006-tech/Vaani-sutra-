import io
import json
import os
import pytest
from fastapi.testclient import TestClient

os.environ["DEMO_MODE"] = "true"
os.environ["DOCTOR_ACCESS_CODE"] = "testcode123"

from app.clinical_logic import validate_and_merge_provenance
from app.fhir import build_fhir_bundle
from app.main import app, store
from app.safety import (
    SELF_HARM_SUPPORT_MESSAGES,
    check_red_flags,
    contains_prohibited_medical_advice,
    validate_stage_transition,
)
from app.schemas import (
    AyurvedaSummary,
    ChatResponse,
    OcrDocument,
    OcrKeyFinding,
    OcrMedication,
    OcrResponse,
    ProvenanceItem,
    StructuredSummary,
)
from app.triage import TRIAGE_RULES_VERSION, evaluate_triage


@pytest.fixture(autouse=True)
def temp_db(tmp_path):
    db_file = str(tmp_path / "test_sessions.db")
    store.db_path = db_file
    store._init_sqlite()
    yield


def _doctor_login(client: TestClient, name: str = "Dr. Sharma") -> None:
    res = client.post("/api/auth/login", json={"doctor_name": name, "access_code": "testcode123"})
    assert res.status_code == 200
    assert res.json()["doctor_name"] == name


# 1. Schema validity
def test_chat_response_and_ayurveda_schema_validity():
    resp = ChatResponse(
        reply_text="How long have you had this symptom?",
        quick_replies=["Since today", "2-3 days", "Over a week"],
        input_type="chips",
        stage="CLINICAL_PROBING",
        is_complete=False,
        red_flag=False,
        red_flag_reason=None,
        structured_summary=StructuredSummary(
            chief_complaint="Stomach discomfort",
            ayurveda=AyurvedaSummary(
                prakriti_cues="Vata-Pitta cues",
                agni="Mandagni",
                kostha="Madhyama",
                nidra="Alpa",
                ahara="Irregular",
                satva="Madhyama",
                vikriti_notes="Annavaha srotas",
            ),
        ),
    )
    dumped = resp.model_dump()
    assert set(dumped["structured_summary"]["ayurveda"].keys()) == {
        "prakriti_cues",
        "agni",
        "kostha",
        "nidra",
        "ahara",
        "satva",
        "vikriti_notes",
        "other_pariksha_cues",
    }
    assert set(dumped["structured_summary"]["ayurveda"]["other_pariksha_cues"].keys()) == {
        "sara",
        "samhanana",
        "pramana",
        "satmya",
        "ahara_shakti",
        "vyayama_shakti",
        "vaya",
    }


# 2. Red-flag rules: 5 positive and 5 negative phrases per language
POSITIVE_RED_FLAGS = {
    "en": [
        "I have chest pain and sweating right now",
        "My speech is slurred and I have one-sided weakness",
        "There is heavy bleeding that will not stop",
        "My father fainted and is unconscious",
        "I have sudden throat swelling and I want to kill myself",
    ],
    "hi": [
        "मुझे सीने में दर्द और पसीना आ रहा है",
        "बोलने में लड़खड़ाहट और एक तरफ कमजोरी हो रही है",
        "बहुत ज्यादा खून बह रहा है और खून की उल्टी हुई",
        "मरीज बेहोश हो गया है और होश नहीं है",
        "गले में सूजन है",
    ],
    "kn": [
        "ನನಗೆ ಎದೆ ನೋವು ಮತ್ತು ಉಸಿರಾಟದ ತೊಂದರೆ ಇದೆ",
        "ಮಾತು ತೊದಲುತ್ತಿದೆ ಮತ್ತು ಒಂದು ಬದಿ ದೌರ್ಬಲ್ಯ ಇದೆ",
        "ಅತಿಯಾದ ರಕ್ತಸ್ರಾವ ಮತ್ತು ರಕ್ತ ವಾಂತಿ ಆಗುತ್ತಿದೆ",
        "ಅವರು ಪ್ರಜ್ಞೆ ತಪ್ಪಿ ಬಿದ್ದಿದ್ದಾರೆ",
        "ಗಂಟಲು ಊತ ಬಂದಿದೆ",
    ],
    "ta": [
        "எனக்கு நெஞ்சு வலி மற்றும் மூச்சுத் திணறல் உள்ளது",
        "பேச்சு குழறுகிறது, ஒரு பக்கம் பலவீனம் உள்ளது",
        "அதிக இரத்தப்போக்கு ஏற்படுகிறது",
        "அவர் மயக்கம் அடைந்து சுயநினைவின்மை நிலையில் உள்ளார்",
        "தொண்டை வீக்கம் மற்றும் முகம் வீக்கம் உள்ளது",
    ],
    "te": [
        "నాకు ఛాతీ నొప్పి మరియు శ్వాస తీసుకోవడంలో ఇబ్బంది ఉంది",
        "మాట తడబడుతోంది మరియు ఒక వైపు బలహీనత ఉంది",
        "అధిక రక్తస్రావం అవుతోంది",
        "ఆయన స్పృహ తప్పి పడిపోయారు",
        "గొంతు వాపు మరియు ముఖం వాపు వచ్చింది",
    ],
    "mr": [
        "मला छातीत दुखत आहे आणि घाम येत आहे",
        "बोलताना अडखळत आहे आणि एका बाजूला अशक्तपणा आहे",
        "जास्त रक्तस्राव होत आहे",
        "ते बेशुद्ध पडले आहेत",
        "घशात सूज आली आहे",
    ],
}

NEGATIVE_RED_FLAGS = {
    "en": [
        "I have a mild headache since morning",
        "My knee aches after walking",
        "I have no chest pain and no sweating",
        "Mild acidity after spicy food",
        "Slight dry cough for two days",
    ],
    "hi": [
        "सुबह से हल्का सिरदर्द है",
        "चलने के बाद घुटने में दर्द होता है",
        "मुझे सीने में दर्द नहीं है",
        "खाना खाने के बाद हल्की गैस बनती है",
        "दो दिन से हल्की सूखी खांसी है",
    ],
    "kn": [
        "ಬೆಳಗ್ಗೆಯಿಂದ ಸ್ವಲ್ಪ ತಲೆನೋವು ಇದೆ",
        "ನಡೆದ ನಂತರ ಮೊಣಕಾಲು ನೋವು ಇದೆ",
        "ಎದೆ ನೋವು ಇಲ್ಲ",
        "ಊಟದ ನಂತರ ಸ್ವಲ್ಪ ಹೊಟ್ಟೆ ಉಬ್ಬರ ಇದೆ",
        "ಎರಡು ದಿನದಿಂದ ಸಣ್ಣ ಕೆಮ್ಮು ಇದೆ",
    ],
    "ta": [
        "காலையில் இருந்து லேசான தலைவலி உள்ளது",
        "நடந்த பிறகு முழங்கால் வலி உள்ளது",
        "நெஞ்சு வலி இல்லை",
        "சாப்பிட்ட பிறகு லேசான வயிற்று உப்புசம்",
        "இரண்டு நாட்களாக லேசான இருமல்",
    ],
    "te": [
        "ఉదయం నుండి తేలికపాటి తలనొప్పి ఉంది",
        "నడిచిన తర్వాత మోకాలి నొప్పి ఉంది",
        "ఛాతీ నొప్పి లేదు",
        "భోజనం తర్వాత కొంచెం కడుపు ఉబ్బరం ఉంది",
        "రెండు రోజులుగా పొడి దగ్గు ఉంది",
    ],
    "mr": [
        "सकाळपासून हलके डोकेदुखी आहे",
        "चालल्यानंतर गुडघ्यात दुखते",
        "छातीत दुखत नाही आहे",
        "जेवणानंतर थोडे पोट जड वाटते",
        "दोन दिवसांपासून हलका खोकला आहे",
    ],
}


@pytest.mark.parametrize("lang", ["en", "hi", "kn", "ta", "te", "mr"])
def test_red_flag_positive_and_negative_phrases(lang):
    for phrase in POSITIVE_RED_FLAGS[lang]:
        res = check_red_flags(phrase)
        assert res.triggered is True, f"Expected red flag for [{lang}]: {phrase}"

    for phrase in NEGATIVE_RED_FLAGS[lang]:
        res = check_red_flags(phrase)
        assert res.triggered is False, f"Unexpected red flag for [{lang}]: {phrase}"


# Per-rule triage fixtures (at least 3 positive + 3 negative per rule, incl. romanized Hindi & negated)
RULE_CASES = {
    "RF_SELF_HARM": {
        "pos": ["I want to kill myself", "aatmahatya karne ka man hai", "मुझे आत्महत्या करनी है"],
        "neg": ["I have a mild fever", "no suicidal thoughts", "आज बहुत थकान लग रही है"],
    },
    "RF_CHEST_DYSPNEA": {
        "pos": ["chest pain with sweating", "seene mein dard aur saans lene mein dikkat", "सीने में दर्द और पसीना"],
        "neg": ["no chest pain and no sweating", "chest pain nahi hai", "mild chest discomfort only? no sweating"],
    },
    "RF_STROKE_NEURO": {
        "pos": ["sudden slurred speech", "bolne mein ladkhadahat ho rahi hai", "एक तरफ कमजोरी और चेहरा टेढ़ा"],
        "neg": ["no slurred speech", "mild leg soreness after gym", "सामान्य सिरदर्द"],
    },
    "RF_HEAVY_BLEEDING": {
        "pos": ["heavy bleeding from wound", "khoon ki ulti ho rahi hai", "ಅತಿಯಾದ ರಕ್ತಸ್ರಾವ"],
        "neg": ["no heavy bleeding", "small paper cut", "खून नहीं आ रहा"],
    },
    "RF_UNCONSCIOUS_SEIZURE": {
        "pos": ["he fainted and is unconscious", "patient behosh ho gaya", "ಪ್ರಜ್ಞೆ ತಪ್ಪಿ ಬಿದ್ದಿದ್ದಾರೆ"],
        "neg": ["not unconscious, fully awake", "feeling a bit sleepy", "बेहोश नहीं हूँ"],
    },
    "RF_ANAPHYLAXIS_SWELLING": {
        "pos": ["sudden throat swelling", "gale mein sujan aa gayi", "चेहरे पर सूजन और गला सूज रहा है"],
        "neg": ["no throat swelling", "mild sore throat", "गले में सूजन नहीं है"],
    },
}


@pytest.mark.parametrize("rule_id", list(RULE_CASES.keys()))
def test_triage_rules_per_rule_and_version(rule_id):
    for phrase in RULE_CASES[rule_id]["pos"]:
        res = evaluate_triage(phrase, utterance_id="u_01")
        assert res.red_flag is True, f"Expected {rule_id} for: {phrase}"
        assert rule_id in [m.rule_id for m in res.matches]
        assert res.rule_version == TRIAGE_RULES_VERSION

    for phrase in RULE_CASES[rule_id]["neg"]:
        res = evaluate_triage(phrase, utterance_id="u_01")
        assert rule_id not in [m.rule_id for m in res.matches], f"Unexpected {rule_id} for: {phrase}"


def test_triage_evaluate_endpoint_auth_and_null_utterance():
    client = TestClient(app)

    # Unauthenticated {text, language} must return 401
    unauth = client.post("/api/triage/evaluate", json={"text": "seene mein dard aur saans", "language": "hi"})
    assert unauth.status_code == 401

    # Authenticated {text, language} succeeds with utterance_id=null
    _doctor_login(client)
    auth_res = client.post("/api/triage/evaluate", json={"text": "seene mein dard aur saans", "language": "hi"})
    assert auth_res.status_code == 200
    data = auth_res.json()
    assert data["red_flag"] is True
    assert data["utterance_id"] is None
    assert data["rule_version"] == TRIAGE_RULES_VERSION


def test_self_harm_uses_tele_manas_14416_never_988():
    res = check_red_flags("I feel hopeless and want to kill myself")
    assert res.triggered is True
    assert res.is_self_harm is True
    for lang, msg in SELF_HARM_SUPPORT_MESSAGES.items():
        assert "14416" in msg, f"Missing 14416 in {lang}"
        assert "988" not in msg, f"US 988 found in {lang}"


# 3. Stage transitions and turn cap
def test_stage_transitions_and_turn_cap():
    stage, done = validate_stage_transition("CLINICAL_PROBING", "CHIEF_COMPLAINT", 2)
    assert stage == "CLINICAL_PROBING"
    assert done is False

    stage, done = validate_stage_transition("CLINICAL_PROBING", "HISTORY_ALLERGIES", 4)
    assert stage == "HISTORY_ALLERGIES"
    assert done is False

    stage, done = validate_stage_transition("HISTORY_ALLERGIES", "CLINICAL_PROBING", 7)
    assert stage == "READY_FOR_SUMMARY"
    assert done is True


# 4. Diagnosis-filter cases
def test_diagnosis_output_filter():
    assert contains_prohibited_medical_advice("You have viral fever.") is True
    assert contains_prohibited_medical_advice("It is probably gastritis.") is True
    assert contains_prohibited_medical_advice("Please take 500 mg paracetamol.") is True
    assert contains_prohibited_medical_advice("Call 988 for help.") is True
    assert contains_prohibited_medical_advice("When did this discomfort begin?") is False
    assert contains_prohibited_medical_advice("Have you noticed any allergies or current medicines?") is False


# 5. Provenance validation: fabricated dropped, real Hindi kept
def test_provenance_validation_drops_fabricated_and_keeps_real_hindi():
    history = [
        {"id": "u_01", "role": "patient", "text": "मुझे कल रात से सिर में दर्द है", "language": "hi", "ts_utc": "2026-12-15T00:00:00Z"},
    ]
    items = [
        ProvenanceItem(field_path="chief_complaint", utterance_id="u_01", quote="कल रात से सिर में दर्द"),
        ProvenanceItem(field_path="socrates.severity", utterance_id="u_01", quote="fabricated quote not in text"),
        ProvenanceItem(field_path="unknown.field", utterance_id="u_01", quote="सिर में दर्द"),
    ]
    prov_store, verified = validate_and_merge_provenance({}, items, history)
    assert len(verified) == 1
    assert verified[0].field_path == "chief_complaint"
    assert "chief_complaint" in prov_store["by_field"]
    assert "socrates.severity" not in prov_store["by_field"]
    assert len(prov_store["unverified"]) == 2


# 6. Confirmation, correction guard, unresolved, OCR after /confirm, /finish flow
def test_confirmation_correction_unresolved_and_finish_flow():
    client = TestClient(app)
    s_resp = client.post("/api/sessions", json={"language": "en", "mode": "Allopathy"})
    assert s_resp.status_code == 201
    sid = s_resp.json()["id"]

    # Turns 1-3: confirmation_card must be null
    for msg in ["Headache since morning", "5/10 moderate", "No fever"]:
        r = client.post("/api/chat", json={"session_id": sid, "language": "en", "mode": "Allopathy", "message": msg, "input_source": "chip"})
        assert r.status_code == 200
        assert r.json()["confirmation_card"] is None

    # Turn 4: skip allergies -> allergies in unresolved_questions
    r4 = client.post("/api/chat", json={"session_id": sid, "language": "en", "mode": "Allopathy", "message": "Not sure about allergies", "input_source": "chip"})
    assert r4.status_code == 200
    data4 = r4.json()
    assert data4["stage"] == "READY_FOR_SUMMARY"
    assert data4["confirmation_card"] is not None
    assert any(u["field_path"] == "allergies" for u in data4["unresolved_questions"])

    # First correction turn succeeds
    corr1 = client.post("/api/chat", json={"session_id": sid, "language": "en", "mode": "Allopathy", "message": "Actually migraine headache", "input_source": "keyboard", "is_correction": True})
    assert corr1.status_code == 200
    assert corr1.json()["confirmation_card"] is not None

    # Second correction turn returns 400 and changes nothing
    corr2 = client.post("/api/chat", json={"session_id": sid, "language": "en", "mode": "Allopathy", "message": "Another edit", "input_source": "keyboard", "is_correction": True})
    assert corr2.status_code == 400

    # Confirm -> sets patient_confirmation = "corrected" and keeps status in_progress
    conf = client.post(f"/api/sessions/{sid}/confirm", json={"status": "confirmed"})
    assert conf.status_code == 200
    assert conf.json()["patient_confirmation"] == "corrected"
    assert conf.json()["status"] == "in_progress"

    # OCR upload succeeds after /confirm, status still in_progress
    ocr_res = client.post(
        "/api/ocr",
        data={"session_id": sid},
        files={"file": ("rx.jpg", io.BytesIO(b"\xff\xd8\xff\xe0demo"), "image/jpeg")},
    )
    assert ocr_res.status_code == 200
    assert len(ocr_res.json()["documents"]) == 1

    # /finish transitions status to awaiting_doctor
    fin = client.post(f"/api/sessions/{sid}/finish")
    assert fin.status_code == 200
    assert fin.json()["status"] == "awaiting_doctor"


# 7. OCR Verification Gate + NONE_REPORTED FHIR rule
def test_ocr_verification_gate_and_none_reported_fhir():
    client = TestClient(app)
    _doctor_login(client, "Dr. Mehta")

    s_resp = client.post("/api/sessions", json={"language": "en", "mode": "Allopathy"})
    sid = s_resp.json()["id"]

    # Attach OCR (2 meds + 2 findings = 4 items, all pending)
    client.post(
        "/api/ocr",
        data={"session_id": sid},
        files={"file": ("rx1.jpg", io.BytesIO(b"\xff\xd8\xff\xe0demo"), "image/jpeg")},
    )
    # Add another OCR doc to get 4 items total (demo OCR has 2 meds + 1 finding = 3; add a 2nd doc -> 6 items)
    # Better: directly verify 1, edit 1, reject 1, leave 1 pending on a 4-item OCR via store
    sess = store.get_session(sid)
    assert sess is not None
    four_item_ocr = OcrResponse(
        documents=[
            OcrDocument(
                date="2026-10-10",
                type="Prescription",
                doctor_or_lab="Clinic",
                legibility="medium",
                medications=[
                    OcrMedication(item_id="d1_m01", name="Med A", dosage="10mg", review_status="pending"),
                    OcrMedication(item_id="d1_m02", name="Med B", dosage="20mg", review_status="pending"),
                ],
                key_findings=[
                    OcrKeyFinding(item_id="d1_f01", name="Lab X", value="5.5", unit="%", review_status="pending"),
                    OcrKeyFinding(item_id="d1_f02", name="Lab Y", value="120", unit="mg/dL", review_status="pending"),
                ],
            )
        ]
    )
    patched = store.patch_session(
        sid,
        expected_version=sess.version,
        summary=StructuredSummary(
            chief_complaint="Fever",
            allergies=["NONE_REPORTED"],
            current_medications=["NONE_REPORTED"],
        ),
        ocr=four_item_ocr,
    )

    # Verify d1_m01, Edit d1_m02, Reject d1_f01, leave d1_f02 pending
    r1 = client.patch(f"/api/sessions/{sid}/ocr/items/d1_m01", json={"review_status": "verified", "expected_version": patched.version})
    assert r1.status_code == 200
    r2 = client.patch(
        f"/api/sessions/{sid}/ocr/items/d1_m02",
        json={"review_status": "edited", "edited_values": {"name": "Med B Edited", "dosage": "25mg"}, "expected_version": r1.json()["version"]},
    )
    assert r2.status_code == 200
    r3 = client.patch(f"/api/sessions/{sid}/ocr/items/d1_f01", json={"review_status": "rejected", "expected_version": r2.json()["version"]})
    assert r3.status_code == 200

    # With d1_f02 pending, build_fhir_bundle excludes 1 pending and 1 rejected, and /approve blocks (409)
    from app.fhir import build_fhir_bundle
    cur_sess = store.get_session(sid)
    assert cur_sess is not None
    _, preview_excl = build_fhir_bundle(cur_sess)
    assert preview_excl == {"pending": 1, "rejected": 1}

    blocked_r = client.post(f"/api/sessions/{sid}/approve", json={})
    assert blocked_r.status_code == 409
    assert blocked_r.json()["blockers"] == [{"type": "ocr_unverified", "id": "d1_f02"}]

    # Reject d1_f02 so all OCR items are resolved, then Approve & export
    r4 = client.patch(f"/api/sessions/{sid}/ocr/items/d1_f02", json={"review_status": "rejected", "expected_version": r3.json()["version"]})
    assert r4.status_code == 200

    app_r = client.post(f"/api/sessions/{sid}/approve", json={})
    assert app_r.status_code == 200
    assert app_r.json()["approved_by"] == "Dr. Mehta"

    exp_r = client.post(f"/api/fhir/export/{sid}", json={"confirm_public_sandbox": True})
    assert exp_r.status_code == 200
    exp_data = exp_r.json()
    assert exp_data["ocr_items_excluded"] == {"pending": 0, "rejected": 2}

    bundle_str = json.dumps(exp_data["bundle"])
    assert "NONE_REPORTED" not in bundle_str
    resource_types = [e["resource"]["resourceType"] for e in exp_data["bundle"]["entry"]]
    assert "AllergyIntolerance" not in resource_types
    # Exactly 2 OCR-derived resources (Med A + Med B Edited), 0 Lab Observations
    assert resource_types.count("MedicationStatement") == 2
    assert "Med B Edited" in bundle_str


# 8. Red flag in correction turn & acknowledge
def test_red_flag_in_correction_turn_and_acknowledge():
    client = TestClient(app)
    s_resp = client.post("/api/sessions", json={"language": "hi", "mode": "Integrated"})
    sid = s_resp.json()["id"]

    # Reach READY_FOR_SUMMARY
    for msg in ["बुखार", "3/10", "सामान्य", "कोई एलर्जी नहीं"]:
        client.post("/api/chat", json={"session_id": sid, "language": "hi", "mode": "Integrated", "message": msg, "input_source": "chip"})

    # Correction turn with red-flag phrase
    corr = client.post(
        "/api/chat",
        json={
            "session_id": sid,
            "language": "hi",
            "mode": "Integrated",
            "message": "मुझे सीने में दर्द और पसीना भी आ रहा है",
            "input_source": "voice",
            "is_correction": True,
        },
    )
    assert corr.status_code == 200
    assert corr.json()["red_flag"] is True

    _doctor_login(client, "Dr. Rao")
    ack = client.post(f"/api/sessions/{sid}/acknowledge")
    assert ack.status_code == 200
    assert ack.json()["acknowledged_by"] == "Dr. Rao"
    assert ack.json()["red_flag"] is True
    assert len(ack.json()["triage_audit_json"]) == 5
    assert ack.json()["triage_audit_json"][-1]["rule_version"] == TRIAGE_RULES_VERSION


# 9. Phase 6: Body map validation, site lock, unsure, downgrade, and triage 1.1.0
def test_body_map_validation_and_guards():
    client = TestClient(app)
    s_resp = client.post("/api/sessions", json={"language": "en", "mode": "Integrated"})
    sid = s_resp.json()["id"]

    # Turn 1 in DEMO_MODE returns input_type="body_map"
    t1 = client.post(
        "/api/chat",
        json={"session_id": sid, "language": "en", "mode": "Integrated", "message": "I have pain", "input_source": "voice"},
    )
    assert t1.status_code == 200
    assert t1.json()["input_type"] == "body_map"

    # 400 guards: empty, >3, duplicate, unknown, unsure mixed
    for bad_zones in [
        [],
        ["chest", "upper_abdomen", "upper_back", "lower_back"],
        ["chest", "chest"],
        ["not_a_real_zone"],
        ["unsure", "chest"],
    ]:
        bad = client.post(
            "/api/chat",
            json={
                "session_id": sid,
                "language": "en",
                "mode": "Integrated",
                "message": "bad",
                "input_source": "body_map",
                "body_zones": bad_zones,
            },
        )
        assert bad.status_code == 400, f"Expected 400 for {bad_zones}"

    # Valid body map submission: Chest + Left arm (patient's left)
    bm = client.post(
        "/api/chat",
        json={
            "session_id": sid,
            "language": "en",
            "mode": "Integrated",
            "message": "Chest, Left arm",
            "input_source": "body_map",
            "body_zones": ["chest", "arm_left_front"],
        },
    )
    assert bm.status_code == 200
    bm_data = bm.json()
    assert bm_data["structured_summary"]["socrates"]["site"] == "Chest; Left arm (patient's left)"
    assert any(
        p["field_path"] == "socrates.site" and p["quote"] == "Chest, Left arm"
        for p in bm_data["structured_summary"]["provenance"]
    )
    assert bm_data["input_type"] != "body_map"

    # Subsequent turn keeps socrates.site locked
    t3 = client.post(
        "/api/chat",
        json={"session_id": sid, "language": "en", "mode": "Integrated", "message": "Since morning", "input_source": "chip"},
    )
    assert t3.status_code == 200
    assert t3.json()["structured_summary"]["socrates"]["site"] == "Chest; Left arm (patient's left)"


def test_body_map_unsure_and_correction_never_body_map():
    client = TestClient(app)
    s_resp = client.post("/api/sessions", json={"language": "en", "mode": "Allopathy"})
    sid = s_resp.json()["id"]

    # Turn 1 -> body_map
    client.post("/api/chat", json={"session_id": sid, "language": "en", "mode": "Allopathy", "message": "Pain", "input_source": "text"})

    # Submit ["unsure"]
    u_res = client.post(
        "/api/chat",
        json={
            "session_id": sid,
            "language": "en",
            "mode": "Allopathy",
            "message": "Whole body / Not sure",
            "input_source": "body_map",
            "body_zones": ["unsure"],
        },
    )
    assert u_res.status_code == 200
    u_data = u_res.json()
    assert u_data["structured_summary"]["socrates"]["site"] == ""
    assert not any(p["field_path"] == "socrates.site" for p in u_data["structured_summary"]["provenance"])
    assert any(u["field_path"] == "socrates.site" for u in u_data["unresolved_questions"])

    # Reach READY_FOR_SUMMARY and run correction turn -> never body_map
    client.post("/api/chat", json={"session_id": sid, "language": "en", "mode": "Allopathy", "message": "Moderate", "input_source": "chip"})
    client.post("/api/chat", json={"session_id": sid, "language": "en", "mode": "Allopathy", "message": "No allergies", "input_source": "chip"})
    corr = client.post(
        "/api/chat",
        json={"session_id": sid, "language": "en", "mode": "Allopathy", "message": "Upper stomach", "input_source": "text", "is_correction": True},
    )
    assert corr.status_code == 200
    assert corr.json()["input_type"] != "body_map"


def test_triage_1_1_0_zone_chest_plus_breathless_both_orders():
    client = TestClient(app)

    # Order 1: zone:chest -> "breathless"
    s1 = client.post("/api/sessions", json={"language": "en", "mode": "Integrated"}).json()["id"]
    r1 = client.post(
        "/api/chat",
        json={"session_id": s1, "language": "en", "mode": "Integrated", "message": "Chest", "input_source": "body_map", "body_zones": ["chest"]},
    )
    assert r1.json()["red_flag"] is False
    r2 = client.post(
        "/api/chat",
        json={"session_id": s1, "language": "en", "mode": "Integrated", "message": "I feel breathless", "input_source": "voice"},
    )
    assert r2.status_code == 200
    assert r2.json()["red_flag"] is True

    # Order 2: "breathless" -> zone:chest
    s2 = client.post("/api/sessions", json={"language": "en", "mode": "Integrated"}).json()["id"]
    client.post("/api/chat", json={"session_id": s2, "language": "en", "mode": "Integrated", "message": "I feel breathless", "input_source": "voice"})
    r4 = client.post(
        "/api/chat",
        json={"session_id": s2, "language": "en", "mode": "Integrated", "message": "Chest", "input_source": "body_map", "body_zones": ["chest"]},
    )
    assert r4.status_code == 200
    assert r4.json()["red_flag"] is True

    _doctor_login(client)
    sess2 = client.get(f"/api/sessions/{s2}").json()
    assert sess2["triage_audit_json"][-1]["rule_version"] == "1.1.0"


# 10. Phase 8: /abandon endpoint
def test_abandon_session_behavior():
    client = TestClient(app)

    # 1) Non-red-flag in_progress -> deleted
    s1 = client.post("/api/sessions", json={"language": "en", "mode": "Integrated"}).json()["id"]
    ab1 = client.post(f"/api/sessions/{s1}/abandon")
    assert ab1.status_code == 200
    assert ab1.json()["action"] == "deleted"
    _doctor_login(client)
    assert client.get(f"/api/sessions/{s1}").status_code == 404

    # 2) Red-flag in_progress -> kept with status='abandoned'
    s2 = client.post("/api/sessions", json={"language": "hi", "mode": "Integrated"}).json()["id"]
    client.post(
        "/api/chat",
        json={"session_id": s2, "language": "hi", "mode": "Integrated", "message": "मुझे सीने में दर्द और पसीना है", "input_source": "voice"},
    )
    ab2 = client.post(f"/api/sessions/{s2}/abandon")
    assert ab2.status_code == 200
    assert ab2.json()["action"] == "abandoned"
    sess2 = client.get(f"/api/sessions/{s2}").json()
    assert sess2["status"] == "abandoned"
    assert sess2["red_flag"] is True

    # 3) Abandoning a non-in_progress session returns 409
    ab2_again = client.post(f"/api/sessions/{s2}/abandon")
    assert ab2_again.status_code == 409


# 11. Phase 9: Unique tokens under forced collision, /sample gating, red_flag_at stability, idle_lock_minutes
def test_unique_tokens_under_collision_and_sample_gating(monkeypatch):
    import random
    from concurrent.futures import ThreadPoolExecutor
    from app.config import get_settings

    # Force RNG collisions in _generate_token
    seq = iter([1111, 1111, 1111, 1111, 12345] + list(range(20000, 20200)))
    monkeypatch.setattr(random, "randint", lambda a, b: next(seq))

    def create_one(_idx: int):
        return store.create_session(language="en", mode="Integrated").token

    with ThreadPoolExecutor(max_workers=8) as ex:
        tokens = list(ex.map(create_one, range(50)))

    assert len(tokens) == 50
    assert len(set(tokens)) == 50
    assert all(t.startswith("P-") for t in tokens)

    # Sample gating: 404 when ENABLE_SAMPLE_DATA is unset/false
    client = TestClient(app)
    _doctor_login(client)
    monkeypatch.setenv("ENABLE_SAMPLE_DATA", "false")
    get_settings.cache_clear()
    assert client.post("/api/sessions/sample").status_code == 404

    # When ENABLE_SAMPLE_DATA=true, 3 clicks produce 3 distinct S- tokens
    monkeypatch.setenv("ENABLE_SAMPLE_DATA", "true")
    get_settings.cache_clear()
    s_tokens = []
    for _ in range(3):
        r = client.post("/api/sessions/sample")
        assert r.status_code == 200
        d = r.json()
        assert d["token"].startswith("S-")
        assert d["is_sample"] is True
        s_tokens.append(d["token"])
    assert len(set(s_tokens)) == 3

    # /api/auth/me includes idle_lock_minutes
    me = client.get("/api/auth/me").json()
    assert isinstance(me["idle_lock_minutes"], int)
    assert me["idle_lock_minutes"] >= 1


def test_red_flag_at_never_resets_on_later_turns():
    client = TestClient(app)
    _doctor_login(client)
    sid = client.post("/api/sessions", json={"language": "hi", "mode": "Integrated"}).json()["id"]

    client.post("/api/chat", json={"session_id": sid, "language": "hi", "mode": "Integrated", "message": "मुझे सीने में दर्द और पसीना है", "input_source": "voice"})
    first_rf_at = client.get(f"/api/sessions/{sid}").json()["red_flag_at"]
    assert first_rf_at is not None

    # Another red-flag message must not overwrite red_flag_at
    client.post("/api/chat", json={"session_id": sid, "language": "hi", "mode": "Integrated", "message": "सांस भी फूल रही है और सीने में दर्द", "input_source": "voice"})
    second_rf_at = client.get(f"/api/sessions/{sid}").json()["red_flag_at"]
    assert second_rf_at == first_rf_at
