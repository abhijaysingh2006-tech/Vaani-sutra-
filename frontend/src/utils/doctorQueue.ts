import type { PatientSession, StructuredSummary } from "../types";

export const RED_FLAG_ORDER: "newest_first" | "oldest_first" = "newest_first";

export interface SignBlockerItem {
  type: "red_flag_unacknowledged" | "ocr_unverified";
  id: string;
  label: string;
}

export interface NoteFieldConflict {
  fieldPath: string;
  label: string;
  serverValue: string;
  localValue: string;
}

export interface MergeNoteResult {
  merged: StructuredSummary;
  conflicts: NoteFieldConflict[];
}

function tsMs(iso?: string | null): number {
  if (!iso) return 0;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? 0 : t;
}

function queueBucket(s: PatientSession): number {
  if (s.status === "approved" || s.status === "exported") return 3;
  if (s.red_flag && !s.acknowledged_by) return 1;
  if (s.status === "abandoned" && !s.red_flag) return 4;
  return 2;
}

/**
 * Deterministic queue sort with final tiebreak on session.id:
 * 1. Unacknowledged red flags (including abandoned)
 * 2. Waiting (awaiting_doctor / acknowledged red flags / in_progress), longest-waiting first
 * 3. Signed (approved / exported), newest signed first
 * 4. Abandoned non-red-flag sessions
 */
export function sortQueue(
  sessions: PatientSession[],
  redFlagOrder: "newest_first" | "oldest_first" = RED_FLAG_ORDER
): PatientSession[] {
  return [...sessions].sort((a, b) => {
    const ba = queueBucket(a);
    const bb = queueBucket(b);
    if (ba !== bb) return ba - bb;

    if (ba === 1) {
      const ta = tsMs(a.red_flag_at || a.created_at);
      const tb = tsMs(b.red_flag_at || b.created_at);
      if (ta !== tb) return redFlagOrder === "newest_first" ? tb - ta : ta - tb;
    } else if (ba === 2) {
      const ta = tsMs(a.awaiting_since || a.created_at);
      const tb = tsMs(b.awaiting_since || b.created_at);
      if (ta !== tb) return ta - tb; // longest-waiting first
    } else if (ba === 3) {
      const ta = tsMs(a.approved_at || a.updated_at);
      const tb = tsMs(b.approved_at || b.updated_at);
      if (ta !== tb) return tb - ta; // newest signed first
    } else {
      const ta = tsMs(a.updated_at || a.created_at);
      const tb = tsMs(b.updated_at || b.created_at);
      if (ta !== tb) return tb - ta;
    }

    return a.id.localeCompare(b.id);
  });
}

/**
 * Apply an incoming session snapshot only if its version is strictly greater
 * than the local copy (or insert if new). Duplicates, out-of-order events,
 * and self-save echoes are no-ops.
 */
export function applyQueueEvent(
  sessions: PatientSession[],
  incoming: PatientSession
): PatientSession[] {
  const idx = sessions.findIndex((s) => s.id === incoming.id);
  if (idx === -1) {
    return [incoming, ...sessions];
  }
  const existing = sessions[idx];
  if (incoming.version <= existing.version) {
    return sessions;
  }
  const next = [...sessions];
  next[idx] = incoming;
  return next;
}

/**
 * Compute client-side sign blockers matching the server sign gate.
 * Verified, edited, and rejected OCR items do not block.
 */
export function signBlockers(session: PatientSession | null): SignBlockerItem[] {
  if (!session) return [];
  const blockers: SignBlockerItem[] = [];
  if (session.red_flag && !session.acknowledged_by) {
    const latestRule =
      [...(session.triage_audit_json || [])]
        .reverse()
        .find((e) => e.matched_rule_ids && e.matched_rule_ids.length > 0)?.matched_rule_ids?.[0] ||
      "RED_FLAG";
    blockers.push({
      type: "red_flag_unacknowledged",
      id: latestRule,
      label: `Unacknowledged Red Flag (${latestRule})`,
    });
  }
  for (const doc of session.ocr_json?.documents || []) {
    for (const med of doc.medications || []) {
      if (med.review_status === "pending") {
        blockers.push({
          type: "ocr_unverified",
          id: med.item_id || "",
          label: `Unverified medication: ${med.name || med.raw_text || med.item_id || "item"}`,
        });
      }
    }
    for (const kf of doc.key_findings || []) {
      if (kf.review_status === "pending") {
        blockers.push({
          type: "ocr_unverified",
          id: kf.item_id || "",
          label: `Unverified lab finding: ${kf.name || kf.item_id || "item"}`,
        });
      }
    }
  }
  return blockers;
}

function getSummaryField(s: StructuredSummary, path: string): string {
  if (path === "chief_complaint") return s.chief_complaint || "";
  if (path.startsWith("socrates.")) {
    const k = path.slice("socrates.".length) as keyof StructuredSummary["socrates"];
    return s.socrates?.[k] || "";
  }
  if (path.startsWith("ayurveda.other_pariksha_cues.")) {
    const k = path.slice("ayurveda.other_pariksha_cues.".length) as keyof StructuredSummary["ayurveda"]["other_pariksha_cues"];
    return s.ayurveda?.other_pariksha_cues?.[k] || "";
  }
  if (path.startsWith("ayurveda.")) {
    const k = path.slice("ayurveda.".length);
    if (k !== "other_pariksha_cues") {
      return (s.ayurveda as unknown as Record<string, string>)?.[k] || "";
    }
  }
  if (path === "past_history") return (s.past_history || []).join(", ");
  if (path === "allergies") return (s.allergies || []).join(", ");
  if (path === "current_medications") return (s.current_medications || []).join(", ");
  return "";
}

function setSummaryField(s: StructuredSummary, path: string, val: string): void {
  if (path === "chief_complaint") {
    s.chief_complaint = val;
    return;
  }
  if (path.startsWith("socrates.")) {
    const k = path.slice("socrates.".length) as keyof StructuredSummary["socrates"];
    s.socrates[k] = val;
    return;
  }
  if (path.startsWith("ayurveda.other_pariksha_cues.")) {
    const k = path.slice("ayurveda.other_pariksha_cues.".length) as keyof StructuredSummary["ayurveda"]["other_pariksha_cues"];
    s.ayurveda.other_pariksha_cues[k] = val;
    return;
  }
  if (path.startsWith("ayurveda.")) {
    const k = path.slice("ayurveda.".length);
    if (k !== "other_pariksha_cues") {
      (s.ayurveda as unknown as Record<string, string>)[k] = val;
    }
    return;
  }
  const listVal = val
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  if (path === "past_history") s.past_history = listVal;
  if (path === "allergies") s.allergies = listVal;
  if (path === "current_medications") s.current_medications = listVal;
}

const ALL_SUMMARY_PATHS: Array<{ path: string; label: string }> = [
  { path: "chief_complaint", label: "Chief Complaint" },
  { path: "socrates.site", label: "HPI Site" },
  { path: "socrates.onset", label: "HPI Onset" },
  { path: "socrates.character", label: "HPI Character" },
  { path: "socrates.radiation", label: "HPI Radiation" },
  { path: "socrates.associated", label: "HPI Associated" },
  { path: "socrates.timing", label: "HPI Timing" },
  { path: "socrates.factors", label: "HPI Factors" },
  { path: "socrates.severity", label: "HPI Severity" },
  { path: "ayurveda.prakriti_cues", label: "Ayurveda Prakriti" },
  { path: "ayurveda.agni", label: "Ayurveda Agni" },
  { path: "ayurveda.kostha", label: "Ayurveda Kostha" },
  { path: "ayurveda.nidra", label: "Ayurveda Nidra" },
  { path: "ayurveda.ahara", label: "Ayurveda Ahara" },
  { path: "ayurveda.satva", label: "Ayurveda Satva" },
  { path: "ayurveda.vikriti_notes", label: "Ayurveda Vikriti" },
  { path: "past_history", label: "Past History" },
  { path: "allergies", label: "Allergies" },
  { path: "current_medications", label: "Current Medications" },
];

/**
 * 3-way per-field conflict merge:
 * - Untouched locally: take server value.
 * - Changed only locally: keep local value.
 * - Changed on both sides to different values: keep local and emit conflict.
 */
export function mergeNoteConflicts(
  baseSummary: StructuredSummary,
  serverSummary: StructuredSummary,
  localSummary: StructuredSummary,
  dirtyPaths: Set<string>
): MergeNoteResult {
  const merged: StructuredSummary = JSON.parse(JSON.stringify(serverSummary));
  const conflicts: NoteFieldConflict[] = [];

  for (const { path, label } of ALL_SUMMARY_PATHS) {
    const baseVal = getSummaryField(baseSummary, path);
    const serverVal = getSummaryField(serverSummary, path);
    const localVal = getSummaryField(localSummary, path);

    if (!dirtyPaths.has(path)) {
      setSummaryField(merged, path, serverVal);
      continue;
    }

    if (serverVal === baseVal || serverVal === localVal) {
      // Only changed locally (or both made identical change)
      setSummaryField(merged, path, localVal);
    } else {
      // Changed on both sides to different values
      setSummaryField(merged, path, localVal);
      conflicts.push({
        fieldPath: path,
        label,
        serverValue: serverVal,
        localValue: localVal,
      });
    }
  }

  return { merged, conflicts };
}

// --- Phase B.3: Lab Trends ---

export interface LabTrendItem {
  key: string;
  label: string;
  unit: string;
  mixedUnits: boolean;
  firstValue: number | null;
  lastValue: number | null;
  deltaText: string;
  dateRange: string;
  pointCount: number;
}

export interface LabTrendsResult {
  trends: LabTrendItem[];
  unverifiedCount: number;
}

const LAB_ALIAS_TABLE: Record<string, string> = {
  hb: "Hemoglobin",
  haemoglobin: "Hemoglobin",
  hemoglobin: "Hemoglobin",
  hba1c: "HbA1c",
  "glycosylated hemoglobin": "HbA1c",
  "glycated hemoglobin": "HbA1c",
  fbs: "Fasting Blood Sugar",
  "fasting blood sugar": "Fasting Blood Sugar",
  "fasting glucose": "Fasting Blood Sugar",
  ppbs: "Postprandial Blood Sugar",
  "postprandial blood sugar": "Postprandial Blood Sugar",
  rbs: "Random Blood Sugar",
  "random blood sugar": "Random Blood Sugar",
  tsh: "TSH",
  "thyroid stimulating hormone": "TSH",
  creatinine: "Creatinine",
  "serum creatinine": "Creatinine",
  urea: "Blood Urea",
  "blood urea": "Blood Urea",
  bun: "BUN",
  cholesterol: "Total Cholesterol",
  "total cholesterol": "Total Cholesterol",
  ldl: "LDL Cholesterol",
  hdl: "HDL Cholesterol",
  triglycerides: "Triglycerides",
  alt: "ALT (SGPT)",
  sgpt: "ALT (SGPT)",
  ast: "AST (SGOT)",
  sgot: "AST (SGOT)",
  platelets: "Platelet Count",
  "platelet count": "Platelet Count",
};

function normalizeLabName(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/\s+/g, " ");
  return LAB_ALIAS_TABLE[cleaned] || raw.trim();
}

export function computeLabTrends(
  documents: Array<{
    date?: string | null;
    key_findings?: Array<{
      name?: string | null;
      value?: string | null;
      unit?: string | null;
      review_status?: string | null;
      collected_at?: string | null;
      date_unknown?: boolean | null;
    }>;
  }>
): LabTrendsResult {
  let unverifiedCount = 0;

  interface Point {
    label: string;
    value: number;
    unit: string;
    collectedAt: string;
  }

  const groups = new Map<string, Point[]>();

  for (const doc of documents || []) {
    for (const kf of doc.key_findings || []) {
      const status = kf.review_status || "pending";
      if (status === "pending") {
        unverifiedCount += 1;
        continue;
      }
      if (status !== "verified" && status !== "edited") {
        continue;
      }
      if (kf.date_unknown || !kf.collected_at) continue;
      const rawVal = (kf.value || "").trim();
      if (!rawVal || rawVal.startsWith("<") || rawVal.startsWith(">")) continue;
      const num = Number(rawVal);
      if (!Number.isFinite(num)) continue;
      const rawName = (kf.name || "").trim();
      if (!rawName) continue;

      const canonical = normalizeLabName(rawName);
      const key = canonical.toLowerCase();
      const unit = (kf.unit || "").trim();
      const list = groups.get(key) || [];
      list.push({ label: canonical, value: num, unit, collectedAt: kf.collected_at });
      groups.set(key, list);
    }
  }

  const trends: LabTrendItem[] = [];
  for (const [key, pts] of groups.entries()) {
    const distinctDates = new Set(pts.map((p) => p.collectedAt));
    if (distinctDates.size < 2) continue;

    pts.sort((a, b) => a.collectedAt.localeCompare(b.collectedAt));
    const units = new Set(pts.map((p) => p.unit.toLowerCase()));
    const first = pts[0];
    const last = pts[pts.length - 1];
    const dateRange = `${first.collectedAt} → ${last.collectedAt}`;

    if (units.size > 1) {
      trends.push({
        key,
        label: first.label,
        unit: "",
        mixedUnits: true,
        firstValue: null,
        lastValue: null,
        deltaText: `${first.label}: units differ`,
        dateRange,
        pointCount: pts.length,
      });
      continue;
    }

    const diff = Number((last.value - first.value).toFixed(2));
    const arrow = diff > 0 ? "↑" : diff < 0 ? "↓" : "→";
    const sign = diff > 0 ? "+" : "";
    const unitSuffix = first.unit ? (first.unit === "%" ? "%" : ` ${first.unit}`) : "";
    const deltaText = `${first.label}: ${first.value}${unitSuffix} → ${last.value}${unitSuffix} (${sign}${diff} ${arrow})`;

    trends.push({
      key,
      label: first.label,
      unit: first.unit,
      mixedUnits: false,
      firstValue: first.value,
      lastValue: last.value,
      deltaText,
      dateRange,
      pointCount: pts.length,
    });
  }

  return { trends, unverifiedCount };
}
