import unicodedata
from typing import Any, Optional

from app.schemas import DoctorPreference, LanguageCode, PatientGender

VALID_AGE_RANGES: frozenset[str] = frozenset({"<18", "18-30", "31-45", "46-60", "61+"})
VALID_GENDERS: frozenset[str] = frozenset({"female", "male", "other", "prefer_not_to_say"})
VALID_DOCTOR_PREFS: frozenset[str] = frozenset({"female", "male", "any"})


def normalize_intake_text(text: str) -> str:
    """
    NFC-normalize, lowercase, convert decimal digits (including Indic scripts)
    character-by-character via unicodedata.decimal (rejecting superscripts like ²),
    and replace punctuation/symbols with spaces for whole-token matching.
    """
    nfc = unicodedata.normalize("NFC", text).lower()
    out_chars: list[str] = []
    for ch in nfc:
        if ch.isdecimal():
            out_chars.append(str(unicodedata.decimal(ch)))
        elif ch.isalnum() or ch.isspace() or unicodedata.category(ch).startswith("M"):
            # Keep letters, combining marks (essential for Indic vowel signs/virama), digits, spaces
            out_chars.append(ch)
        else:
            out_chars.append(" ")
    return " ".join("".join(out_chars).split())


def normalize_age_digits(raw: str) -> Optional[str]:
    """
    Validate an exact age string (0..120) allowing native Indic digits,
    or one of the canonical range strings. Returns canonical string or None.
    """
    trimmed = raw.strip()
    if trimmed in VALID_AGE_RANGES:
        return trimmed
    if not trimmed:
        return None
    digits: list[str] = []
    for ch in unicodedata.normalize("NFC", trimmed):
        if ch.isdecimal():
            digits.append(str(unicodedata.decimal(ch)))
        else:
            return None
    val = int("".join(digits))
    if 0 <= val <= 120:
        return str(val)
    return None



def _contains_token_seq(tokens: list[str], seq: tuple[str, ...]) -> bool:
    n = len(seq)
    if n == 0 or len(tokens) < n:
        return False
    seq_list = list(seq)
    for i in range(len(tokens) - n + 1):
        if tokens[i : i + n] == seq_list:
            return True
    return False


# English base sequences included in every language's lexicon
_EN_GENDER_LEXICON: list[tuple[tuple[str, ...], PatientGender]] = [
    (("prefer", "not", "to", "say"), "prefer_not_to_say"),
    (("do", "not", "want", "to", "say"), "prefer_not_to_say"),
    (("rather", "not", "say"), "prefer_not_to_say"),
    (("skip",), "prefer_not_to_say"),
    (("female",), "female"),
    (("woman",), "female"),
    (("lady",), "female"),
    (("girl",), "female"),
    (("male",), "male"),
    (("man",), "male"),
    (("boy",), "male"),
    (("gentleman",), "male"),
    (("other",), "other"),
    (("nonbinary",), "other"),
    (("transgender",), "other"),
]

_LANG_GENDER_LEXICON: dict[LanguageCode, list[tuple[tuple[str, ...], PatientGender]]] = {
    "en": [],
    "hi": [
        (("नहीं", "बताना"), "prefer_not_to_say"),
        (("बताना", "नहीं"), "prefer_not_to_say"),
        (("महिला",), "female"),
        (("स्त्री",), "female"),
        (("औरत",), "female"),
        (("लड़की",), "female"),
        (("पुरुष",), "male"),
        (("आदमी",), "male"),
        (("लड़का",), "male"),
        (("मर्द",), "male"),
        (("अन्य",), "other"),
        (("दूसरा",), "other"),
    ],
    "kn": [
        (("ಹೇಳಲು", "ಇಷ್ಟವಿಲ್ಲ"), "prefer_not_to_say"),
        (("ಮಹಿಳೆ",), "female"),
        (("ಹೆಂಗಸು",), "female"),
        (("ಸ್ತ್ರೀ",), "female"),
        (("ಪುರುಷ",), "male"),
        (("ಗಂಡಸು",), "male"),
        (("ಗಂಡು",), "male"),
        (("ಇತರೆ",), "other"),
        (("ಇತರ",), "other"),
    ],
    "ta": [
        (("சொல்ல", "விரும்பவில்லை"), "prefer_not_to_say"),
        (("பெண்",), "female"),
        (("ஆண்",), "male"),
        (("மற்றவை",), "other"),
        (("மற்றவர்",), "other"),
    ],
    "te": [
        (("చెప్పడానికి", "ఇష్టం", "లేదు"), "prefer_not_to_say"),
        (("మహిళ",), "female"),
        (("స్త్రీ",), "female"),
        (("ఆడ",), "female"),
        (("పురుషుడు",), "male"),
        (("మగ",), "male"),
        (("ఇతర",), "other"),
    ],
    "mr": [
        (("सांगायचे", "नाही"), "prefer_not_to_say"),
        (("महिला",), "female"),
        (("स्त्री",), "female"),
        (("मुलगी",), "female"),
        (("पुरुष",), "male"),
        (("माणूस",), "male"),
        (("मुलगा",), "male"),
        (("इतर",), "other"),
    ],
}

_EN_DOC_PREF_LEXICON: list[tuple[tuple[str, ...], DoctorPreference]] = [
    (("no", "preference"), "any"),
    (("any", "doctor"), "any"),
    (("does", "not", "matter"), "any"),
    (("either",), "any"),
    (("anyone",), "any"),
    (("any",), "any"),
    (("female", "doctor"), "female"),
    (("woman", "doctor"), "female"),
    (("lady", "doctor"), "female"),
    (("female",), "female"),
    (("woman",), "female"),
    (("male", "doctor"), "male"),
    (("man", "doctor"), "male"),
    (("male",), "male"),
    (("man",), "male"),
]

_LANG_DOC_PREF_LEXICON: dict[LanguageCode, list[tuple[tuple[str, ...], DoctorPreference]]] = {
    "en": [],
    "hi": [
        (("कोई", "प्राथमिकता", "नहीं"), "any"),
        (("कोई", "भी"), "any"),
        (("महिला", "डॉक्टर"), "female"),
        (("स्त्री", "डॉक्टर"), "female"),
        (("महिला",), "female"),
        (("पुरुष", "डॉक्टर"), "male"),
        (("पुरुष",), "male"),
    ],
    "kn": [
        (("ಯಾವುದೇ", "ಆದ್ಯತೆ", "ಇಲ್ಲ"), "any"),
        (("ಯಾರಾದರೂ",), "any"),
        (("ಯಾವುದಾದರೂ",), "any"),
        (("ಮಹಿಳಾ", "ವೈದ್ಯರು"), "female"),
        (("ಮಹಿಳಾ", "ಡಾಕ್ಟರ್"), "female"),
        (("ಮಹಿಳೆ",), "female"),
        (("ಪುರುಷ", "ವೈದ್ಯರು"), "male"),
        (("ಪುರುಷ", "ಡಾಕ್ಟರ್"), "male"),
        (("ಪುರುಷ",), "male"),
    ],
    "ta": [
        (("எந்த", "விருப்பமும்", "இல்லை"), "any"),
        (("யாராக", "இருந்தாலும்"), "any"),
        (("பெண்", "மருத்துவர்"), "female"),
        (("பெண்", "டாக்டர்"), "female"),
        (("பெண்",), "female"),
        (("ஆண்", "மருத்துவர்"), "male"),
        (("ஆண்", "டாக்டர்"), "male"),
        (("ஆண்",), "male"),
    ],
    "te": [
        (("ఏ", "ప్రాధాన్యత", "లేదు"), "any"),
        (("ఎవరైనా",), "any"),
        (("మహిళా", "వైద్యులు"), "female"),
        (("మహిళా", "డాక్టర్"), "female"),
        (("మహిళ",), "female"),
        (("పురుష", "వైద్యులు"), "male"),
        (("పురుష", "డాక్టర్"), "male"),
        (("పురుషుడు",), "male"),
    ],
    "mr": [
        (("कोणतीही", "पसंती", "नाही"), "any"),
        (("कोणीही",), "any"),
        (("महिला", "डॉक्टर"), "female"),
        (("महिला",), "female"),
        (("पुरुष", "डॉक्टर"), "male"),
        (("पुरुष",), "male"),
    ],
}


def parse_demographics(
    text: str,
    lang: LanguageCode,
    current: Optional[dict[str, Any]] = None,
) -> dict[str, str]:
    """
    Parse age (first integer in 0..120) and gender from normalized whole tokens.
    Merges over `current` so partial voice answers accumulate cleanly.
    """
    merged: dict[str, str] = {}
    if current:
        if current.get("age"):
            merged["age"] = str(current["age"])
        if current.get("gender"):
            merged["gender"] = str(current["gender"])

    norm = normalize_intake_text(text)
    if not norm:
        return merged

    tokens = norm.split()

    # Extract first integer token in 0..120
    for tok in tokens:
        if tok.isascii() and tok.isdigit():
            val = int(tok)
            if 0 <= val <= 120:
                merged["age"] = str(val)
                break

    # Match gender from language-specific + English lexicons (longest sequences first)
    lexicon = sorted(
        _LANG_GENDER_LEXICON.get(lang, []) + _EN_GENDER_LEXICON,
        key=lambda item: len(item[0]),
        reverse=True,
    )
    for seq, gender_val in lexicon:
        if _contains_token_seq(tokens, seq):
            merged["gender"] = gender_val
            break

    return merged


def parse_doctor_pref(text: str, lang: LanguageCode) -> Optional[DoctorPreference]:
    """Parse doctor preference from normalized whole tokens; returns female|male|any|None."""
    norm = normalize_intake_text(text)
    if not norm:
        return None
    tokens = norm.split()

    lexicon = sorted(
        _LANG_DOC_PREF_LEXICON.get(lang, []) + _EN_DOC_PREF_LEXICON,
        key=lambda item: len(item[0]),
        reverse=True,
    )
    for seq, pref_val in lexicon:
        if _contains_token_seq(tokens, seq):
            return pref_val
    return None


INTAKE_PROMPTS: dict[LanguageCode, dict[str, str]] = {
    "en": {
        "demographics": "Before we begin, what is your age and gender?",
        "doctor_preference": "Do you prefer to see a male or female doctor?",
        "voice_reprompt": "Please tap an option.",
    },
    "hi": {
        "demographics": "शुरू करने से पहले, आपकी उम्र और लिंग क्या है?",
        "doctor_preference": "क्या आप महिला या पुरुष डॉक्टर को दिखाना पसंद करेंगे?",
        "voice_reprompt": "कृपया एक विकल्प चुनें।",
    },
    "kn": {
        "demographics": "ಪ್ರಾರಂಭಿಸುವ ಮೊದಲು, ನಿಮ್ಮ ವಯಸ್ಸು ಮತ್ತು ಲಿಂಗ ಏನು?",
        "doctor_preference": "ನೀವು ಮಹಿಳಾ ಅಥವಾ ಪುರುಷ ವೈದ್ಯರನ್ನು ಭೇಟಿಯಾಗಲು ಬಯಸುತ್ತೀರಾ?",
        "voice_reprompt": "ದಯವಿಟ್ಟು ಒಂದು ಆಯ್ಕೆಯನ್ನು ಒತ್ತಿರಿ.",
    },
    "ta": {
        "demographics": "தொடங்கும் முன், உங்கள் வயது மற்றும் பாலினம் என்ன?",
        "doctor_preference": "நீங்கள் பெண் அல்லது ஆண் மருத்துவரைப் பார்க்க விரும்புகிறீர்களா?",
        "voice_reprompt": "தயவுசெய்து ஒரு விருப்பத்தைத் தட்டவும்.",
    },
    "te": {
        "demographics": "ప్రారంభించే ముందు, మీ వయస్సు మరియు లింగం ఏమిటి?",
        "doctor_preference": "మీరు మహిళా లేదా పురుష డాక్టర్‌ను కలవాలనుకుంటున్నారా?",
        "voice_reprompt": "దయచేసి ఒక ఎంపికను నొక్కండి.",
    },
    "mr": {
        "demographics": "सुरू करण्यापूर्वी, तुमचे वय आणि लिंग काय आहे?",
        "doctor_preference": "तुम्हाला महिला की पुरुष डॉक्टरांना भेटायला आवडेल?",
        "voice_reprompt": "कृपया एक पर्याय निवडा.",
    },
}

