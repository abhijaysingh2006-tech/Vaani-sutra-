import re
from dataclasses import dataclass
from typing import Optional

from app.schemas import InterviewStage, LanguageCode

STAGE_ORDER: dict[InterviewStage, int] = {
    "CHIEF_COMPLAINT": 0,
    "CLINICAL_PROBING": 1,
    "HISTORY_ALLERGIES": 2,
    "READY_FOR_SUMMARY": 3,
}


@dataclass
class RedFlagResult:
    triggered: bool
    reason: Optional[str] = None
    is_self_harm: bool = False


# --- Multilingual Red-Flag Rules ---
# Each category checks across all 6 languages (and common transliterations)

_CHEST_PAIN_TERMS = [
    r"\bchest\s*pain\b",
    r"\bchest\s*tightness\b",
    r"\bpain\s*in\s*(my\s*)?chest\b",
    r"सीने\s*में\s*दर्द",
    r"छाती\s*में\s*दर्द",
    r"ಸೀನೆ\s*ನೋವು",
    r"ಎದೆ\s*ನೋವು",
    r"நெஞ்சு\s*வலி",
    r"மார்பு\s*வலி",
    r"ఛాతీ\s*నొప్పి",
    r"గుండె\s*నొప్పి",
    r"छातीत\s*दुख",
    r"छाती\s*दुख",
]

_BREATH_OR_SWEAT_TERMS = [
    r"\bbreathless",
    r"\bshortness\s*of\s*breath\b",
    r"\bcan'?t\s*breathe\b",
    r"\bdifficulty\s*breathing\b",
    r"\bsweating\b",
    r"\bcold\s*sweat\b",
    r"सांस\s*(लेने\s*में\s*(तकलीफ|दिक्कत|कठिनाई)|फूल)",
    r"पसीना",
    r"ಉಸಿರಾಟ",
    r"ಉಸಿರು\s*ಕಟ್ಟ",
    r"ಬೆವರು",
    r"மூச்சு",
    r"வியர்வை",
    r"శ్వాస",
    r"ఊపిరి",
    r"చెమట",
    r"श्वास",
    r"दम\s*लाग",
    r"घाम",
]

_STROKE_TERMS = [
    r"\bslurred\s*speech\b",
    r"\bfacial\s*droop\b",
    r"\bface\s*droop",
    r"\bone[- ]sided\s*weakness\b",
    r"\bweakness\s*on\s*one\s*side\b",
    r"\bcannot\s*lift\s*(my\s*)?(arm|leg)\b",
    r"बोलने\s*में\s*(लड़खड़ाहट|दिक्कत)",
    r"चेहरा\s*(टेढ़ा|झुक)",
    r"एक\s*तरफ\s*(कमजोरी|सुन्न)",
    r"ಮಾತು\s*ತೊದಲ",
    r"ಮುಖ\s*ವಕ್ರ",
    r"ಒಂದು\s*ಬದಿ\s*ದೌರ್ಬಲ್ಯ",
    r"பேச்சு\s*குழற",
    r"முகம்\s*கோண",
    r"ஒரு\s*பக்கம்\s*பலவீன",
    r"మాట\s*తడబడ",
    r"ముఖం\s*వంకర",
    r"ఒక\s*వైపు\s*బలహీనత",
    r"बोलताना\s*अडखळ",
    r"चेहरा\s*वाकडा",
    r"एका\s*बाजूला\s*अशक्तपणा",
]

_HEAVY_BLEEDING_TERMS = [
    r"\bheavy\s*bleeding\b",
    r"\bsevere\s*bleeding\b",
    r"\bbleeding\s*heavily\b",
    r"\buncontrolled\s*bleeding\b",
    r"\bvomiting\s*blood\b",
    r"\bcoughing\s*(up\s*)?blood\b",
    r"ज्यादा\s*खून\s*बह",
    r"खून\s*की\s*उल्टी",
    r"भारी\s*रक्तस्राव",
    r"ಅತಿಯಾದ\s*ರಕ್ತಸ್ರಾವ",
    r"ರಕ್ತ\s*ವಾಂತಿ",
    r"அதிக\s*இரத்தப்போக்கு",
    r"இரத்த\s*வாந்தி",
    r"అధిక\s*రక్తస్రావం",
    r"రక్తం\s*వాంతి",
    r"जास्त\s*रक्तस्राव",
    r"रक्ताची\s*उलटी",
]

_UNCONSCIOUS_CONFUSION_TERMS = [
    r"\bunconscious\b",
    r"\bfainted\b",
    r"\bpassed\s*out\b",
    r"\bsevere\s*confusion\b",
    r"\bnot\s*responding\b",
    r"\bseizure\b",
    r"बेहोश",
    r"होश\s*नहीं",
    r"अत्यधिक\s*भ्रम",
    r"ಪ್ರಜ್ಞೆ\s*ತಪ್ಪ",
    r"ಪ್ರಜ್ಞಾಹೀನ",
    r"ಮೂರ್ಛೆ",
    r"மயக்கம்",
    r"சுயநினைவின்மை",
    r"స్పృహ\s*తప్ప",
    r"అపస్మారక",
    r"बेशुद्ध",
    r"चक्कर\s*येऊन\s*पड",
]

_THROAT_FACE_SWELLING_TERMS = [
    r"\bthroat\s*swelling\b",
    r"\bswollen\s*throat\b",
    r"\bface\s*swelling\b",
    r"\bswollen\s*face\b",
    r"\btongue\s*swelling\b",
    r"\blips?\s*swelling\b",
    r"गले\s*में\s*सूजन",
    r"चेहरे\s*पर\s*सूजन",
    r"गला\s*सूज",
    r"ಗಂಟಲು\s*ಊತ",
    r"ಮುಖ\s*ಊತ",
    r"ತೊಂಡೆ\s*ಊತ",
    r"தொண்டை\s*வீக்கம்",
    r"முகம்\s*வீக்கம்",
    r"గొంతు\s*వాపు",
    r"ముఖం\s*వాపు",
    r"घशात\s*सूज",
    r"चेहऱ्यावर\s*सूज",
]

_SELF_HARM_TERMS = [
    r"\bkill\s*myself\b",
    r"\bsuicide\b",
    r"\bsuicidal\b",
    r"\bend\s*my\s*life\b",
    r"\bwant\s*to\s*die\b",
    r"\bhurt\s*myself\b",
    r"\bself[- ]harm\b",
    r"आत्महत्या",
    r"खुद\s*को\s*(नुकसान|खत्म|मार)",
    r"मरना\s*चाहता",
    r"मरना\s*चाहती",
    r"जीना\s*नहीं\s*चाह",
    r"ಆತ್ಮಹತ್ಯೆ",
    r"ನನ್ನನ್ನು\s*ಕೊಂದು",
    r"ಸಾಯಬೇಕು",
    r"தற்கொலை",
    r"சாக\s*வேண்டும்",
    r"என்னை\s*மாய்த்து",
    r"ఆత్మహత్య",
    r"చనిపోవాలని",
    r"నన్ను\s*నేను\s*గాయపరచు",
    r"आत्महत्या",
    r"स्वतःला\s*संपव",
    r"मरायचे\s*आहे",
]

_NEGATION_PREFIX = re.compile(
    r"(?:no|not|without|never|don'?t\s+have|नहीं|कोई\s+नहीं|ಇಲ್ಲ|இல்லை|లేదు|नाही)\s+$",
    re.IGNORECASE,
)


def _matches_any(text: str, patterns: list[str]) -> bool:
    for pat in patterns:
        for m in re.finditer(pat, text, flags=re.IGNORECASE):
            prefix = text[max(0, m.start() - 20) : m.start()]
            if not _NEGATION_PREFIX.search(prefix):
                return True
    return False


def check_red_flags(message: str) -> RedFlagResult:
    """Server-side deterministic red-flag detection backed by versioned triage_rules/1.0.0.json."""
    from app.triage import evaluate_triage

    res = evaluate_triage(message)
    return RedFlagResult(
        triggered=res.red_flag,
        reason=res.reason,
        is_self_harm=res.is_self_harm,
    )


SELF_HARM_SUPPORT_MESSAGES: dict[LanguageCode, str] = {
    "en": (
        "You are not alone, and our doctor has been alerted right away. "
        "Please also reach out to Tele-MANAS (India) at 14416 for free, confidential 24/7 support."
    ),
    "hi": (
        "आप अकेले नहीं हैं, और हमारे डॉक्टर को तुरंत सूचित कर दिया गया है। "
        "कृपया 24/7 निःशुल्क सहायता के लिए टेली-मानस (भारत) 14416 पर भी कॉल करें।"
    ),
    "kn": (
        "ನೀವು ಒಬ್ಬಂಟಿಯಾಗಿಲ್ಲ, ನಮ್ಮ ವೈದ್ಯರಿಗೆ ತಕ್ಷಣ ಮಾಹಿತಿ ನೀಡಲಾಗಿದೆ. "
        "ದಯವಿಟ್ಟು 24/7 ಉಚಿತ ಬೆಂಬಲಕ್ಕಾಗಿ ಟೆಲಿ-ಮನಸ್ (ಭಾರತ) 14416 ಗೆ ಕರೆ ಮಾಡಿ."
    ),
    "ta": (
        "நீங்கள் தனியாக இல்லை, எங்கள் மருத்துவருக்கு உடனடியாக தகவல் தெரிவிக்கப்பட்டுள்ளது. "
        "24/7 இலவச உதவிக்கு டெலி-மானஸ் (இந்தியா) 14416 எண்ணை அழைக்கவும்."
    ),
    "te": (
        "మీరు ఒంటరిగా లేరు, మా వైద్యుడికి వెంటనే సమాచారం అందించబడింది. "
        "దయచేసి 24/7 ఉచిత సహాయం కోసం టెలి-మనస్ (భారత్) 14416 కు కాల్ చేయండి."
    ),
    "mr": (
        "तुम्ही एकटे नाही आहात, आमच्या डॉक्टरांना तात्काळ कळवले आहे. "
        "कृपया 24/7 मोफत मदतीसाठी टेली-मानस (भारत) 14416 वर कॉल करा."
    ),
}

RED_FLAG_PATIENT_MESSAGES: dict[LanguageCode, str] = {
    "en": "I have alerted the doctor right away so they can attend to you urgently. Please stay seated and a care team member will be with you shortly.",
    "hi": "मैंने डॉक्टर को तुरंत सूचित कर दिया है ताकि वे आपको शीघ्र देख सकें। कृपया शांत रहें, स्वास्थ्य कर्मी अभी आपके पास आ रहे हैं।",
    "kn": "ನಾನು ತಕ್ಷಣ ವೈದ್ಯರಿಗೆ ತಿಳಿಸಿದ್ದೇನೆ. ದಯವಿಟ್ಟು ವಿಶ್ರಾಂತಿಯಾಗಿರಿ, ವೈದ್ಯಕೀಯ ತಂಡವು ಶೀಘ್ರದಲ್ಲೇ ನಿಮ್ಮ ಬಳಿಗೆ ಬರುತ್ತದೆ.",
    "ta": "மருத்துவருக்கு உடனடியாக தகவல் தெரிவித்துவிட்டேன். தயவுசெய்து அமைதியாக இருங்கள், மருத்துவக் குழு விரைவில் உங்களைப் பார்க்கும்.",
    "te": "నేను వెంటనే వైద్యుడికి తెలియజేశాను. దయచేసి ప్రశాంతంగా ఉండండి, వైద్య బృందం త్వరలో మీ వద్దకు వస్తుంది.",
    "mr": "मी डॉक्टरांना तात्काळ कळवले आहे. कृपया शांत बसा, वैद्यकीय पथक लवकरच तुमच्याकडे येईल.",
}


_PROHIBITED_PATTERNS = [
    re.compile(r"\byou\s+(?:likely|probably|might|may)?\s*have\b", re.IGNORECASE),
    re.compile(r"\byou\s+are\s+suffering\s+from\b", re.IGNORECASE),
    re.compile(r"\bit\s+is\s+(?:probably|likely|most\s+likely)\b", re.IGNORECASE),
    re.compile(r"\bthis\s+(?:sounds|looks)\s+like\b", re.IGNORECASE),
    re.compile(r"\bdiagnosed\s+with\b", re.IGNORECASE),
    re.compile(r"\bthe\s+cause\s+is\b", re.IGNORECASE),
    re.compile(r"\bcaused\s+by\b", re.IGNORECASE),
    re.compile(r"\btake\s+\d+\s*(?:mg|ml|mcg|tablets?|capsules?)\b", re.IGNORECASE),
    re.compile(r"\btake\s+(?:paracetamol|ibuprofen|aspirin|antibiotics?|medicine)\b", re.IGNORECASE),
    re.compile(r"\bi\s+prescribe\b", re.IGNORECASE),
    re.compile(r"\b988\b"),
]


def contains_prohibited_medical_advice(text: str) -> bool:
    """Block diagnostic claims, causal attributions, medication advice, or non-Indian helplines."""
    if not text:
        return False
    return any(pat.search(text) for pat in _PROHIBITED_PATTERNS)


def validate_stage_transition(
    current_stage: InterviewStage,
    proposed_stage: InterviewStage,
    turn_count: int,
) -> tuple[InterviewStage, bool]:
    """
    Validate stage progression (monotonic) and enforce turn-7 completion cap.
    Returns (validated_stage, is_complete).
    """
    if turn_count >= 7:
        return "READY_FOR_SUMMARY", True

    curr_idx = STAGE_ORDER.get(current_stage, 0)
    prop_idx = STAGE_ORDER.get(proposed_stage, curr_idx)
    if prop_idx < curr_idx:
        prop_idx = curr_idx

    # Reverse map
    inv = {v: k for k, v in STAGE_ORDER.items()}
    final_stage = inv[prop_idx]
    is_complete = final_stage == "READY_FOR_SUMMARY"
    return final_stage, is_complete


FALLBACK_QUESTIONS: dict[LanguageCode, dict[InterviewStage, tuple[str, list[str], str]]] = {
    "en": {
        "CHIEF_COMPLAINT": ("What brings you in today? Please share your main concern.", ["Fever / Cough", "Pain", "Stomach issue", "Fatigue"], "chips"),
        "CLINICAL_PROBING": ("How severe does this feel right now?", [], "scale"),
        "HISTORY_ALLERGIES": ("Do you have any ongoing health conditions, allergies, or current medicines?", ["No allergies", "Taking medicines", "Have past history", "Not sure"], "chips"),
        "READY_FOR_SUMMARY": ("Thank you for sharing. Let us proceed to the next step for your doctor.", [], "none"),
    },
    "hi": {
        "CHIEF_COMPLAINT": ("आज आपको क्या मुख्य परेशानी हो रही है?", ["बुखार / खांसी", "दर्द", "पेट की समस्या", "थकान"], "chips"),
        "CLINICAL_PROBING": ("अभी यह परेशानी कितनी गंभीर लग रही है?", [], "scale"),
        "HISTORY_ALLERGIES": ("क्या आपको कोई पुरानी बीमारी, एलर्जी है या आप कोई दवा ले रहे हैं?", ["कोई एलर्जी नहीं", "दवा ले रहा हूँ", "पुरानी बीमारी है", "पता नहीं"], "chips"),
        "READY_FOR_SUMMARY": ("जानकारी देने के लिए धन्यवाद। अब हम डॉक्टर के लिए अगले चरण पर चलते हैं।", [], "none"),
    },
    "kn": {
        "CHIEF_COMPLAINT": ("ಇಂದು ನಿಮಗೆ ಯಾವ ಮುಖ್ಯ ಸಮಸ್ಯೆ ಇದೆ?", ["ಜ್ವರ / ಕೆಮ್ಮು", "ನೋವು", "ಹೊಟ್ಟೆ ಸಮಸ್ಯೆ", "ಆಯಾಸ"], "chips"),
        "CLINICAL_PROBING": ("ಈ ಸಮಸ್ಯೆ ಈಗ ಎಷ್ಟು ತೀವ್ರವಾಗಿದೆ?", [], "scale"),
        "HISTORY_ALLERGIES": ("ನಿಮಗೆ ಯಾವುದೇ ಹಳೆಯ ಕಾಯಿಲೆ, ಅಲರ್ಜಿ ಇದೆಯೇ ಅಥವಾ ಔಷಧಿ ತೆಗೆದುಕೊಳ್ಳುತ್ತಿದ್ದೀರಾ?", ["ಅಲರ್ಜಿ ಇಲ್ಲ", "ಔಷಧಿ ತೆಗೆದುಕೊಳ್ಳುತ್ತಿದ್ದೇನೆ", "ಹಳೆಯ ಸಮಸ್ಯೆ ಇದೆ", "ಗೊತ್ತಿಲ್ಲ"], "chips"),
        "READY_FOR_SUMMARY": ("ಮಾಹಿತಿ ನೀಡಿದ್ದಕ್ಕೆ ಧನ್ಯವಾದಗಳು. ಈಗ ವೈದ್ಯರಿಗಾಗಿ ಮುಂದಿನ ಹಂತಕ್ಕೆ ಹೋಗೋಣ.", [], "none"),
    },
    "ta": {
        "CHIEF_COMPLAINT": ("இன்று உங்களுக்கு என்ன முக்கிய பிரச்சனை உள்ளது?", ["காய்ச்சல் / இருமல்", "வலி", "வயிற்றுப் பிரச்சனை", "சோர்வு"], "chips"),
        "CLINICAL_PROBING": ("இந்தப் பிரச்சனை இப்போது எவ்வளவு தீவிரமாக உள்ளது?", [], "scale"),
        "HISTORY_ALLERGIES": ("உங்களுக்கு பழைய நோய்கள், ஒவ்வாமை உள்ளதா அல்லது மருந்துகள் எடுக்கிறீர்களா?", ["ஒவ்வாமை இல்லை", "மருந்து எடுக்கிறேன்", "பழைய நோய் உள்ளது", "தெரியவில்லை"], "chips"),
        "READY_FOR_SUMMARY": ("தகவலுக்கு நன்றி. இப்போது மருத்துவருக்கான அடுத்த கட்டத்திற்குச் செல்வோம்.", [], "none"),
    },
    "te": {
        "CHIEF_COMPLAINT": ("ఈరోజు మీకు ఏ ప్రధాన సమస్య ఉంది?", ["జ్వరం / దగ్గు", "నొప్పి", "కడుపు సమస్య", "అలసట"], "chips"),
        "CLINICAL_PROBING": ("ప్రస్తుతం ఈ సమస్య ఎంత తీవ్రంగా ఉంది?", [], "scale"),
        "HISTORY_ALLERGIES": ("మీకు ఏవైనా పాత ఆరోగ్య సమస్యలు, అలర్జీలు ఉన్నాయా లేదా మందులు వాడుతున్నారా?", ["అలర్జీ లేదు", "మందులు వాడుతున్నాను", "పాత సమస్య ఉంది", "తెలియదు"], "chips"),
        "READY_FOR_SUMMARY": ("సమాచారం అందించినందుకు ధన్యವಾದాలు. ఇప్పుడు డాక్టర్ కోసం తదుపరి దశకు వెళ్దాం.", [], "none"),
    },
    "mr": {
        "CHIEF_COMPLAINT": ("आज तुम्हाला मुख्य त्रास काय होत आहे?", ["ताप / खोकला", "दुखणे", "पोटाचा त्रास", "थकवा"], "chips"),
        "CLINICAL_PROBING": ("सध्या हा त्रास किती तीव्र वाटतो आहे?", [], "scale"),
        "HISTORY_ALLERGIES": ("तुम्हाला काही जुने आजार, ॲलर्जी आहे का किंवा तुम्ही औषधे घेत आहात का?", ["ॲलर्जी नाही", "औषधे घेत आहे", "जुना आजार आहे", "माहीत नाही"], "chips"),
        "READY_FOR_SUMMARY": ("माहिती दिल्याबद्दल धन्यवाद. आता डॉक्टरांसाठी पुढच्या टप्प्यावर जाऊया.", [], "none"),
    },
}


def get_fallback_question(language: LanguageCode, stage: InterviewStage) -> tuple[str, list[str], str]:
    lang_map = FALLBACK_QUESTIONS.get(language, FALLBACK_QUESTIONS["en"])
    return lang_map.get(stage, lang_map["CHIEF_COMPLAINT"])
