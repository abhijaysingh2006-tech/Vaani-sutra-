import type { DoctorPreference, PatientGender, PatientSession } from "../types";

const GENDER_LABELS: Record<PatientGender, string> = {
  female: "Female",
  male: "Male",
  other: "Other",
  prefer_not_to_say: "Prefer not to say",
};

const DOC_PREF_LABELS: Partial<Record<DoctorPreference, string>> = {
  female: "Prefers: Female Doctor",
  male: "Prefers: Male Doctor",
};

export function formatDoctorHeaderSubline(
  session: Pick<
    PatientSession,
    "patient_age" | "patient_gender" | "doctor_preference" | "language" | "mode" | "updated_at" | "created_at"
  >,
  confirmationLabel?: string
): string {
  const parts: string[] = [];

  if (session.patient_age && session.patient_age.trim()) {
    parts.push(`${session.patient_age.trim()}y`);
  }
  if (session.patient_gender && GENDER_LABELS[session.patient_gender]) {
    parts.push(GENDER_LABELS[session.patient_gender]);
  }
  if (session.doctor_preference && DOC_PREF_LABELS[session.doctor_preference]) {
    parts.push(DOC_PREF_LABELS[session.doctor_preference]!);
  }
  if (session.language) {
    parts.push(session.language.toUpperCase());
  }
  if (session.mode) {
    parts.push(session.mode);
  }

  const ts = session.updated_at || session.created_at;
  if (ts) {
    const d = new Date(ts);
    if (!Number.isNaN(d.getTime())) {
      const timeStr = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      parts.push(`Updated ${timeStr}`);
    }
  }

  if (confirmationLabel && confirmationLabel.trim()) {
    parts.push(confirmationLabel.trim());
  }

  return parts.join(" · ");
}
