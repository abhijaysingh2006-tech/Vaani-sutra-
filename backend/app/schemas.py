from typing import Any, Literal, Optional
from pydantic import BaseModel, Field

LanguageCode = Literal["en", "hi", "kn", "ta", "te", "mr"]
ClinicalMode = Literal["Allopathy", "Ayurveda", "Integrated"]
InterviewStage = Literal[
    "CHIEF_COMPLAINT",
    "CLINICAL_PROBING",
    "HISTORY_ALLERGIES",
    "READY_FOR_SUMMARY",
]
InputType = Literal["chips", "scale", "body_map", "free_text", "none", "demographics", "doctor_preference"]
IntakeStage = Literal["demographics", "doctor_preference", "done"]
PatientGender = Literal["female", "male", "other", "prefer_not_to_say"]
DoctorPreference = Literal["female", "male", "any"]
SessionStatus = Literal[
    "in_progress",
    "awaiting_doctor",
    "approved",
    "exported",
    "abandoned",
]
OcrReviewStatus = Literal["pending", "verified", "edited", "rejected"]
MedicationFhirStatus = Literal["unknown", "active", "completed", "stopped"]
PatientConfirmationStatus = Literal["confirmed", "corrected", "skipped"]


class SocratesSummary(BaseModel):
    site: str = ""
    onset: str = ""
    character: str = ""
    radiation: str = ""
    associated: str = ""
    timing: str = ""
    factors: str = ""
    severity: str = ""


class OtherParikshaCues(BaseModel):
    sara: str = ""
    samhanana: str = ""
    pramana: str = ""
    satmya: str = ""
    ahara_shakti: str = ""
    vyayama_shakti: str = ""
    vaya: str = ""


class AyurvedaSummary(BaseModel):
    prakriti_cues: str = ""
    agni: str = ""
    kostha: str = ""
    nidra: str = ""
    ahara: str = ""
    satva: str = ""
    vikriti_notes: str = ""
    other_pariksha_cues: OtherParikshaCues = Field(default_factory=OtherParikshaCues)


class ProvenanceItem(BaseModel):
    field_path: str
    utterance_id: str
    quote: str = Field(..., max_length=200)


class StructuredSummary(BaseModel):
    chief_complaint: str = ""
    socrates: SocratesSummary = Field(default_factory=SocratesSummary)
    ayurveda: AyurvedaSummary = Field(default_factory=AyurvedaSummary)
    past_history: list[str] = Field(default_factory=list)
    allergies: list[str] = Field(default_factory=list)
    current_medications: list[str] = Field(default_factory=list)
    provenance: list[ProvenanceItem] = Field(default_factory=list)


class ConfirmationCardItem(BaseModel):
    label: str
    value: str


class ConfirmationCard(BaseModel):
    items: list[ConfirmationCardItem] = Field(default_factory=list)


class UnresolvedQuestion(BaseModel):
    field_path: str
    label: str
    reason: Literal["patient_unsure", "not_captured"]
    resolved: bool = False
    resolved_by: Optional[str] = None
    resolved_at: Optional[str] = None


class VitalsData(BaseModel):
    bp_systolic: Optional[int] = None
    bp_diastolic: Optional[int] = None
    spo2: Optional[int] = None
    pulse_bpm: Optional[int] = None
    temp_c: Optional[float] = None
    recorded_at: Optional[str] = None


class ChatRequest(BaseModel):
    session_id: str = Field(..., min_length=1, max_length=128)
    language: LanguageCode = "en"
    mode: ClinicalMode = "Integrated"
    message: str = Field(default="", max_length=2000)
    input_source: Literal["voice", "chip", "text", "body_map", "scale", "keyboard", "demographics", "doctor_preference"] = "text"
    input_type: Optional[InputType] = None
    patient_age: Optional[str] = Field(default=None, max_length=16)
    patient_gender: Optional[PatientGender] = None
    doctor_preference: Optional[DoctorPreference] = None
    body_zones: Optional[list[str]] = None
    is_correction: bool = False
    client_request_id: Optional[str] = Field(default=None, max_length=128)


class GeminiChatResponse(BaseModel):
    """Schema passed to Gemini response_schema (no unresolved_questions)."""
    reply_text: str
    quick_replies: list[str] = Field(default_factory=list, max_length=4)
    input_type: InputType = "chips"
    stage: InterviewStage = "CHIEF_COMPLAINT"
    is_complete: bool = False
    red_flag: bool = False
    red_flag_reason: Optional[str] = None
    structured_summary: StructuredSummary = Field(default_factory=StructuredSummary)
    unsure_fields: list[str] = Field(default_factory=list)
    confirmation_card: Optional[ConfirmationCard] = None


class ChatResponse(GeminiChatResponse):
    """HTTP response returned by POST /api/chat."""
    utterance_id: Optional[str] = None
    unresolved_questions: list[UnresolvedQuestion] = Field(default_factory=list)
    intake_stage: Optional[IntakeStage] = None
    prefill: Optional[dict[str, Any]] = None


# --- OCR Schemas ---

class OcrGeminiMedication(BaseModel):
    name: Optional[str] = None
    dosage: Optional[str] = None
    frequency: Optional[str] = None
    frequency_expanded: Optional[str] = None
    duration: Optional[str] = None
    raw_text: Optional[str] = None
    confidence: float = Field(default=0.5, ge=0.0, le=1.0)


class OcrGeminiKeyFinding(BaseModel):
    name: Optional[str] = None
    value: Optional[str] = None
    unit: Optional[str] = None
    reference_range: Optional[str] = None
    flag: Optional[str] = None
    confidence: float = Field(default=0.5, ge=0.0, le=1.0)


class OcrGeminiDocument(BaseModel):
    date: Optional[str] = None
    type: Optional[str] = None
    doctor_or_lab: Optional[str] = None
    legibility: Literal["high", "medium", "low"] = "medium"
    medications: list[OcrGeminiMedication] = Field(default_factory=list)
    key_findings: list[OcrGeminiKeyFinding] = Field(default_factory=list)


class OcrGeminiResponse(BaseModel):
    documents: list[OcrGeminiDocument] = Field(default_factory=list)


class OcrMedication(OcrGeminiMedication):
    item_id: Optional[str] = None
    review_status: OcrReviewStatus = "pending"
    reviewed_by: Optional[str] = None
    reviewed_at: Optional[str] = None
    med_status: Optional[MedicationFhirStatus] = None
    original: Optional[dict[str, Any]] = None
    edited: Optional[dict[str, Any]] = None
    date_original: Optional[str] = None
    collected_at: Optional[str] = None
    date_unknown: bool = True


class OcrKeyFinding(OcrGeminiKeyFinding):
    item_id: Optional[str] = None
    review_status: OcrReviewStatus = "pending"
    reviewed_by: Optional[str] = None
    reviewed_at: Optional[str] = None
    original: Optional[dict[str, Any]] = None
    edited: Optional[dict[str, Any]] = None
    date_original: Optional[str] = None
    collected_at: Optional[str] = None
    date_unknown: bool = True


class OcrDocument(BaseModel):
    date: Optional[str] = None
    type: Optional[str] = None
    doctor_or_lab: Optional[str] = None
    legibility: Literal["high", "medium", "low"] = "medium"
    medications: list[OcrMedication] = Field(default_factory=list)
    key_findings: list[OcrKeyFinding] = Field(default_factory=list)


class OcrResponse(BaseModel):
    documents: list[OcrDocument] = Field(default_factory=list)


# --- Session & Action Schemas ---

class SessionCreateRequest(BaseModel):
    language: LanguageCode = "en"
    mode: ClinicalMode = "Integrated"
    consent_version: str = "DPDP-2026-v1"
    consent_at: str = ""
    intake_stage: Optional[IntakeStage] = None


class DualCodeRef(BaseModel):
    namaste_code: str = Field(..., min_length=1, max_length=64)
    tm2_code: Optional[str] = Field(default=None, max_length=64)


class DualCodeResolved(BaseModel):
    namaste_code: str
    namaste_term_sa: str = ""
    namaste_term_devanagari: Optional[str] = None
    namaste_term_en: Optional[str] = None
    definition_short: Optional[str] = None
    tm2_code: Optional[str] = None
    tm2_title: Optional[str] = None
    source: Optional[str] = None


class SessionPatchRequest(BaseModel):
    version: int
    status: Optional[SessionStatus] = None
    summary_json: Optional[StructuredSummary] = None
    ocr_json: Optional[OcrResponse] = None
    red_flag: Optional[bool] = None
    red_flag_reason: Optional[str] = None
    dual_codes: Optional[list[DualCodeRef]] = None
    abha_address: Optional[str] = Field(default=None, max_length=120)
    vitals: Optional[VitalsData] = None


class FinishSessionRequest(BaseModel):
    client_request_id: Optional[str] = Field(default=None, max_length=128)


class ApproveSessionRequest(BaseModel):
    doctor_name: Optional[str] = Field(default=None, max_length=120)
    signer_name: Optional[str] = Field(default=None, max_length=120)
    signer_hpr_id: Optional[str] = Field(default=None, max_length=40)
    version: Optional[int] = None


class ConfirmSessionRequest(BaseModel):
    status: Literal["confirmed", "skipped"]


class UnresolvedPatchRequest(BaseModel):
    field_path: str = Field(..., min_length=1, max_length=120)
    resolved: bool


class OcrItemPatchRequest(BaseModel):
    review_status: Literal["verified", "edited", "rejected"]
    edited_values: Optional[dict[str, Any]] = None
    med_status: Optional[MedicationFhirStatus] = None
    expected_version: int


class TriageEvaluateRequest(BaseModel):
    session_id: Optional[str] = None
    utterance_id: Optional[str] = None
    text: Optional[str] = None
    language: Optional[LanguageCode] = None


class SessionOut(BaseModel):
    id: str
    token: str
    language: LanguageCode
    mode: ClinicalMode
    status: SessionStatus
    red_flag: bool
    red_flag_reason: Optional[str] = None
    summary_json: StructuredSummary
    ocr_json: OcrResponse
    history_json: list[dict[str, Any]] = Field(default_factory=list)
    provenance_json: dict[str, Any] = Field(default_factory=dict)
    unresolved_json: list[UnresolvedQuestion] = Field(default_factory=list)
    triage_audit_json: list[dict[str, Any]] = Field(default_factory=list)
    patient_confirmation: Optional[PatientConfirmationStatus] = None
    patient_confirmation_at: Optional[str] = None
    correction_used: bool = False
    body_map_used: bool = False
    site_locked: bool = False
    acknowledged_by: Optional[str] = None
    acknowledged_at: Optional[str] = None
    consent_version: Optional[str] = None
    consent_at: Optional[str] = None
    version: int
    created_at: str
    updated_at: str
    approved_by: Optional[str] = None
    approved_at: Optional[str] = None
    signed_by_name: Optional[str] = None
    signed_by_hpr_id: Optional[str] = None
    dual_codes_json: list[DualCodeRef] = Field(default_factory=list)
    dual_codes_resolved: list[DualCodeResolved] = Field(default_factory=list)
    codebook_version: Optional[str] = None
    abha_address: Optional[str] = None
    vitals_json: Optional[VitalsData] = None
    vital_flags_json: list[dict[str, Any]] = Field(default_factory=list)
    turn_count: int = 0
    content_hash: Optional[str] = None
    fhir_bundle_id: Optional[str] = None
    fhir_bundle: Optional[dict[str, Any]] = None
    red_flag_at: Optional[str] = None
    awaiting_since: Optional[str] = None
    is_sample: bool = False
    patient_age: Optional[str] = None
    patient_gender: Optional[str] = None
    doctor_preference: Optional[str] = None
    intake_stage: Optional[IntakeStage] = None


class DoctorLoginRequest(BaseModel):
    doctor_name: Optional[str] = Field(default=None, max_length=120)
    hpr_id: Optional[str] = Field(default=None, max_length=40)
    access_code: str = Field(..., min_length=1, max_length=128)


class FhirExportRequest(BaseModel):
    confirm_public_sandbox: bool = False
    include_abha: bool = False
    dry_run: bool = False
