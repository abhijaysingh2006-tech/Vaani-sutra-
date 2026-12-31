import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

function loadTs(entryPoint) {
  const built = esbuild.buildSync({
    entryPoints: [entryPoint],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
  });
  const mod = { exports: {} };
  const fn = new Function("exports", "require", "module", built.outputFiles[0].text);
  fn(mod.exports, () => ({}), mod);
  return mod.exports;
}

const { sortQueue, applyQueueEvent, mergeNoteConflicts, signBlockers, computeLabTrends } = loadTs(
  "src/utils/doctorQueue.ts"
);
const { createQueueConnectionMachine, SSE_STALE_MS } = loadTs("src/utils/doctorStream.ts");
const { formatDoctorHeaderSubline } = loadTs("src/utils/doctorFormat.ts");

function makeSession(overrides = {}) {
  return {
    id: "s-1",
    token: "P-1001",
    language: "en",
    mode: "Integrated",
    status: "awaiting_doctor",
    red_flag: false,
    red_flag_reason: null,
    summary_json: {
      chief_complaint: "Fever",
      socrates: { site: "", onset: "", character: "", radiation: "", associated: "", timing: "", factors: "", severity: "" },
      ayurveda: {
        prakriti_cues: "",
        agni: "",
        kostha: "",
        nidra: "",
        ahara: "",
        satva: "",
        vikriti_notes: "",
        other_pariksha_cues: { sara: "", samhanana: "", pramana: "", satmya: "", ahara_shakti: "", vyayama_shakti: "", vaya: "" },
      },
      past_history: [],
      allergies: [],
      current_medications: [],
    },
    ocr_json: { documents: [] },
    history_json: [],
    provenance_json: {},
    unresolved_json: [],
    triage_audit_json: [],
    patient_confirmation: null,
    patient_confirmation_at: null,
    correction_used: false,
    acknowledged_by: null,
    acknowledged_at: null,
    consent_version: null,
    consent_at: null,
    version: 1,
    created_at: "2026-12-18T10:00:00Z",
    updated_at: "2026-12-18T10:00:00Z",
    approved_by: null,
    approved_at: null,
    turn_count: 2,
    content_hash: null,
    fhir_bundle_id: null,
    ...overrides,
  };
}

// 1. sortQueue deterministic ordering + id tiebreak
{
  const rfNew = makeSession({ id: "rf-new", red_flag: true, red_flag_at: "2026-12-18T10:10:00Z", status: "abandoned" });
  const rfOld = makeSession({ id: "rf-old", red_flag: true, red_flag_at: "2026-12-18T10:05:00Z" });
  const waitOld = makeSession({ id: "w-old", awaiting_since: "2026-12-18T10:01:00Z" });
  const rfAcked = makeSession({ id: "rf-ack", red_flag: true, acknowledged_by: "Dr. A", awaiting_since: "2026-12-18T10:02:00Z" });
  const signed = makeSession({ id: "sig-1", status: "approved", approved_at: "2026-12-18T10:15:00Z" });
  const abandoned = makeSession({ id: "ab-1", status: "abandoned", red_flag: false });

  const sorted = sortQueue([abandoned, signed, rfAcked, waitOld, rfOld, rfNew]);
  assert.deepEqual(
    sorted.map((s) => s.id),
    ["rf-new", "rf-old", "w-old", "rf-ack", "sig-1", "ab-1"]
  );
}

// 2. applyQueueEvent ignores stale/equal version echoes
{
  const s1 = makeSession({ id: "a", version: 3 });
  const stale = makeSession({ id: "a", version: 2 });
  const same = makeSession({ id: "a", version: 3 });
  const newer = makeSession({ id: "a", version: 4 });
  assert.equal(applyQueueEvent([s1], stale)[0].version, 3);
  assert.equal(applyQueueEvent([s1], same)[0].version, 3);
  assert.equal(applyQueueEvent([s1], newer)[0].version, 4);
}

// 3. mergeNoteConflicts 3-way merge
{
  const base = makeSession().summary_json;
  const server = structuredClone(base);
  server.socrates.onset = "2 days ago";
  server.chief_complaint = "Server complaint";

  const local = structuredClone(base);
  local.chief_complaint = "Doctor complaint";
  local.socrates.site = "Head";

  const { merged, conflicts } = mergeNoteConflicts(
    base,
    server,
    local,
    new Set(["chief_complaint", "socrates.site"])
  );
  assert.equal(merged.socrates.onset, "2 days ago"); // untouched locally -> server
  assert.equal(merged.socrates.site, "Head"); // local only -> kept
  assert.equal(conflicts.length, 1); // both changed chief_complaint
  assert.equal(conflicts[0].fieldPath, "chief_complaint");
}

// 4. signBlockers
{
  const s = makeSession({
    red_flag: true,
    ocr_json: {
      documents: [
        {
          date: "2026-10-01",
          type: "Rx",
          doctor_or_lab: null,
          legibility: "high",
          medications: [
            { item_id: "m1", name: "A", review_status: "pending", confidence: 0.9 },
            { item_id: "m2", name: "B", review_status: "rejected", confidence: 0.5 },
            { item_id: "m3", name: "C", review_status: "verified", confidence: 0.9 },
          ],
          key_findings: [],
        },
      ],
    },
  });
  const blk = signBlockers(s);
  assert.equal(blk.length, 2);
  assert.equal(blk[0].type, "red_flag_unacknowledged");
  assert.equal(blk[1].id, "m1");
}

// 5. Connection state machine with fake adapter + fake timers
{
  let fakeNow = 1000;
  let nextId = 1;
  const timers = new Map();
  let callbacks = null;
  let snapshots = 0;
  let unauthCount = 0;
  const statuses = [];

  const fakeAdapter = {
    open(cb) {
      callbacks = cb;
    },
    close() {
      callbacks = null;
    },
  };

  const machine = createQueueConnectionMachine({
    adapter: fakeAdapter,
    fetchSnapshot: async () => {
      snapshots += 1;
    },
    onStatusChange: (st) => statuses.push(st),
    onUnauthorized: () => {
      unauthCount += 1;
    },
    now: () => fakeNow,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, at: fakeNow + ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    random: () => 0,
  });

  const advanceBy = (ms) => {
    fakeNow += ms;
    for (const [id, t] of [...timers.entries()]) {
      if (t.at <= fakeNow) {
        timers.delete(id);
        t.fn();
      }
    }
  };

  machine.start();
  assert.equal(machine.getStatus(), "Reconnecting");
  callbacks.onOpen();
  assert.equal(machine.getStatus(), "Live");
  assert.ok(snapshots >= 2);

  // Stale heartbeat triggers Reconnecting -> 3 errors -> Polling
  advanceBy(SSE_STALE_MS + 10);
  assert.equal(machine.getStatus(), "Reconnecting");
  advanceBy(2500);
  callbacks?.onError();
  advanceBy(4500);
  callbacks?.onError();
  assert.equal(machine.getStatus(), "Polling");

  // Reconnect recovers to Live
  advanceBy(9000);
  callbacks?.onOpen();
  assert.equal(machine.getStatus(), "Live");

  // 401 stops everything
  callbacks?.onError(401);
  assert.equal(unauthCount, 1);
  machine.stop();
}

// 6. formatDoctorHeaderSubline
{
  const sub = formatDoctorHeaderSubline({
    patient_age: "31-45",
    patient_gender: "female",
    doctor_preference: "any",
    language: "kn",
    mode: "Ayurveda",
    updated_at: "2026-12-18T10:36:00Z",
    created_at: "2026-12-18T10:30:00Z",
  });
  assert.ok(sub.startsWith("31-45y · Female · KN · Ayurveda · Updated "));
  assert.ok(!sub.includes("Prefers:"));
}

// 7. computeLabTrends
{
  const res = computeLabTrends([
    {
      key_findings: [
        { name: "HbA1c", value: "6.8", unit: "%", review_status: "verified", collected_at: "2025-01-10", date_unknown: false },
        { name: "Glycosylated hemoglobin", value: "7.4", unit: "%", review_status: "edited", collected_at: "2025-04-10", date_unknown: false },
        { name: "HbA1c", value: "9.0", unit: "%", review_status: "pending", collected_at: "2025-05-01", date_unknown: false },
        { name: "Hemoglobin", value: "12.0", unit: "g/dL", review_status: "verified", collected_at: "2025-01-10", date_unknown: false },
        { name: "Hb", value: "130", unit: "g/L", review_status: "verified", collected_at: "2025-04-10", date_unknown: false },
        { name: "TSH", value: "<0.05", unit: "mIU/L", review_status: "verified", collected_at: "2025-01-10", date_unknown: false },
        { name: "TSH", value: "1.2", unit: "mIU/L", review_status: "verified", collected_at: "2025-04-10", date_unknown: false },
        { name: "Creatinine", value: "0.9", unit: "mg/dL", review_status: "verified", collected_at: null, date_unknown: true },
        { name: "Creatinine", value: "1.1", unit: "mg/dL", review_status: "verified", collected_at: "2025-04-10", date_unknown: false },
      ],
    },
  ]);
  assert.equal(res.unverifiedCount, 1);
  const hba1c = res.trends.find((t) => t.label === "HbA1c");
  assert.ok(hba1c);
  assert.equal(hba1c.deltaText, "HbA1c: 6.8% → 7.4% (+0.6 ↑)");
  assert.equal(hba1c.dateRange, "2025-01-10 → 2025-04-10");

  const hb = res.trends.find((t) => t.label === "Hemoglobin");
  assert.ok(hb);
  assert.equal(hb.mixedUnits, true);
  assert.equal(hb.deltaText, "Hemoglobin: units differ");

  assert.equal(res.trends.find((t) => t.label === "TSH"), undefined);
  assert.equal(res.trends.find((t) => t.label === "Creatinine"), undefined);
}

// 8. i18n completeness across all 6 languages
{
  const here = dirname(fileURLToPath(import.meta.url));
  const en = JSON.parse(readFileSync(resolve(here, "../src/i18n/en.json"), "utf-8"));
  const enKeys = Object.keys(en).sort();
  for (const lang of ["hi", "kn", "ta", "te", "mr"]) {
    const obj = JSON.parse(readFileSync(resolve(here, `../src/i18n/${lang}.json`), "utf-8"));
    const missing = enKeys.filter((k) => !(k in obj) || !String(obj[k]).trim());
    assert.deepEqual(missing, [], `Missing i18n keys in ${lang}.json: ${missing.join(", ")}`);
  }
}

console.log("All 8 doctor workstation & i18n unit test suites passed!");
