import type {
  AyushCodebookStatus,
  ChatResponse,
  ClinicalMode,
  DualCodeRef,
  DualCodeResolved,
  DoctorPreference,
  InputType,
  IntakeStage,
  LanguageCode,
  MedicationFhirStatus,
  OcrResponse,
  PatientGender,
  PatientSession,
  StructuredSummary,
  VitalsData,
} from "./types";

export function makeClientRequestId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

const BASE_URL = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, "") || "http://localhost:8000";

export const apiUrl = (path: string) => `${BASE_URL}${path}`;

export class ApiError extends Error {
  status: number;
  code?: string;
  blockers?: Array<{ type: "red_flag_unacknowledged" | "ocr_unverified"; id: string }>;
  latest?: PatientSession;

  constructor(
    message: string,
    status: number,
    extra?: {
      code?: string;
      blockers?: Array<{ type: "red_flag_unacknowledged" | "ocr_unverified"; id: string }>;
      latest?: PatientSession;
    }
  ) {
    super(message);
    this.status = status;
    this.code = extra?.code;
    this.blockers = extra?.blockers;
    this.latest = extra?.latest;
  }
}

async function jsonFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(apiUrl(path), {
    credentials: "include",
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    let extra: { code?: string; blockers?: ApiError["blockers"]; latest?: PatientSession } | undefined;
    try {
      const err = await res.json();
      detail = err.detail || err.error || detail;
      extra = { code: err.code, blockers: err.blockers, latest: err.latest };
    } catch {
      // ignore
    }
    throw new ApiError(detail, res.status, extra);
  }
  return res.json() as Promise<T>;
}

export const api = {
  health: () =>
    jsonFetch<{
      status: string;
      triage_rules_version?: string;
      token_pause_max_sec?: number;
      integrations: {
        gemini: boolean;
        sarvam: boolean;
        supabase: boolean;
        fhir_base_url: string;
        is_public_fhir: boolean;
        demo_mode: boolean;
      };
    }>("/api/health"),

  createSession: (
    language: LanguageCode,
    mode: ClinicalMode,
    consentVersion: string,
    consentAt: string,
    intakeStage?: IntakeStage
  ) =>
    jsonFetch<PatientSession>("/api/sessions", {
      method: "POST",
      body: JSON.stringify({
        language,
        mode,
        consent_version: consentVersion,
        consent_at: consentAt,
        ...(intakeStage ? { intake_stage: intakeStage } : {}),
      }),
    }),

  chat: (
    sessionId: string,
    language: LanguageCode,
    mode: ClinicalMode,
    message: string,
    inputSource: "voice" | "chip" | "text" | "body_map" | "scale" | "keyboard" | "demographics" | "doctor_preference",
    isCorrection = false,
    bodyZones?: string[],
    extra?: {
      inputType?: InputType;
      patientAge?: string;
      patientGender?: PatientGender;
      doctorPreference?: DoctorPreference;
      clientRequestId?: string;
    }
  ) =>
    jsonFetch<ChatResponse>("/api/chat", {
      method: "POST",
      body: JSON.stringify({
        session_id: sessionId,
        language,
        mode,
        message,
        input_source: inputSource === "keyboard" ? "text" : inputSource,
        is_correction: isCorrection,
        client_request_id: extra?.clientRequestId || makeClientRequestId(),
        ...(bodyZones ? { body_zones: bodyZones } : {}),
        ...(extra?.inputType ? { input_type: extra.inputType } : {}),
        ...(extra?.patientAge !== undefined ? { patient_age: extra.patientAge } : {}),
        ...(extra?.patientGender !== undefined ? { patient_gender: extra.patientGender } : {}),
        ...(extra?.doctorPreference !== undefined ? { doctor_preference: extra.doctorPreference } : {}),
      }),
    }),

  confirmSession: (sessionId: string, status: "confirmed" | "skipped") =>
    jsonFetch<PatientSession>(`/api/sessions/${sessionId}/confirm`, {
      method: "POST",
      body: JSON.stringify({ status }),
    }),

  finishSession: (sessionId: string, clientRequestId?: string) =>
    jsonFetch<PatientSession>(`/api/sessions/${sessionId}/finish`, {
      method: "POST",
      body: JSON.stringify({ client_request_id: clientRequestId || makeClientRequestId() }),
    }),

  abandonSession: (sessionId: string) =>
    jsonFetch<{ action: "abandoned" | "deleted"; session_id: string }>(
      `/api/sessions/${sessionId}/abandon`,
      { method: "POST" }
    ),

  uploadOcr: (file: File, sessionId?: string, clientRequestId?: string) => {
    const fd = new FormData();
    fd.append("file", file);
    if (sessionId) fd.append("session_id", sessionId);
    fd.append("client_request_id", clientRequestId || makeClientRequestId());
    return jsonFetch<OcrResponse>("/api/ocr", {
      method: "POST",
      body: fd,
    });
  },

  voiceStt: (blob: Blob, language: LanguageCode) => {
    const fd = new FormData();
    fd.append("file", blob, "recording.webm");
    fd.append("language", language);
    return jsonFetch<{ fallback: boolean; transcript?: string }>("/api/voice/stt", {
      method: "POST",
      body: fd,
    });
  },

  voiceTtsAudio: async (
    text: string,
    language: LanguageCode,
    promptId?: string,
    signal?: AbortSignal
  ): Promise<{ fallback: true } | { fallback: false; arrayBuffer: ArrayBuffer }> => {
    const res = await fetch(apiUrl("/api/voice/tts"), {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text,
        language,
        ...(promptId ? { prompt_id: promptId } : {}),
      }),
      signal,
    });
    if (!res.ok) {
      return { fallback: true };
    }
    const ct = res.headers.get("content-type") || "";
    if (ct.startsWith("audio/")) {
      const arrayBuffer = await res.arrayBuffer();
      return { fallback: false, arrayBuffer };
    }
    return { fallback: true };
  },

  warmTts: (items: Array<{ prompt_id: string; lang: LanguageCode; text: string }>) =>
    jsonFetch<{ status: string; warmed: number; skipped: number }>("/api/tts/warm", {
      method: "POST",
      body: JSON.stringify(items),
    }),

  // Doctor Auth & Dashboard
  doctorAuthMe: () =>
    jsonFetch<{
      authenticated: boolean;
      doctor_name?: string | null;
      hpr_id?: string | null;
      require_signer_name?: boolean;
      idle_lock_minutes?: number;
      allow_sample_data?: boolean;
      demo_mode?: boolean;
      is_public_fhir?: boolean;
      is_trusted_fhir_host?: boolean;
    }>("/api/auth/me"),

  doctorLogin: (doctorName: string | undefined, accessCode: string, hprId?: string) =>
    jsonFetch<{ authenticated: boolean; doctor_name: string | null; hpr_id?: string | null }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        doctor_name: (doctorName || "").trim() || null,
        hpr_id: (hprId || "").trim() || null,
        access_code: accessCode,
      }),
    }),

  doctorLogout: () =>
    jsonFetch<{ authenticated: boolean; doctor_name?: null }>("/api/auth/logout", {
      method: "POST",
    }),

  listSessionsWithClock: async (): Promise<{ sessions: PatientSession[]; serverTimeMs: number | null }> => {
    const res = await fetch(apiUrl("/api/sessions"), { credentials: "include" });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const err = await res.json();
        detail = err.detail || detail;
      } catch {
        // ignore
      }
      throw new ApiError(detail, res.status);
    }
    const dateHdr = res.headers.get("Date");
    const parsedHdr = dateHdr ? new Date(dateHdr).getTime() : NaN;
    const serverTimeMs = Number.isNaN(parsedHdr) ? null : parsedHdr;
    const sessions = (await res.json()) as PatientSession[];
    return { sessions, serverTimeMs };
  },

  listSessions: () => jsonFetch<PatientSession[]>("/api/sessions"),

  loadSamplePatient: () =>
    jsonFetch<PatientSession>("/api/sessions/sample", {
      method: "POST",
    }),

  loadSamples: () =>
    jsonFetch<PatientSession[]>("/api/sessions/load-samples", {
      method: "POST",
    }),

  ayushCodesStatus: () => jsonFetch<AyushCodebookStatus>("/api/ayush-codes/status"),

  searchAyushCodes: (q: string) =>
    jsonFetch<DualCodeResolved[]>(`/api/ayush-codes?q=${encodeURIComponent(q)}`),

  patchSession: (
    sessionId: string,
    version: number,
    payload: {
      summary_json?: StructuredSummary;
      ocr_json?: OcrResponse;
      status?: PatientSession["status"];
      dual_codes?: DualCodeRef[];
      abha_address?: string | null;
      vitals?: VitalsData;
    }
  ) =>
    jsonFetch<PatientSession>(`/api/sessions/${sessionId}`, {
      method: "PATCH",
      body: JSON.stringify({ version, ...payload }),
    }),

  acknowledgeSession: (sessionId: string) =>
    jsonFetch<PatientSession>(`/api/sessions/${sessionId}/acknowledge`, {
      method: "POST",
    }),

  patchUnresolved: (sessionId: string, fieldPath: string, resolved: boolean) =>
    jsonFetch<PatientSession>(`/api/sessions/${sessionId}/unresolved`, {
      method: "PATCH",
      body: JSON.stringify({ field_path: fieldPath, resolved }),
    }),

  patchOcrItem: (
    sessionId: string,
    itemId: string,
    payload: {
      review_status: "verified" | "edited" | "rejected";
      edited_values?: Record<string, unknown>;
      med_status?: MedicationFhirStatus;
      expected_version: number;
    }
  ) =>
    jsonFetch<PatientSession>(`/api/sessions/${sessionId}/ocr/items/${itemId}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  approveSession: (sessionId: string, version?: number, signerName?: string, signerHprId?: string) =>
    jsonFetch<PatientSession>(`/api/sessions/${sessionId}/approve`, {
      method: "POST",
      body: JSON.stringify({
        version,
        ...(signerName !== undefined ? { signer_name: signerName } : {}),
        ...(signerHprId !== undefined ? { signer_hpr_id: signerHprId } : {}),
      }),
    }),

  deleteSession: (sessionId: string) =>
    jsonFetch<{ deleted: boolean }>(`/api/sessions/${sessionId}`, {
      method: "DELETE",
    }),

  exportFhir: (
    sessionId: string,
    confirmPublicSandbox: boolean,
    opts?: { includeAbha?: boolean; dryRun?: boolean }
  ) =>
    jsonFetch<{
      ok: boolean;
      dry_run?: boolean;
      include_abha_applied?: boolean;
      bundle_id?: string;
      resource_locations?: string[];
      validated?: boolean;
      validation_issues?: unknown[];
      ocr_items_excluded?: { pending: number; rejected: number };
      bundle: Record<string, unknown>;
      document_bundle?: Record<string, unknown>;
      server_response?: Record<string, unknown>;
      error?: string;
      operation_outcome?: unknown;
    }>(`/api/fhir/export/${sessionId}`, {
      method: "POST",
      body: JSON.stringify({
        confirm_public_sandbox: confirmPublicSandbox,
        include_abha: Boolean(opts?.includeAbha),
        dry_run: Boolean(opts?.dryRun),
      }),
    }),
};
