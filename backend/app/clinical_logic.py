import re
import unicodedata
from datetime import datetime
from typing import Any, Optional

from app.schemas import (
    ClinicalMode,
    OcrResponse,
    ProvenanceItem,
    StructuredSummary,
    UnresolvedQuestion,
)

_KNOWN_STATIC_PATHS = {
    "chief_complaint",
    "socrates.site",
    "socrates.onset",
    "socrates.character",
    "socrates.radiation",
    "socrates.associated",
    "socrates.timing",
    "socrates.factors",
    "socrates.severity",
    "ayurveda.prakriti_cues",
    "ayurveda.agni",
    "ayurveda.kostha",
    "ayurveda.nidra",
    "ayurveda.ahara",
    "ayurveda.satva",
    "ayurveda.vikriti_notes",
    "ayurveda.other_pariksha_cues.sara",
    "ayurveda.other_pariksha_cues.samhanana",
    "ayurveda.other_pariksha_cues.pramana",
    "ayurveda.other_pariksha_cues.satmya",
    "ayurveda.other_pariksha_cues.ahara_shakti",
    "ayurveda.other_pariksha_cues.vyayama_shakti",
    "ayurveda.other_pariksha_cues.vaya",
    "past_history",
    "allergies",
    "current_medications",
}

_LIST_PATH_RE = re.compile(r"^(past_history|allergies|current_medications)\[\d+\]$")

BODY_ZONE_LABELS: dict[str, str] = {
    # Front
    "head_face": "Head / Face",
    "throat_neck": "Throat / Neck",
    "chest": "Chest",
    "upper_abdomen": "Upper abdomen",
    "lower_abdomen_hip": "Lower abdomen / Hip",
    "arm_left_front": "Left arm (patient's left)",
    "arm_right_front": "Right arm (patient's right)",
    "leg_left_front": "Left leg (patient's left)",
    "leg_right_front": "Right leg (patient's right)",
    # Back
    "head_neck_back": "Back of head / Neck",
    "upper_back": "Upper back",
    "lower_back": "Lower back",
    "buttock_hip_back": "Buttock / Hip (back)",
    "arm_left_back": "Left arm back (patient's left)",
    "arm_right_back": "Right arm back (patient's right)",
    "leg_left_back": "Left leg back (patient's left)",
    "leg_right_back": "Right leg back (patient's right)",
    # Special
    "unsure": "Whole body / Not sure",
}


def validate_body_zones(zones: list[str] | None) -> list[str]:
    """
    Validate body_zones for input_source='body_map'.
    Raises ValueError for empty, >3, unknown IDs, duplicates, or 'unsure' mixed with anatomical IDs.
    """
    if not zones or len(zones) == 0:
        raise ValueError("body_zones must contain 1-3 zone IDs or ['unsure'].")
    if len(zones) > 3:
        raise ValueError("body_zones cannot contain more than 3 zone IDs.")
    if len(set(zones)) != len(zones):
        raise ValueError("body_zones contains duplicate zone IDs.")
    for z in zones:
        if z not in BODY_ZONE_LABELS:
            raise ValueError(f"Unknown body zone ID: {z}")
    if "unsure" in zones and len(zones) > 1:
        raise ValueError("'unsure' cannot be mixed with anatomical zone IDs.")
    return zones


def is_valid_field_path(path: str) -> bool:
    return path in _KNOWN_STATIC_PATHS or bool(_LIST_PATH_RE.match(path))


def _norm_ws_nfc(text: str) -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFC", text or "")).strip()


def validate_and_merge_provenance(
    existing_prov: dict[str, Any],
    new_items: list[ProvenanceItem],
    history: list[dict[str, Any]],
) -> tuple[dict[str, Any], list[ProvenanceItem]]:
    """
    Validate LLM-emitted provenance against raw patient utterances in history_json.
    Drops fabricated or mismatched quotes and records them under unverified.
    """
    by_id: dict[str, dict[str, Any]] = {
        str(h["id"]): h for h in history if h.get("role") == "patient" and h.get("id")
    }

    prov_store: dict[str, Any] = {
        "by_field": dict(existing_prov.get("by_field", {})),
        "unverified": list(existing_prov.get("unverified", [])),
    }

    verified_list: list[ProvenanceItem] = []
    for item in new_items:
        if not is_valid_field_path(item.field_path):
            prov_store["unverified"].append(
                {
                    "field_path": item.field_path,
                    "utterance_id": item.utterance_id,
                    "quote": item.quote[:200],
                    "reason": "unknown_field_path",
                }
            )
            continue

        utt = by_id.get(item.utterance_id)
        if not utt:
            prov_store["unverified"].append(
                {
                    "field_path": item.field_path,
                    "utterance_id": item.utterance_id,
                    "quote": item.quote[:200],
                    "reason": "invalid_or_non_patient_utterance",
                }
            )
            continue

        norm_quote = _norm_ws_nfc(item.quote)[:200]
        norm_utt = _norm_ws_nfc(str(utt.get("text", "")))
        if not norm_quote or norm_quote.lower() not in norm_utt.lower():
            prov_store["unverified"].append(
                {
                    "field_path": item.field_path,
                    "utterance_id": item.utterance_id,
                    "quote": norm_quote,
                    "reason": "provenance_unverified",
                }
            )
            continue

        # Validated!
        verified_item = ProvenanceItem(
            field_path=item.field_path,
            utterance_id=item.utterance_id,
            quote=norm_quote,
        )
        verified_list.append(verified_item)

        new_entry = {
            "utterance_id": item.utterance_id,
            "quote": norm_quote,
            "language": utt.get("language", "en"),
            "ts_utc": utt.get("ts_utc", ""),
            "edited_by_doctor": False,
        }
        prev = prov_store["by_field"].get(item.field_path)
        history_entries = list(prev.get("history", [])) if isinstance(prev, dict) else []
        if isinstance(prev, dict) and prev.get("utterance_id"):
            history_entries.append(
                {
                    "utterance_id": prev.get("utterance_id"),
                    "quote": prev.get("quote"),
                    "language": prev.get("language"),
                    "ts_utc": prev.get("ts_utc"),
                }
            )
        new_entry["history"] = history_entries
        prov_store["by_field"][item.field_path] = new_entry

    return prov_store, verified_list


def mark_provenance_edited(
    existing_prov: dict[str, Any],
    old_summary: StructuredSummary,
    new_summary: StructuredSummary,
) -> dict[str, Any]:
    """When a doctor edits a field, mark its provenance entry as edited_by_doctor=True."""
    prov_store = {
        "by_field": dict(existing_prov.get("by_field", {})),
        "unverified": list(existing_prov.get("unverified", [])),
    }

    def check_val(path: str, old_v: Any, new_v: Any) -> None:
        if old_v != new_v and path in prov_store["by_field"]:
            entry = dict(prov_store["by_field"][path])
            entry["edited_by_doctor"] = True
            prov_store["by_field"][path] = entry

    check_val("chief_complaint", old_summary.chief_complaint, new_summary.chief_complaint)
    for k in type(old_summary.socrates).model_fields:
        check_val(f"socrates.{k}", getattr(old_summary.socrates, k), getattr(new_summary.socrates, k))
    for k in ("prakriti_cues", "agni", "kostha", "nidra", "ahara", "satva", "vikriti_notes"):
        check_val(f"ayurveda.{k}", getattr(old_summary.ayurveda, k), getattr(new_summary.ayurveda, k))
    for k in type(old_summary.ayurveda.other_pariksha_cues).model_fields:
        check_val(
            f"ayurveda.other_pariksha_cues.{k}",
            getattr(old_summary.ayurveda.other_pariksha_cues, k),
            getattr(new_summary.ayurveda.other_pariksha_cues, k),
        )
    check_val("past_history", old_summary.past_history, new_summary.past_history)
    check_val("allergies", old_summary.allergies, new_summary.allergies)
    check_val("current_medications", old_summary.current_medications, new_summary.current_medications)
    return prov_store


# --- Unresolved Questions Engine ---

FIELD_LABELS: dict[str, str] = {
    "chief_complaint": "Chief Complaint",
    "socrates.site": "Symptom Site",
    "socrates.onset": "Symptom Onset",
    "socrates.character": "Symptom Character",
    "socrates.radiation": "Symptom Radiation",
    "socrates.associated": "Associated Symptoms",
    "socrates.timing": "Symptom Timing",
    "socrates.factors": "Exacerbating / Relieving Factors",
    "socrates.severity": "Symptom Severity (1-10)",
    "ayurveda.prakriti_cues": "Prakriti Cues (Doctor Confirmation)",
    "ayurveda.agni": "Agni (Digestive Fire)",
    "ayurveda.kostha": "Kostha (Bowel Pattern)",
    "ayurveda.nidra": "Nidra (Sleep)",
    "ayurveda.ahara": "Ahara (Diet)",
    "ayurveda.satva": "Satva (Mental Resilience)",
    "ayurveda.vikriti_notes": "Vikriti Notes",
    "past_history": "Past Medical History",
    "allergies": "Allergies",
    "current_medications": "Current Medications",
}

REQUIRED_FIELDS_BY_MODE: dict[ClinicalMode, list[str]] = {
    "Allopathy": [
        "chief_complaint",
        "socrates.site",
        "socrates.onset",
        "socrates.character",
        "socrates.radiation",
        "socrates.associated",
        "socrates.timing",
        "socrates.factors",
        "socrates.severity",
        "past_history",
        "allergies",
        "current_medications",
    ],
    "Ayurveda": [
        "chief_complaint",
        "ayurveda.prakriti_cues",
        "ayurveda.agni",
        "ayurveda.kostha",
        "ayurveda.nidra",
        "ayurveda.ahara",
        "ayurveda.satva",
        "ayurveda.vikriti_notes",
        "past_history",
        "allergies",
        "current_medications",
    ],
    "Integrated": [
        "chief_complaint",
        "socrates.site",
        "socrates.onset",
        "socrates.character",
        "socrates.severity",
        "ayurveda.agni",
        "ayurveda.kostha",
        "ayurveda.nidra",
        "ayurveda.prakriti_cues",
        "past_history",
        "allergies",
        "current_medications",
    ],
}


def _get_summary_value(summary: StructuredSummary, path: str) -> Any:
    if path == "chief_complaint":
        return summary.chief_complaint
    if path.startswith("socrates."):
        return getattr(summary.socrates, path.split(".", 1)[1], "")
    if path.startswith("ayurveda.other_pariksha_cues."):
        return getattr(summary.ayurveda.other_pariksha_cues, path.split(".", 2)[2], "")
    if path.startswith("ayurveda."):
        return getattr(summary.ayurveda, path.split(".", 1)[1], "")
    if path in ("past_history", "allergies", "current_medications"):
        return getattr(summary, path, [])
    return ""


def _is_empty_value(val: Any) -> bool:
    if val is None:
        return True
    if isinstance(val, str):
        return not val.strip()
    if isinstance(val, list):
        return len(val) == 0
    return False


def compute_unresolved_questions(
    mode: ClinicalMode,
    summary: StructuredSummary,
    unsure_fields: list[str],
    existing_unresolved: list[UnresolvedQuestion],
) -> list[UnresolvedQuestion]:
    existing_map = {u.field_path: u for u in existing_unresolved}
    unsure_set = set(unsure_fields or [])
    required = REQUIRED_FIELDS_BY_MODE.get(mode, REQUIRED_FIELDS_BY_MODE["Integrated"])

    result: list[UnresolvedQuestion] = []
    for path in required:
        val = _get_summary_value(summary, path)
        in_unsure = path in unsure_set
        if _is_empty_value(val) or in_unsure:
            prev = existing_map.get(path)
            result.append(
                UnresolvedQuestion(
                    field_path=path,
                    label=FIELD_LABELS.get(path, path),
                    reason="patient_unsure" if in_unsure else "not_captured",
                    resolved=prev.resolved if prev else False,
                    resolved_by=prev.resolved_by if prev else None,
                    resolved_at=prev.resolved_at if prev else None,
                )
            )
    return result


OCR_LOW_CONFIDENCE = 0.80

_ISO_DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:Z|[+-]\d{2}:\d{2})?)?$")
_DMY_SLASH_DASH_RE = re.compile(r"^(\d{1,2})[/\-](\d{1,2})[/\-](\d{2}|\d{4})$")
_MONTH_NAME_FORMATS = ("%d %b %Y", "%d %B %Y", "%d-%b-%Y", "%d-%B-%Y", "%d %b %y", "%d %B %y")


def parse_ocr_date(raw: Optional[str]) -> tuple[Optional[str], bool]:
    """
    Single server-side OCR date parser.
    Returns (collected_at_iso_or_none, date_unknown).
    1. Unambiguous ISO dates (YYYY-MM-DD[THH:MM:SS]).
    2. Day-first slash/dash dates (dd/mm/yyyy, dd-mm-yy -> 20yy).
    3. English month names (12 Mar 2024).
    4. Impossible dates (e.g. 31/02/2024) -> (None, True).
    """
    if not raw or not str(raw).strip():
        return None, True
    s = " ".join(str(raw).strip().split())

    m_iso = _ISO_DATE_RE.match(s)
    if m_iso:
        y, mo, d = int(m_iso.group(1)), int(m_iso.group(2)), int(m_iso.group(3))
        try:
            hh = int(m_iso.group(4)) if m_iso.group(4) is not None else 0
            mm = int(m_iso.group(5)) if m_iso.group(5) is not None else 0
            ss = int(m_iso.group(6)) if m_iso.group(6) is not None else 0
            dt = datetime(y, mo, d, hh, mm, ss)
            if m_iso.group(4) is not None:
                return dt.strftime("%Y-%m-%dT%H:%M:%S"), False
            return dt.strftime("%Y-%m-%d"), False
        except ValueError:
            return None, True

    m_dmy = _DMY_SLASH_DASH_RE.match(s)
    if m_dmy:
        d, mo, y_raw = int(m_dmy.group(1)), int(m_dmy.group(2)), m_dmy.group(3)
        y = (2000 + int(y_raw)) if len(y_raw) == 2 else int(y_raw)
        try:
            dt = datetime(y, mo, d)
            return dt.strftime("%Y-%m-%d"), False
        except ValueError:
            return None, True

    for fmt in _MONTH_NAME_FORMATS:
        try:
            dt = datetime.strptime(s, fmt)
            return dt.strftime("%Y-%m-%d"), False
        except ValueError:
            continue

    return None, True


def sort_ocr_documents(ocr: OcrResponse) -> OcrResponse:
    """Populate date_original/collected_at/date_unknown and sort oldest-first with date_unknown last."""
    for doc in ocr.documents:
        doc_collected, doc_unknown = parse_ocr_date(doc.date)
        for med in doc.medications:
            raw_d = med.date_original if med.date_original is not None else doc.date
            med.date_original = raw_d
            if raw_d == doc.date:
                med.collected_at, med.date_unknown = doc_collected, doc_unknown
            else:
                med.collected_at, med.date_unknown = parse_ocr_date(raw_d)
        for kf in doc.key_findings:
            raw_d = kf.date_original if kf.date_original is not None else doc.date
            kf.date_original = raw_d
            if raw_d == doc.date:
                kf.collected_at, kf.date_unknown = doc_collected, doc_unknown
            else:
                kf.collected_at, kf.date_unknown = parse_ocr_date(raw_d)

    def _doc_sort_key(doc) -> tuple[int, str]:
        c_at, unk = parse_ocr_date(doc.date)
        return (1 if unk else 0, c_at or "")

    ocr.documents.sort(key=_doc_sort_key)
    return ocr


def enrich_ocr_items_with_ids(ocr: OcrResponse, doc_offset: int = 0) -> OcrResponse:
    """Assign deterministic item_id, force initial pending review_status, snapshot original, and sort dates."""
    for d_idx, doc in enumerate(ocr.documents, start=doc_offset + 1):
        for m_idx, med in enumerate(doc.medications, start=1):
            if not med.item_id:
                med.item_id = f"d{d_idx}_m{m_idx:02d}"
            # New items always start unverified ('pending')
            if med.original is None:
                med.review_status = "pending"
                med.original = {
                    "name": med.name,
                    "dosage": med.dosage,
                    "frequency": med.frequency,
                    "frequency_expanded": med.frequency_expanded,
                    "duration": med.duration,
                    "raw_text": med.raw_text,
                    "confidence": med.confidence,
                    "date": doc.date,
                }
        for f_idx, kf in enumerate(doc.key_findings, start=1):
            if not kf.item_id:
                kf.item_id = f"d{d_idx}_f{f_idx:02d}"
            if kf.original is None:
                kf.review_status = "pending"
                kf.original = {
                    "name": kf.name,
                    "value": kf.value,
                    "unit": kf.unit,
                    "reference_range": kf.reference_range,
                    "flag": kf.flag,
                    "confidence": kf.confidence,
                    "date": doc.date,
                }
    return sort_ocr_documents(ocr)
