export type LanguageCode = "en" | "hi" | "kn" | "ta" | "te" | "mr";
export type ClinicalMode = "Allopathy" | "Ayurveda" | "Integrated";
export type InterviewStage =
  | "CHIEF_COMPLAINT"
  | "CLINICAL_PROBING"
  | "HISTORY_ALLERGIES"
  | "READY_FOR_SUMMARY";
export type InputType =
  | "chips"
  | "scale"
  | "body_map"
  | "free_text"
  | "none"
  | "demographics"
  | "doctor_preference";
export type IntakeStage = "demographics" | "doctor_preference" | "done";
export type PatientGender = "female" | "male" | "other" | "prefer_not_to_say";
export type DoctorPreference = "female" | "male" | "any";
export type AvatarState = "idle" | "listening" | "thinking" | "speaking" | "alert";
export type SessionStatus =
  | "in_progress"
  | "awaiting_doctor"
  | "approved"
  | "exported"
  | "abandoned";
export type OcrReviewStatus = "pending" | "verified" | "edited" | "rejected";
export type MedicationFhirStatus = "unknown" | "active" | "completed" | "stopped";
export type PatientConfirmationStatus = "confirmed" | "corrected" | "skipped";

export interface SocratesSummary {
  site: string;
  onset: string;
  character: string;
  radiation: string;
  associated: string;
  timing: string;
  factors: string;
  severity: string;
}

export interface OtherParikshaCues {
  sara: string;
  samhanana: string;
  pramana: string;
  satmya: string;
  ahara_shakti: string;
  vyayama_shakti: string;
  vaya: string;
}

export interface AyurvedaSummary {
  prakriti_cues: string;
  agni: string;
  kostha: string;
  nidra: string;
  ahara: string;
  satva: string;
  vikriti_notes: string;
  other_pariksha_cues: OtherParikshaCues;
}

export interface ProvenanceItem {
  field_path: string;
  utterance_id: string;
  quote: string;
}

export interface StructuredSummary {
  chief_complaint: string;
  socrates: SocratesSummary;
  ayurveda: AyurvedaSummary;
  past_history: string[];
  allergies: string[];
  current_medications: string[];
  provenance?: ProvenanceItem[];
}

export interface ConfirmationCardItem {
  label: string;
  value: string;
}

export interface ConfirmationCard {
  items: ConfirmationCardItem[];
}

export interface UnresolvedQuestion {
  field_path: string;
  label: string;
  reason: "patient_unsure" | "not_captured";
  resolved: boolean;
  resolved_by: string | null;
  resolved_at: string | null;
}

export interface OcrMedication {
  item_id?: string | null;
  name: string | null;
  dosage: string | null;
  frequency: string | null;
  frequency_expanded: string | null;
  duration: string | null;
  raw_text: string | null;
  confidence: number;
  review_status: OcrReviewStatus;
  reviewed_by?: string | null;
  reviewed_at?: string | null;
  med_status?: MedicationFhirStatus | null;
  original?: Record<string, unknown> | null;
  edited?: Record<string, unknown> | null;
  date_original?: string | null;
  collected_at?: string | null;
  date_unknown?: boolean;
}

export interface OcrKeyFinding {
  item_id?: string | null;
  name: string | null;
  value: string | null;
  unit: string | null;
  reference_range: string | null;
  flag: string | null;
  confidence: number;
  review_status: OcrReviewStatus;
  reviewed_by?: string | null;
  reviewed_at?: string | null;
  original?: Record<string, unknown> | null;
  edited?: Record<string, unknown> | null;
  date_original?: string | null;
  collected_at?: string | null;
  date_unknown?: boolean;
}

export interface OcrDocument {
  date: string | null;
  type: string | null;
  doctor_or_lab: string | null;
  legibility: "high" | "medium" | "low";
  medications: OcrMedication[];
  key_findings: OcrKeyFinding[];
}

export interface OcrResponse {
  documents: OcrDocument[];
}

export interface ChatResponse {
  reply_text: string;
  quick_replies: string[];
  input_type: InputType;
  stage: InterviewStage;
  is_complete: boolean;
  red_flag: boolean;
  red_flag_reason: string | null;
  structured_summary: StructuredSummary;
  unsure_fields?: string[];
  confirmation_card?: ConfirmationCard | null;
  utterance_id?: string | null;
  unresolved_questions?: UnresolvedQuestion[];
  intake_stage?: IntakeStage | null;
  prefill?: { age?: string; gender?: PatientGender } | null;
}

export interface ProvenanceFieldEntry {
  utterance_id: string;
  quote: string;
  language: string;
  ts_utc: string;
  edited_by_doctor: boolean;
  history?: Array<{
    utterance_id: string;
    quote: string;
    language: string;
    ts_utc: string;
  }>;
}

export interface TriageAuditEntry {
  turn: number;
  utterance_id: string;
  rule_version: string;
  matched_rule_ids: string[];
  rule_flag: boolean;
  llm_flag: boolean;
  final_flag: boolean;
  evaluated_at: string;
}

export interface DualCodeRef {
  namaste_code: string;
  tm2_code?: string | null;
}

export interface DualCodeResolved {
  namaste_code: string;
  namaste_term_sa: string;
  namaste_term_devanagari?: string | null;
  namaste_term_en?: string | null;
  definition_short?: string | null;
  tm2_code?: string | null;
  tm2_title?: string | null;
  source?: string | null;
}

export interface VitalsData {
  bp_systolic?: number | null;
  bp_diastolic?: number | null;
  spo2?: number | null;
  pulse_bpm?: number | null;
  temp_c?: number | null;
  recorded_at?: string | null;
}

export interface AyushCodebookStatus {
  loaded: boolean;
  codebook_version: string | null;
  entry_count: number;
  entries_with_tm2: number;
}

export interface PatientSession {
  id: string;
  token: string;
  language: LanguageCode;
  mode: ClinicalMode;
  status: SessionStatus;
  red_flag: boolean;
  red_flag_reason: string | null;
  summary_json: StructuredSummary;
  ocr_json: OcrResponse;
  history_json: Array<{
    id: string;
    role: string;
    text: string;
    language: string;
    input_source: string;
    ts_utc: string;
  }>;
  provenance_json: {
    by_field?: Record<string, ProvenanceFieldEntry>;
    unverified?: Array<Record<string, unknown>>;
  };
  unresolved_json: UnresolvedQuestion[];
  triage_audit_json: TriageAuditEntry[];
  patient_confirmation: PatientConfirmationStatus | null;
  patient_confirmation_at: string | null;
  correction_used: boolean;
  acknowledged_by: string | null;
  acknowledged_at: string | null;
  consent_version: string | null;
  consent_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  approved_by: string | null;
  approved_at: string | null;
  signed_by_name?: string | null;
  signed_by_hpr_id?: string | null;
  dual_codes_json?: DualCodeRef[];
  dual_codes_resolved?: DualCodeResolved[];
  codebook_version?: string | null;
  abha_address?: string | null;
  vitals_json?: VitalsData | null;
  vital_flags_json?: Array<{
    source: string;
    rule_id: string;
    rule_version: string;
    reason: string;
    status: "active" | "resolved";
    triggered_at?: string;
    resolved_at?: string;
  }>;
  turn_count: number;
  content_hash: string | null;
  fhir_bundle_id: string | null;
  fhir_bundle?: Record<string, unknown> | null;
  red_flag_at?: string | null;
  awaiting_since?: string | null;
  is_sample?: boolean;
  patient_age?: string | null;
  patient_gender?: PatientGender | null;
  doctor_preference?: DoctorPreference | null;
  intake_stage?: IntakeStage | null;
}
