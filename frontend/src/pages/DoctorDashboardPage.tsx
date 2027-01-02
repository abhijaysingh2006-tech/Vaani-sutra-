import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Cross,
  Download,
  Edit3,
  Lock,
  LogOut,
  Menu,
  PanelRightOpen,
  Plus,
  RefreshCw,
  ShieldAlert,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { ApiError, api, apiUrl } from "../api";
import { ProvenanceBadge } from "../components/ProvenanceBadge";
import { formatDoctorHeaderSubline } from "../utils/doctorFormat";
import {
  applyQueueEvent,
  computeLabTrends,
  mergeNoteConflicts,
  signBlockers,
  sortQueue,
  type NoteFieldConflict,
} from "../utils/doctorQueue";
import {
  createBrowserEventSourceAdapter,
  createQueueConnectionMachine,
  type ConnectionStatus,
} from "../utils/doctorStream";
import type {
  MedicationFhirStatus,
  OcrKeyFinding,
  OcrMedication,
  PatientSession,
  ProvenanceFieldEntry,
  StructuredSummary,
} from "../types";

type EditCardId = "chief" | "socrates" | "ayurveda" | "history" | null;

// Clinician-reviewable vital warning thresholds (amber) and red-flag thresholds (crimson)
const VITAL_SPO2_RED_BELOW = 92;
const VITAL_SPO2_AMBER_MAX = 94;
const VITAL_TEMP_RED_AT = 40.0;
const VITAL_TEMP_AMBER_MIN = 38.0;
const VITAL_BP_SYS_RED_AT = 180;
const VITAL_BP_SYS_AMBER_MIN = 140;
const VITAL_BP_DIA_RED_AT = 120;
const VITAL_BP_DIA_AMBER_MIN = 90;
const VITAL_PULSE_RED_AT = 130;
const VITAL_PULSE_AMBER_HIGH = 100;
const VITAL_PULSE_AMBER_LOW = 50;

function isAdultAgeClient(patientAge: string | null | undefined): boolean {
  if (!patientAge) return false;
  const v = patientAge.trim();
  if (v === "18-30" || v === "31-45" || v === "46-60" || v === "61+") return true;
  if (/^\d+$/.test(v)) return Number(v) >= 18;
  return false;
}

function formatWaitShort(isoStart: string | null | undefined, nowMs: number): string {
  if (!isoStart) return "—";
  const diffMin = Math.max(0, Math.floor((nowMs - new Date(isoStart).getTime()) / 60000));
  if (diffMin < 60) return `${diffMin}m`;
  const hrs = Math.floor(diffMin / 60);
  const rem = diffMin % 60;
  return `${hrs}h ${String(rem).padStart(2, "0")}m`;
}

function formatListDisplay(items: string[]): string {
  if (items.length === 1 && items[0] === "NONE_REPORTED") return "None reported";
  return items.length ? items.join(", ") : "—";
}

function statusDisplayLabel(status: PatientSession["status"]): string {
  switch (status) {
    case "awaiting_doctor":
      return "Awaiting";
    case "in_progress":
      return "In progress";
    case "approved":
      return "Approved";
    case "exported":
      return "Exported";
    case "abandoned":
      return "Abandoned";
  }
}

function playAlertChime() {
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = 660;
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.26);
    osc.onended = () => void ctx.close().catch(() => {});
  } catch {
    // ignore audio errors
  }
}

export const DoctorDashboardPage: React.FC = () => {
  const brandName = (import.meta.env.VITE_BRAND_NAME as string | undefined)?.trim() || "Vaani Sutra";

  // Auth & Idle Lock & Server Config
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [doctorName, setDoctorName] = useState("");
  const [doctorHprId, setDoctorHprId] = useState("");
  const [loginDoctorName, setLoginDoctorName] = useState("");
  const [loginHprId, setLoginHprId] = useState("");
  const [requireSignerName, setRequireSignerName] = useState(false);
  const [signDialogOpen, setSignDialogOpen] = useState(false);
  const [signDialogName, setSignDialogName] = useState("");
  const [signDialogHpr, setSignDialogHpr] = useState("");
  const [signDialogErr, setSignDialogErr] = useState<string | null>(null);
  const [accessCode, setAccessCode] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [idleLockMinutes, setIdleLockMinutes] = useState<number>(10);
  const [allowSampleData, setAllowSampleData] = useState<boolean>(false);
  const [demoMode, setDemoMode] = useState<boolean>(false);
  const [isLocked, setIsLocked] = useState(false);
  const [unlockCode, setUnlockCode] = useState("");
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [reloginOpen, setReloginOpen] = useState(false);
  const [reloginCode, setReloginCode] = useState("");
  const [reloginErr, setReloginErr] = useState<string | null>(null);
  const lastActivityRef = useRef<number>(Date.now());

  // Connection & Queue
  const [sessions, setSessions] = useState<PatientSession[]>([]);
  const [queueLoaded, setQueueLoaded] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [connStatus, setConnStatus] = useState<ConnectionStatus>("Reconnecting");
  const [queueSearch, setQueueSearch] = useState("");
  const [queueTab, setQueueTab] = useState<"all" | "red_flag" | "awaiting" | "signed">("all");
  const [nowMs, setNowMs] = useState<number>(Date.now());
  const serverClockOffsetRef = useRef<number>(0);
  const connMachineRef = useRef<ReturnType<typeof createQueueConnectionMachine> | null>(null);

  // Per-session mutation queue & version tracking (prevents self-inflicted 409s)
  const mutationQueueRef = useRef<Map<string, Promise<unknown>>>(new Map());
  const latestVersionRef = useRef<Map<string, number>>(new Map());
  const interruptedSaveRef = useRef<(() => Promise<void>) | null>(null);

  // Drawers for <1280px and <1024px
  const [queueDrawerOpen, setQueueDrawerOpen] = useState(false);
  const [railDrawerOpen, setRailDrawerOpen] = useState(false);

  // Red-flag toast & announcement & chime
  const [redFlagAnnouncement, setRedFlagAnnouncement] = useState("");
  const [redFlagToast, setRedFlagToast] = useState<string | null>(null);
  const [flashedId, setFlashedId] = useState<string | null>(null);
  const seenRedFlagsRef = useRef<Set<string>>(new Set());
  const initialLoadDoneRef = useRef<boolean>(false);
  const [chimeEnabled, setChimeEnabled] = useState<boolean>(false);

  // Per-card editing, dirty tracking, IME composition & 409 conflict merge
  const [editingCard, setEditingCard] = useState<EditCardId>(null);
  const [baseSummary, setBaseSummary] = useState<StructuredSummary | null>(null);
  const [draftSummary, setDraftSummary] = useState<StructuredSummary | null>(null);
  const [dirtyFields, setDirtyFields] = useState<Set<string>>(new Set());
  const [fieldConflicts, setFieldConflicts] = useState<NoteFieldConflict[]>([]);
  const [pendingSwitchId, setPendingSwitchId] = useState<string | null>(null);
  const isComposingRef = useRef<boolean>(false);
  const [conflictDiffs, setConflictDiffs] = useState<Array<{ field: string; yours: string; server: string }> | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState(false);

  // Sign dialogs
  const [confirmPendingOpen, setConfirmPendingOpen] = useState(false);
  const [confirmAckSignOpen, setConfirmAckSignOpen] = useState(false);

  // OCR Inline Edit & Rejected Collapse
  const [editingOcrId, setEditingOcrId] = useState<string | null>(null);
  const [ocrEditDraft, setOcrEditDraft] = useState<Record<string, string>>({});
  const [ocrMedStatusDraft, setOcrMedStatusDraft] = useState<MedicationFhirStatus>("unknown");
  const [showRejected, setShowRejected] = useState(false);
  const timelineRef = useRef<HTMLDivElement | null>(null);

  // FHIR Export Modal
  const [isPublicFhir, setIsPublicFhir] = useState(true);
  const [isTrustedFhirHost, setIsTrustedFhirHost] = useState(false);
  const [includeAbha, setIncludeAbha] = useState(false);
  const [fhirModalOpen, setFhirModalOpen] = useState(false);
  const [confirmSandbox, setConfirmSandbox] = useState(false);
  const [fhirResult, setFhirResult] = useState<{
    ok: boolean;
    dry_run?: boolean;
    include_abha_applied?: boolean;
    bundle_id?: string;
    resource_locations?: string[];
    validated?: boolean;
    ocr_items_excluded?: { pending: number; rejected: number };
    bundle?: Record<string, unknown>;
    document_bundle?: Record<string, unknown>;
    error?: string;
    operation_outcome?: unknown;
  } | null>(null);
  const fhirTriggerRef = useRef<HTMLButtonElement | null>(null);

  // Ayush Dual Coding & ABHA Address
  const [codebookStatus, setCodebookStatus] = useState<{
    loaded: boolean;
    codebook_version: string | null;
    entry_count: number;
    entries_with_tm2: number;
  } | null>(null);
  const [codeQuery, setCodeQuery] = useState("");
  const [codeOptions, setCodeOptions] = useState<
    Array<{
      namaste_code: string;
      namaste_term_sa: string;
      namaste_term_devanagari?: string | null;
      namaste_term_en?: string | null;
      definition_short?: string | null;
      tm2_code?: string | null;
      tm2_title?: string | null;
    }>
  >([]);
  const [codeDropdownOpen, setCodeDropdownOpen] = useState(false);
  const [codeHighlightIdx, setCodeHighlightIdx] = useState(0);
  const [abhaDraft, setAbhaDraft] = useState("");
  const [abhaErr, setAbhaErr] = useState<string | null>(null);

  // OPD Vitals & Lab Trends
  const [vitalSys, setVitalSys] = useState("");
  const [vitalDia, setVitalDia] = useState("");
  const [vitalSpo2, setVitalSpo2] = useState("");
  const [vitalPulse, setVitalPulse] = useState("");
  const [vitalTempInput, setVitalTempInput] = useState("");
  const [vitalTempUnit, setVitalTempUnit] = useState<"C" | "F">("C");
  const [vitalsErr, setVitalsErr] = useState<string | null>(null);
  const [showAllTrends, setShowAllTrends] = useState(false);

  // Shared 30-second interval for wait timers (never re-sorts)
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now() + serverClockOffsetRef.current), 30_000);
    return () => window.clearInterval(id);
  }, []);

  // beforeunload guard while dirty edits exist
  useEffect(() => {
    if (dirtyFields.size === 0) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirtyFields.size]);

  // Load chime preference per doctor
  useEffect(() => {
    if (!doctorName) return;
    try {
      setChimeEnabled(localStorage.getItem(`vs_chime_${doctorName}`) === "true");
    } catch {
      // ignore
    }
  }, [doctorName]);

  const toggleChime = () => {
    const next = !chimeEnabled;
    setChimeEnabled(next);
    if (doctorName) {
      try {
        localStorage.setItem(`vs_chime_${doctorName}`, next ? "true" : "false");
      } catch {
        // ignore
      }
    }
  };

  // Auth & health check
  useEffect(() => {
    void api
      .doctorAuthMe()
      .then((r) => {
        setAuthenticated(r.authenticated);
        if (r.doctor_name) setDoctorName(r.doctor_name);
        if (r.hpr_id) setDoctorHprId(r.hpr_id);
        setRequireSignerName(Boolean(r.require_signer_name));
        if (r.idle_lock_minutes) setIdleLockMinutes(r.idle_lock_minutes);
        setAllowSampleData(Boolean(r.allow_sample_data));
        setDemoMode(Boolean(r.demo_mode));
        if (typeof r.is_public_fhir === "boolean") setIsPublicFhir(r.is_public_fhir);
        if (typeof r.is_trusted_fhir_host === "boolean") setIsTrustedFhirHost(r.is_trusted_fhir_host);
      })
      .catch(() => setAuthenticated(false));
    void api
      .health()
      .then((h) => {
        setIsPublicFhir(h.integrations.is_public_fhir);
        setDemoMode(h.integrations.demo_mode);
      })
      .catch(() => {});
  }, []);

  // Idle lock tracking
  useEffect(() => {
    if (!authenticated || isLocked) return;
    const markActive = () => {
      lastActivityRef.current = Date.now();
    };
    window.addEventListener("mousemove", markActive);
    window.addEventListener("keydown", markActive);
    window.addEventListener("touchstart", markActive);
    const id = window.setInterval(() => {
      if (Date.now() - lastActivityRef.current >= idleLockMinutes * 60_000) {
        setIsLocked(true);
      }
    }, 5000);
    return () => {
      window.removeEventListener("mousemove", markActive);
      window.removeEventListener("keydown", markActive);
      window.removeEventListener("touchstart", markActive);
      window.clearInterval(id);
    };
  }, [authenticated, isLocked, idleLockMinutes]);

  const fetchSessions = useCallback(async () => {
    const { sessions: raw, serverTimeMs } = await api.listSessionsWithClock();
    if (serverTimeMs !== null) {
      serverClockOffsetRef.current = serverTimeMs - Date.now();
      setNowMs(Date.now() + serverClockOffsetRef.current);
    }
    for (const s of raw) {
      const cur = latestVersionRef.current.get(s.id) ?? 0;
      if (s.version > cur) latestVersionRef.current.set(s.id, s.version);
    }
    const sorted = sortQueue(raw);
    setSessions(sorted);
    setQueueLoaded(true);

    // Detect newly arrived unacknowledged red flags
    for (const s of sorted) {
      if (s.red_flag && !s.acknowledged_by && !seenRedFlagsRef.current.has(s.id)) {
        seenRedFlagsRef.current.add(s.id);
        if (initialLoadDoneRef.current) {
          setRedFlagAnnouncement(`New red flag: ${s.token}`);
          setRedFlagToast(`New red flag: ${s.token}`);
          setFlashedId(s.id);
          window.setTimeout(() => setFlashedId((cur) => (cur === s.id ? null : cur)), 3000);
          if (chimeEnabled && !s.is_sample) {
            playAlertChime();
          }
        }
      }
    }
    initialLoadDoneRef.current = true;

    // Selection stability: never steal focus if selectedId still exists
    setSelectedId((prev) => {
      if (prev && sorted.some((s) => s.id === prev)) return prev;
      return sorted[0]?.id ?? null;
    });
  }, [chimeEnabled]);

  // Connection state machine (SSE + exponential backoff + 3s polling fallback)
  useEffect(() => {
    if (!authenticated) return;
    const adapter = createBrowserEventSourceAdapter(apiUrl("/api/sessions/stream"));
    const machine = createQueueConnectionMachine({
      adapter,
      fetchSnapshot: fetchSessions,
      onStatusChange: setConnStatus,
      onServerTime: (iso) => {
        const ms = new Date(iso).getTime();
        if (!Number.isNaN(ms)) {
          serverClockOffsetRef.current = ms - Date.now();
        }
      },
      onUnauthorized: () => {
        setReloginOpen(true);
      },
    });
    connMachineRef.current = machine;
    machine.start();
    return () => {
      machine.stop();
      connMachineRef.current = null;
    };
  }, [authenticated, fetchSessions]);

  const unackRedFlagCount = useMemo(
    () => sessions.filter((s) => s.red_flag && !s.acknowledged_by && s.status !== "approved" && s.status !== "exported").length,
    [sessions]
  );

  // Prefix tab title with (n) RED FLAG while any are unacknowledged (no PHI)
  useEffect(() => {
    const baseTitle = `${brandName} — Clinical Workstation`;
    document.title = unackRedFlagCount > 0 ? `(${unackRedFlagCount}) RED FLAG — ${baseTitle}` : baseTitle;
    return () => {
      document.title = baseTitle;
    };
  }, [unackRedFlagCount, brandName]);

  const filteredSessions = useMemo(() => {
    const q = queueSearch.trim().toLowerCase();
    return sessions.filter((s) => {
      const isSigned = s.status === "approved" || s.status === "exported";
      const isAbandonedNonRf = s.status === "abandoned" && !s.red_flag;
      if (queueTab === "red_flag" && !s.red_flag) return false;
      if (queueTab === "awaiting" && (s.status !== "awaiting_doctor" && !(s.red_flag && s.acknowledged_by && !isSigned))) return false;
      if (queueTab === "signed" && !isSigned) return false;
      if (queueTab !== "all" && isAbandonedNonRf) return false;
      if (!q) return true;
      return (
        s.token.toLowerCase().includes(q) ||
        s.summary_json.chief_complaint.toLowerCase().includes(q) ||
        s.summary_json.socrates.site.toLowerCase().includes(q)
      );
    });
  }, [sessions, queueSearch, queueTab]);

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === selectedId) ?? null,
    [sessions, selectedId]
  );

  // Sync draftSummary ONLY when not editing & no dirty fields & not IME-composing
  useEffect(() => {
    if (selectedSession && editingCard === null && dirtyFields.size === 0 && !isComposingRef.current) {
      setDraftSummary(structuredClone(selectedSession.summary_json));
      setBaseSummary(structuredClone(selectedSession.summary_json));
    }
    if (!selectedSession) {
      setDraftSummary(null);
      setBaseSummary(null);
    }
  }, [selectedSession, editingCard, dirtyFields.size]);

  const completeSwitchSession = (id: string) => {
    setSelectedId(id);
    setEditingCard(null);
    setDirtyFields(new Set());
    setFieldConflicts([]);
    setConflictDiffs(null);
    setActionMsg(null);
    setActionErr(null);
    setEditingOcrId(null);
    setConfirmPendingOpen(false);
    setConfirmAckSignOpen(false);
    setQueueDrawerOpen(false);
    setPendingSwitchId(null);
  };

  const handleSelectSession = (id: string) => {
    if (id === selectedId) return;
    if (dirtyFields.size > 0 || editingCard !== null) {
      setPendingSwitchId(id);
      return;
    }
    completeSwitchSession(id);
  };

  const handleQueueKeyDown = (e: React.KeyboardEvent, idx: number) => {
    if (e.key === "ArrowDown" && idx < filteredSessions.length - 1) {
      e.preventDefault();
      handleSelectSession(filteredSessions[idx + 1].id);
    } else if (e.key === "ArrowUp" && idx > 0) {
      e.preventDefault();
      handleSelectSession(filteredSessions[idx - 1].id);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    try {
      const res = await api.doctorLogin(loginDoctorName.trim() || undefined, accessCode, loginHprId.trim() || undefined);
      setAuthenticated(true);
      setDoctorName(res.doctor_name || "");
      setDoctorHprId(res.hpr_id || "");
      setAccessCode("");
      lastActivityRef.current = Date.now();
      const me = await api.doctorAuthMe();
      if (me.idle_lock_minutes) setIdleLockMinutes(me.idle_lock_minutes);
      setRequireSignerName(Boolean(me.require_signer_name));
      setAllowSampleData(Boolean(me.allow_sample_data));
      setDemoMode(Boolean(me.demo_mode));
      if (typeof me.is_public_fhir === "boolean") setIsPublicFhir(me.is_public_fhir);
      if (typeof me.is_trusted_fhir_host === "boolean") setIsTrustedFhirHost(me.is_trusted_fhir_host);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Invalid credentials");
    }
  };

  const handleRelogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setReloginErr(null);
    try {
      await api.doctorLogin(doctorName || loginDoctorName.trim() || undefined, reloginCode, doctorHprId || undefined);
      setReloginCode("");
      setReloginOpen(false);
      connMachineRef.current?.start();
      const pending = interruptedSaveRef.current;
      interruptedSaveRef.current = null;
      if (pending) {
        await pending();
      }
    } catch (err) {
      setReloginErr(err instanceof Error ? err.message : "Invalid access code");
    }
  };

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    setUnlockError(null);
    try {
      await api.doctorLogin(doctorName || undefined, unlockCode, doctorHprId || undefined);
      setUnlockCode("");
      setIsLocked(false);
      lastActivityRef.current = Date.now();
    } catch (err) {
      setUnlockError(err instanceof Error ? err.message : "Invalid access code");
    }
  };

  const handleLogout = async () => {
    if (editingCard !== null) {
      if (!window.confirm("You have unsaved edits. Sign out anyway?")) return;
    }
    await api.doctorLogout();
    setAuthenticated(false);
    setDoctorName("");
    setSessions([]);
    setSelectedId(null);
    setEditingCard(null);
  };

  const handleLoadSample = async () => {
    setBusyAction(true);
    setActionErr(null);
    try {
      const created = await api.loadSamplePatient();
      await fetchSessions();
      if (dirtyFields.size === 0 && editingCard === null) {
        completeSwitchSession(created.id);
      }
      setActionMsg(`Loaded sample patient ${created.token}.`);
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : "Failed to load sample");
    } finally {
      setBusyAction(false);
    }
  };

  // Per-session serialized mutation queue (prevents self-inflicted 409s)
  const enqueueSessionMutation = useCallback(
    <T,>(sessionId: string, op: (ver: number) => Promise<T>): Promise<T> => {
      const prev = mutationQueueRef.current.get(sessionId) ?? Promise.resolve();
      const next = prev.catch(() => undefined).then(async () => {
        const curVer = latestVersionRef.current.get(sessionId) ?? 1;
        const result = await op(curVer);
        if (result && typeof result === "object" && "version" in result) {
          const updated = result as unknown as PatientSession;
          latestVersionRef.current.set(sessionId, updated.version);
          setSessions((list) => sortQueue(applyQueueEvent(list, updated)));
        }
        return result;
      });
      mutationQueueRef.current.set(sessionId, next);
      return next;
    },
    []
  );

  const handleSaveCard = async (overrideSummary?: StructuredSummary): Promise<boolean> => {
    if (!selectedSession) return false;
    const toSave = overrideSummary ?? draftSummary;
    if (!toSave) return false;
    const sid = selectedSession.id;
    setBusyAction(true);
    setActionErr(null);
    setActionMsg(null);
    setConflictDiffs(null);
    try {
      const updated = await enqueueSessionMutation(sid, (ver) =>
        api.patchSession(sid, ver, { summary_json: toSave })
      );
      setBaseSummary(structuredClone(updated.summary_json));
      setDraftSummary(structuredClone(updated.summary_json));
      setDirtyFields(new Set());
      setFieldConflicts([]);
      setEditingCard(null);
      setActionMsg("Saved clinical note.");
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        connMachineRef.current?.stop();
        interruptedSaveRef.current = async () => {
          await handleSaveCard(toSave);
        };
        setReloginOpen(true);
        return false;
      }
      if (err instanceof ApiError && err.status === 409 && err.code === "version_conflict" && err.latest) {
        const latest = err.latest;
        latestVersionRef.current.set(sid, latest.version);
        setSessions((list) => sortQueue(applyQueueEvent(list, latest)));
        const base = baseSummary ?? selectedSession.summary_json;
        const { merged, conflicts } = mergeNoteConflicts(base, latest.summary_json, toSave, dirtyFields);
        setBaseSummary(structuredClone(latest.summary_json));
        setDraftSummary(merged);
        setFieldConflicts(conflicts);
        setActionErr(
          conflicts.length > 0
            ? "Updated elsewhere. Resolve field conflicts below, then click Keep my edits."
            : "Updated elsewhere. Non-conflicting server changes merged — click Keep my edits to save."
        );
        return false;
      }
      const msg = err instanceof Error ? err.message : "Save failed";
      setActionErr(msg);
      return false;
    } finally {
      setBusyAction(false);
    }
  };

  // OCR Counts
  const ocrStats = useMemo(() => {
    if (!selectedSession) return { total: 0, reviewed: 0, pending: 0, rejected: 0 };
    let total = 0;
    let pending = 0;
    let rejected = 0;
    for (const d of selectedSession.ocr_json.documents) {
      for (const m of d.medications) {
        total++;
        if (m.review_status === "pending") pending++;
        if (m.review_status === "rejected") rejected++;
      }
      for (const f of d.key_findings) {
        total++;
        if (f.review_status === "pending") pending++;
        if (f.review_status === "rejected") rejected++;
      }
    }
    return { total, reviewed: total - pending, pending, rejected };
  }, [selectedSession]);

  const activeSignBlockers = useMemo(() => signBlockers(selectedSession), [selectedSession]);

  const scrollToBlocker = (b: { type: string; id: string }) => {
    const targetId = b.type === "red_flag_unacknowledged" ? "red-flag-banner" : `ocr-item-${b.id}`;
    const el = document.getElementById(targetId);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.focus({ preventScroll: true });
    }
  };

  const executeApprove = async (alsoAcknowledge = false, signerNameOverride?: string, signerHprOverride?: string) => {
    if (!selectedSession) return;
    const sid = selectedSession.id;
    setBusyAction(true);
    setActionErr(null);
    setActionMsg(null);
    try {
      if (alsoAcknowledge && selectedSession.red_flag && !selectedSession.acknowledged_by) {
        await enqueueSessionMutation(sid, () => api.acknowledgeSession(sid));
      }
      if ((editingCard !== null || dirtyFields.size > 0) && draftSummary) {
        const updated = await enqueueSessionMutation(sid, (ver) =>
          api.patchSession(sid, ver, { summary_json: draftSummary })
        );
        setBaseSummary(structuredClone(updated.summary_json));
        setDirtyFields(new Set());
        setEditingCard(null);
      }
      await enqueueSessionMutation(sid, (ver) =>
        api.approveSession(sid, ver, signerNameOverride, signerHprOverride)
      );
      setSignDialogOpen(false);
      setActionMsg("Encounter approved & signed.");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        connMachineRef.current?.stop();
        setReloginOpen(true); // Never auto-retry sign
        return;
      }
      if (err instanceof ApiError && err.status === 409 && err.code === "version_conflict" && err.latest) {
        latestVersionRef.current.set(sid, err.latest.version);
        setSessions((list) => sortQueue(applyQueueEvent(list, err.latest!)));
        setActionErr("Session updated elsewhere. Review latest changes and click Approve & Sign again.");
        return;
      }
      setActionErr(err instanceof Error ? err.message : "Approval failed");
    } finally {
      setBusyAction(false);
    }
  };

  const handlePrimaryApproveClick = () => {
    if (!selectedSession) return;
    if (activeSignBlockers.length > 0) {
      scrollToBlocker(activeSignBlockers[0]);
      setActionErr("Resolve all sign blockers below before signing.");
      return;
    }
    setSignDialogName(doctorName);
    setSignDialogHpr(doctorHprId);
    setSignDialogErr(null);
    setSignDialogOpen(true);
  };

  const handleConfirmSignDialog = (e: React.FormEvent) => {
    e.preventDefault();
    setSignDialogErr(null);
    const nameTrimmed = signDialogName.trim();
    const hprTrimmed = signDialogHpr.trim();
    if (requireSignerName && !nameTrimmed) {
      setSignDialogErr("Signer name is required before signing.");
      return;
    }
    if (hprTrimmed && (hprTrimmed.length > 40 || !/^[A-Za-z0-9\-/ ]+$/.test(hprTrimmed))) {
      setSignDialogErr("HPR ID must be <= 40 characters (letters, digits, '-', '/', spaces).");
      return;
    }
    void executeApprove(false, nameTrimmed, hprTrimmed);
  };

  const handleAcknowledge = async () => {
    if (!selectedSession) return;
    const sid = selectedSession.id;
    setBusyAction(true);
    setActionErr(null);
    try {
      await enqueueSessionMutation(sid, () => api.acknowledgeSession(sid));
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : "Acknowledge failed");
    } finally {
      setBusyAction(false);
    }
  };

  const handleToggleUnresolved = async (fieldPath: string, resolved: boolean) => {
    if (!selectedSession) return;
    try {
      await api.patchUnresolved(selectedSession.id, fieldPath, resolved);
      await fetchSessions();
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : "Checklist update failed");
    }
  };

  const handleOcrAction = async (
    itemId: string,
    reviewStatus: "verified" | "edited" | "rejected",
    editedValues?: Record<string, unknown>,
    medStatus?: MedicationFhirStatus
  ) => {
    if (!selectedSession) return;
    const sid = selectedSession.id;
    const prevSnapshot = structuredClone(selectedSession);
    setActionErr(null);

    // Optimistic update (does NOT touch draftSummary or dirtyFields)
    setSessions((list) =>
      list.map((s) => {
        if (s.id !== sid) return s;
        const next = structuredClone(s);
        for (const doc of next.ocr_json.documents) {
          for (const m of doc.medications) {
            if (m.item_id === itemId) {
              m.review_status = reviewStatus;
              if (medStatus) m.med_status = medStatus;
              if (reviewStatus === "edited" && editedValues) {
                Object.assign(m, editedValues);
              }
            }
          }
          for (const f of doc.key_findings) {
            if (f.item_id === itemId) {
              f.review_status = reviewStatus;
              if (reviewStatus === "edited" && editedValues) {
                Object.assign(f, editedValues);
              }
            }
          }
        }
        return next;
      })
    );
    setEditingOcrId(null);

    try {
      await enqueueSessionMutation(sid, (ver) =>
        api.patchOcrItem(sid, itemId, {
          review_status: reviewStatus,
          edited_values: editedValues,
          med_status: medStatus,
          expected_version: ver,
        })
      );
    } catch (err) {
      // Roll back optimistic OCR update on error
      setSessions((list) => list.map((s) => (s.id === sid ? prevSnapshot : s)));
      if (err instanceof ApiError && err.status === 401) {
        connMachineRef.current?.stop();
        setReloginOpen(true);
        return;
      }
      setActionErr(err instanceof Error ? err.message : "OCR update failed");
    }
  };

  const startEditMed = (m: OcrMedication) => {
    if (!m.item_id) return;
    setEditingOcrId(m.item_id);
    setOcrEditDraft({
      name: m.name || "",
      dosage: m.dosage || "",
      frequency: m.frequency || "",
      frequency_expanded: m.frequency_expanded || "",
      duration: m.duration || "",
    });
    setOcrMedStatusDraft(m.med_status || "unknown");
  };

  const startEditFinding = (kf: OcrKeyFinding) => {
    if (!kf.item_id) return;
    setEditingOcrId(kf.item_id);
    setOcrEditDraft({
      name: kf.name || "",
      value: kf.value || "",
      unit: kf.unit || "",
      reference_range: kf.reference_range || "",
      flag: kf.flag || "",
    });
  };

  const loadFhirPreview = async (sid: string, withAbha: boolean) => {
    try {
      const res = await api.exportFhir(sid, false, {
        includeAbha: isTrustedFhirHost ? withAbha : false,
        dryRun: true,
      });
      setFhirResult(res);
    } catch {
      // ignore preview errors
    }
  };

  const handleRunFhirExport = async () => {
    if (!selectedSession) return;
    setBusyAction(true);
    setActionErr(null);
    try {
      const res = await api.exportFhir(selectedSession.id, confirmSandbox, {
        includeAbha: isTrustedFhirHost ? includeAbha : false,
      });
      setFhirResult(res);
      await fetchSessions();
    } catch (err) {
      setFhirResult({
        ok: false,
        error: err instanceof Error ? err.message : "FHIR export failed",
      });
    } finally {
      setBusyAction(false);
    }
  };

  const downloadBundleJson = (bundle: Record<string, unknown>, token: string, suffix = "fhir-r4-bundle") => {
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${token}-${suffix}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // Load codebook status on auth
  useEffect(() => {
    if (!authenticated) return;
    void api
      .ayushCodesStatus()
      .then((st) => setCodebookStatus(st))
      .catch(() => setCodebookStatus({ loaded: false, codebook_version: null, entry_count: 0, entries_with_tm2: 0 }));
  }, [authenticated]);

  // Sync ABHA draft & Vitals on session selection
  useEffect(() => {
    setAbhaDraft(selectedSession?.abha_address || "");
    setAbhaErr(null);
    const vt = selectedSession?.vitals_json;
    setVitalSys(vt?.bp_systolic != null ? String(vt.bp_systolic) : "");
    setVitalDia(vt?.bp_diastolic != null ? String(vt.bp_diastolic) : "");
    setVitalSpo2(vt?.spo2 != null ? String(vt.spo2) : "");
    setVitalPulse(vt?.pulse_bpm != null ? String(vt.pulse_bpm) : "");
    if (vt?.temp_c != null) {
      setVitalTempInput(
        vitalTempUnit === "F" ? ((vt.temp_c * 9) / 5 + 32).toFixed(1) : String(vt.temp_c)
      );
    } else {
      setVitalTempInput("");
    }
    setVitalsErr(null);
    setShowAllTrends(false);
  }, [selectedSession?.id, selectedSession?.abha_address, selectedSession?.vitals_json]);

  const handleToggleTempUnit = (nextUnit: "C" | "F") => {
    if (nextUnit === vitalTempUnit) return;
    const num = Number(vitalTempInput);
    if (vitalTempInput.trim() && Number.isFinite(num)) {
      const converted = nextUnit === "F" ? (num * 9) / 5 + 32 : ((num - 32) * 5) / 9;
      setVitalTempInput(converted.toFixed(1));
    }
    setVitalTempUnit(nextUnit);
  };

  const handleSaveVitals = async () => {
    if (!selectedSession || !canEditOrSign) return;
    setVitalsErr(null);
    const parseOptInt = (raw: string) => (raw.trim() ? Number(raw.trim()) : null);
    const sysVal = parseOptInt(vitalSys);
    const diaVal = parseOptInt(vitalDia);
    const spo2Val = parseOptInt(vitalSpo2);
    const pulseVal = parseOptInt(vitalPulse);
    let tempC: number | null = null;
    if (vitalTempInput.trim()) {
      const rawT = Number(vitalTempInput.trim());
      if (!Number.isFinite(rawT)) {
        setVitalsErr("Invalid temperature value.");
        return;
      }
      tempC = vitalTempUnit === "F" ? Number((((rawT - 32) * 5) / 9).toFixed(1)) : Number(rawT.toFixed(1));
    }
    if (
      [sysVal, diaVal, spo2Val, pulseVal].some((x) => x !== null && (!Number.isFinite(x) || !Number.isInteger(x)))
    ) {
      setVitalsErr("BP, SpO2, and Pulse must be whole numbers.");
      return;
    }
    try {
      await enqueueSessionMutation(selectedSession.id, (ver) =>
        api.patchSession(selectedSession.id, ver, {
          vitals: {
            bp_systolic: sysVal,
            bp_diastolic: diaVal,
            spo2: spo2Val,
            pulse_bpm: pulseVal,
            temp_c: tempC,
          },
        })
      );
      setActionMsg("OPD vitals saved.");
    } catch (err) {
      setVitalsErr(err instanceof Error ? err.message : "Failed to save vitals");
    }
  };

  // Debounced 200ms Ayush code search
  useEffect(() => {
    if (!authenticated || !codebookStatus?.loaded) {
      setCodeOptions([]);
      return;
    }
    const q = codeQuery.trim();
    if (q.length < 2) {
      setCodeOptions([]);
      setCodeDropdownOpen(false);
      return;
    }
    const timer = window.setTimeout(() => {
      void api
        .searchAyushCodes(q)
        .then((rows) => {
          setCodeOptions(rows);
          setCodeHighlightIdx(0);
          setCodeDropdownOpen(rows.length > 0);
        })
        .catch(() => setCodeOptions([]));
    }, 200);
    return () => window.clearTimeout(timer);
  }, [authenticated, codebookStatus?.loaded, codeQuery]);

  const handleAddDualCode = async (item: { namaste_code: string; tm2_code?: string | null }) => {
    if (!selectedSession || !canEditOrSign) return;
    const current = selectedSession.dual_codes_json || [];
    if (current.some((c) => c.namaste_code === item.namaste_code)) {
      setCodeQuery("");
      setCodeDropdownOpen(false);
      return;
    }
    if (current.length >= 10) {
      setActionErr("Maximum 10 clinical codes per session.");
      return;
    }
    const next = [...current, { namaste_code: item.namaste_code, tm2_code: item.tm2_code ?? null }];
    setCodeQuery("");
    setCodeDropdownOpen(false);
    try {
      await enqueueSessionMutation(selectedSession.id, (ver) =>
        api.patchSession(selectedSession.id, ver, { dual_codes: next })
      );
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : "Failed to save clinical code");
    }
  };

  const handleRemoveDualCode = async (namasteCode: string) => {
    if (!selectedSession || !canEditOrSign) return;
    const next = (selectedSession.dual_codes_json || []).filter((c) => c.namaste_code !== namasteCode);
    try {
      await enqueueSessionMutation(selectedSession.id, (ver) =>
        api.patchSession(selectedSession.id, ver, { dual_codes: next })
      );
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : "Failed to remove clinical code");
    }
  };

  const handleSaveAbha = async () => {
    if (!selectedSession || !canEditOrSign) return;
    setAbhaErr(null);
    const trimmed = abhaDraft.trim().toLowerCase();
    if (trimmed && !/^[a-z0-9._]{4,}@[a-z]{2,}$/i.test(trimmed)) {
      setAbhaErr("Invalid ABHA address (e.g. name@abdm).");
      return;
    }
    try {
      await enqueueSessionMutation(selectedSession.id, (ver) =>
        api.patchSession(selectedSession.id, ver, { abha_address: trimmed || null })
      );
      setActionMsg(trimmed ? "ABHA address saved." : "ABHA address cleared.");
    } catch (err) {
      setAbhaErr(err instanceof Error ? err.message : "Failed to save ABHA address");
    }
  };

  if (authenticated === null) {
    return (
      <div className="h-dvh flex items-center justify-center bg-[#FAF1E6] text-[#0F172A]">
        <RefreshCw className="w-6 h-6 animate-spin text-[#0F766E]" />
      </div>
    );
  }

  if (!authenticated) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#FAF1E6] p-4">
        <form
          onSubmit={handleLogin}
          className="w-full max-w-md bg-white rounded-lg border border-[#E5DCD3] shadow-xs p-6 flex flex-col gap-4"
        >
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-md bg-[#0F172A] text-[#F8FAFC]">
              <Lock className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-lg font-bold text-[#0F172A]">{brandName} — Clinical Workstation</h1>
              <p className="text-xs text-[#475569]">Sign in to review patient intakes</p>
            </div>
          </div>

          <label className="flex flex-col gap-1 text-[13px] font-medium text-[#0F172A]">
            Doctor Name (optional)
            <input
              type="text"
              value={loginDoctorName}
              onChange={(e) => setLoginDoctorName(e.target.value)}
              placeholder="e.g. Dr. Sharma"
              autoFocus
              className="h-10 px-3 rounded-md border border-[#8C857B] text-sm text-[#0F172A] focus:outline-2 focus:outline-[#0F766E]"
            />
          </label>

          <label className="flex flex-col gap-1 text-[13px] font-medium text-[#0F172A]">
            HPR ID / Registration No. (optional)
            <input
              type="text"
              value={loginHprId}
              onChange={(e) => setLoginHprId(e.target.value)}
              placeholder="e.g. HPR-12-3456"
              maxLength={40}
              className="h-10 px-3 rounded-md border border-[#8C857B] text-sm text-[#0F172A] focus:outline-2 focus:outline-[#0F766E]"
            />
          </label>

          <label className="flex flex-col gap-1 text-[13px] font-medium text-[#0F172A]">
            Access Code
            <input
              type="password"
              value={accessCode}
              onChange={(e) => setAccessCode(e.target.value)}
              placeholder="Enter DOCTOR_ACCESS_CODE"
              required
              className="h-10 px-3 rounded-md border border-[#8C857B] text-sm text-[#0F172A] focus:outline-2 focus:outline-[#0F766E]"
            />
          </label>

          {authError && (
            <p className="text-xs text-[#B91C1C] font-semibold" role="alert">
              {authError}
            </p>
          )}

          {demoMode &&
            typeof window !== "undefined" &&
            (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1") && (
              <p className="text-[11px] text-[#475569]">Demo mode: use the code from your .env</p>
            )}

          <button
            type="submit"
            className="h-10 rounded-md bg-[#0F766E] hover:bg-[#115E59] text-white text-sm font-semibold"
          >
            Sign In
          </button>
        </form>
      </div>
    );
  }

  const isReadOnly =
    selectedSession !== null &&
    (selectedSession.status === "in_progress" || selectedSession.status === "abandoned");
  const canEditOrSign = selectedSession !== null && selectedSession.status === "awaiting_doctor";
  const provByField = selectedSession?.provenance_json?.by_field || {};
  const latestRedFlagAudit = selectedSession?.triage_audit_json?.slice().reverse().find((a) => a.final_flag);
  const latestAudit = selectedSession?.triage_audit_json?.slice().reverse()[0];

  const matchingRedFlagQuote: ProvenanceFieldEntry | undefined = latestRedFlagAudit
    ? (() => {
        const utt = selectedSession?.history_json?.find((h) => h.id === latestRedFlagAudit.utterance_id);
        return utt
          ? {
              utterance_id: utt.id,
              quote: utt.text.slice(0, 200),
              language: utt.language || selectedSession?.language || "en",
              ts_utc: utt.ts_utc,
              edited_by_doctor: false,
            }
          : undefined;
      })()
    : undefined;

  const confirmationLabel =
    selectedSession?.patient_confirmation === "confirmed"
      ? "Patient confirmed summary"
      : selectedSession?.patient_confirmation === "corrected"
      ? "Patient corrected summary"
      : "Not confirmed";

  // Reusable Queue Panel content
  const queueContent = (
    <div className="flex flex-col h-full min-h-0">
      <div className="sticky top-0 z-10 bg-white border-b border-[#E5DCD3] p-3 flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <h2 className="text-[11px] uppercase font-semibold tracking-wider text-[#475569]">
            PATIENT QUEUE ({filteredSessions.length})
          </h2>
          {connStatus === "Polling" && (
            <button
              type="button"
              onClick={() => void fetchSessions()}
              aria-label="Refresh queue"
              className="w-8 h-8 rounded-md border border-[#8C857B] inline-flex items-center justify-center text-[#0F172A] hover:bg-[#FAF8F5]"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
        <input
          type="search"
          value={queueSearch}
          onChange={(e) => setQueueSearch(e.target.value)}
          placeholder="Search token, complaint, site..."
          className="h-9 px-2.5 rounded-md border border-[#8C857B] text-[13px] text-[#0F172A] placeholder:text-[#475569]"
        />
        <div className="grid grid-cols-4 gap-1 bg-[#FAF8F5] p-1 rounded-md border border-[#E5DCD3]">
          {(
            [
              ["all", "All"],
              ["red_flag", `Red Flags (${unackRedFlagCount})`],
              ["awaiting", "Waiting"],
              ["signed", "Signed"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setQueueTab(id)}
              className={`h-7 rounded text-[11px] font-semibold transition-colors ${
                queueTab === id
                  ? "bg-[#0F172A] text-[#F8FAFC]"
                  : "text-[#475569] hover:text-[#0F172A]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {!queueLoaded ? (
        <div className="p-3 space-y-2" aria-label="Loading patient queue">
          {[1, 2, 3, 4].map((n) => (
            <div key={n} className="h-14 rounded bg-[#FAF8F5] border border-[#E5DCD3] motion-safe:animate-pulse" />
          ))}
        </div>
      ) : filteredSessions.length === 0 ? (
        <div className="p-6 text-center text-xs text-[#475569]">No patients waiting.</div>
      ) : (
        <ul
          role="listbox"
          aria-label="Patient queue"
          style={{ overflowAnchor: "auto" }}
          className="divide-y divide-[#E5DCD3]"
        >
          {filteredSessions.map((s, idx) => {
            const active = s.id === selectedId;
            const isAcked = Boolean(s.acknowledged_by);
            const isDone = s.status === "approved" || s.status === "exported";
            const leftBarColor = s.red_flag
              ? "border-l-[#B91C1C]"
              : isDone
              ? "border-l-[#0F766E]"
              : s.status === "awaiting_doctor"
              ? "border-l-[#D97706]"
              : "border-l-[#8C857B]";
            const waitStr = isDone
              ? "—"
              : formatWaitShort(s.red_flag ? s.red_flag_at || s.created_at : s.awaiting_since || s.created_at, nowMs);

            return (
              <li
                key={s.id}
                role="option"
                aria-selected={active}
                tabIndex={0}
                onClick={() => handleSelectSession(s.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    handleSelectSession(s.id);
                  } else {
                    handleQueueKeyDown(e, idx);
                  }
                }}
                className={`cursor-pointer px-3 py-2.5 border-l-[3px] ${leftBarColor} transition-colors ${
                  active ? "bg-[#FAF4EE]" : "bg-white hover:bg-[#FAF8F5]"
                } ${flashedId === s.id ? "motion-safe:animate-pulse" : ""}`}
              >
                {/* Line 1: Token + max 1 tag + wait time */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="font-bold text-sm text-[#0F172A] tabular-nums">{s.token}</span>
                    {s.red_flag && (
                      <span
                        className={`px-1.5 py-0.5 rounded text-[11px] font-bold leading-none ${
                          isAcked
                            ? "bg-[#FEF2F2] text-[#991B1B] border border-[#FECACA]"
                            : "bg-[#B91C1C] text-white"
                        }`}
                      >
                        {isAcked ? "Ack" : "RED FLAG"}
                      </span>
                    )}
                  </div>
                  <span className="text-[11px] font-medium text-[#475569] tabular-nums shrink-0">
                    {waitStr}
                  </span>
                </div>

                {/* Line 2: 1-line truncated chief complaint */}
                <p className="text-[13px] text-[#1E293B] truncate mt-0.5">
                  {s.summary_json.chief_complaint || "Intake in progress…"}
                </p>

                {/* Line 3: 11px metadata */}
                <div className="text-[11px] text-[#475569] mt-0.5 truncate tabular-nums">
                  {s.is_sample ? "Sample · " : ""}
                  {statusDisplayLabel(s.status)} · {s.language.toUpperCase()} · {s.mode}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );

  // Reusable Review Rail content
  const reviewRailContent = !selectedSession ? (
    <div className="p-4 text-xs text-[#475569]">Select a patient to view governance & review details.</div>
  ) : (
    <div className="flex flex-col divide-y divide-[#E5DCD3]">
      {/* 1. Triage Audit */}
      <div className="p-3.5 flex flex-col gap-2">
        <h3 className="text-[11px] uppercase font-semibold tracking-wider text-[#475569]">
          1. TRIAGE AUDIT
        </h3>
        {latestAudit ? (
          <div className="text-xs text-[#0F172A] space-y-1">
            <div>
              Rule:{" "}
              <span className="font-mono font-semibold">
                {latestAudit.matched_rule_ids.join(", ") || "NONE"}
              </span>{" "}
              <span className="text-[#475569] tabular-nums">v{latestAudit.rule_version}</span>
            </div>
            <div className="text-[#475569] tabular-nums">
              Utterance: {latestAudit.utterance_id} · Rule flag:{" "}
              <strong>{latestAudit.rule_flag ? "Yes" : "No"}</strong> · LLM flag:{" "}
              <strong>{latestAudit.llm_flag ? "Yes" : "No"}</strong>
            </div>
          </div>
        ) : (
          <p className="text-xs text-[#475569]">No triage evaluations recorded.</p>
        )}
      </div>

      {/* 2. Ask During Consult */}
      <div className="p-3.5 flex flex-col gap-2 bg-[#FFFBEB]/60">
        <h3 className="text-[11px] uppercase font-semibold tracking-wider text-[#92400E]">
          2. ASK DURING CONSULT ({selectedSession.unresolved_json.filter((u) => !u.resolved).length})
        </h3>
        {selectedSession.unresolved_json.length === 0 ? (
          <p className="text-xs text-[#475569]">All required fields captured.</p>
        ) : (
          <ul className="space-y-1.5">
            {selectedSession.unresolved_json.map((u) => (
              <li key={u.field_path} className="flex items-start gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={u.resolved}
                  onChange={(e) => void handleToggleUnresolved(u.field_path, e.target.checked)}
                  className="mt-0.5 w-4 h-4 accent-[#0F766E] border border-[#8C857B] rounded"
                />
                <div className="flex-1 min-w-0">
                  <div className={u.resolved ? "line-through text-[#475569]" : "font-medium text-[#0F172A]"}>
                    {u.label}
                  </div>
                  <div className="text-[11px] text-[#475569]">
                    {u.reason === "patient_unsure" ? "Patient unsure" : "Not captured"}
                    {u.resolved && u.resolved_by ? ` · ${u.resolved_by}` : ""}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* 3. OCR Review Progress */}
      <div className="p-3.5 flex flex-col gap-2">
        <h3 className="text-[11px] uppercase font-semibold tracking-wider text-[#475569]">
          3. OCR REVIEW PROGRESS
        </h3>
        {ocrStats.total === 0 ? (
          <p className="text-xs text-[#475569]">No OCR items attached.</p>
        ) : (
          <>
            <div className="text-[13px] font-medium text-[#0F172A] tabular-nums">
              {ocrStats.reviewed} of {ocrStats.total} items reviewed
            </div>
            {ocrStats.pending > 0 && (
              <button
                type="button"
                onClick={() => {
                  setRailDrawerOpen(false);
                  timelineRef.current?.scrollIntoView({ behavior: "smooth" });
                }}
                className="self-start text-xs font-semibold text-[#0F766E] underline"
              >
                Jump to next pending ({ocrStats.pending})
              </button>
            )}
          </>
        )}
      </div>

      {/* 4. Sign & Export Status */}
      <div className="p-3.5 flex flex-col gap-1.5">
        <h3 className="text-[11px] uppercase font-semibold tracking-wider text-[#475569]">
          4. SIGN & EXPORT STATUS
        </h3>
        <div className="text-xs text-[#0F172A] space-y-1">
          <div>
            Approved:{" "}
            {selectedSession.approved_by ? (
              <span className="font-medium tabular-nums">
                {selectedSession.approved_by} ·{" "}
                {selectedSession.approved_at ? new Date(selectedSession.approved_at).toLocaleString() : ""}
              </span>
            ) : (
              <span className="text-[#475569]">Pending signature</span>
            )}
          </div>
          <div>
            FHIR Bundle ID:{" "}
            {selectedSession.fhir_bundle_id ? (
              <code className="font-mono text-[11px]">{selectedSession.fhir_bundle_id}</code>
            ) : (
              <span className="text-[#475569]">Not exported</span>
            )}
          </div>
          <div className="text-[11px] text-[#475569] tabular-nums">
            Excluded OCR: {ocrStats.pending} pending, {ocrStats.rejected} rejected
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <div className="doctor-workstation-root h-dvh overflow-hidden flex flex-col bg-[#FAF1E6] text-[#0F172A] p-4 gap-4">
      {/* Screen-reader assertive red-flag announcement */}
      <div className="sr-only" aria-live="assertive">
        {redFlagAnnouncement}
      </div>

      {/* TOP BAR (#0F172A, rounded-lg, h-12) */}
      <header className="bg-[#0F172A] text-[#F8FAFC] rounded-lg h-12 px-4 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={() => setQueueDrawerOpen(true)}
            aria-label="Open patient queue"
            className="lg:hidden w-8 h-8 rounded-md border border-[#8C857B] inline-flex items-center justify-center"
          >
            <Menu className="w-4 h-4" />
          </button>
          <Cross className="w-4 h-4 text-[#14B8A6] shrink-0" />
          <span className="font-bold text-sm tracking-tight truncate">{brandName}</span>
          <span className="text-slate-600 hidden sm:inline">|</span>
          <span className="text-xs font-medium text-slate-300 hidden sm:inline">
            Clinical Triage & Review
          </span>
          <span aria-live="polite" className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-300">
            <span
              className={`w-2 h-2 rounded-full ${
                connStatus === "Live"
                  ? "bg-emerald-400"
                  : connStatus === "Reconnecting"
                  ? "bg-amber-400"
                  : "bg-slate-400"
              }`}
            />
            <span>{connStatus}</span>
          </span>
        </div>

        {/* Dismissible Red-flag Toast */}
        {redFlagToast && (
          <div
            role="alert"
            className="hidden md:flex items-center gap-2 px-3 py-1 rounded bg-[#B91C1C] text-white text-xs font-semibold"
          >
            <span>{redFlagToast}</span>
            <button
              type="button"
              onClick={() => setRedFlagToast(null)}
              aria-label="Dismiss alert"
              className="hover:opacity-80"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-[#F8FAFC] hidden md:inline">{doctorName}</span>

          <button
            type="button"
            onClick={toggleChime}
            aria-label={chimeEnabled ? "Mute red-flag chime" : "Enable red-flag chime"}
            title={chimeEnabled ? "Red-flag chime on" : "Red-flag chime off"}
            className="w-8 h-8 rounded-md border border-[#8C857B] inline-flex items-center justify-center text-slate-200 hover:bg-slate-800"
          >
            {chimeEnabled ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
          </button>

          {allowSampleData && (
            <button
              type="button"
              onClick={handleLoadSample}
              disabled={busyAction}
              className="h-8 px-3 rounded-md bg-[#0F766E] hover:bg-[#115E59] text-white text-xs font-semibold inline-flex items-center gap-1"
            >
              {busyAction ? (
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Plus className="w-3.5 h-3.5" />
              )}
              <span className="hidden sm:inline">Load Sample Patient</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleLogout}
            className="h-8 px-3 rounded-md border border-[#8C857B] text-[#F8FAFC] hover:bg-slate-800 text-xs font-medium inline-flex items-center gap-1.5"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Sign Out</span>
          </button>
        </div>
      </header>

      {/* THREE-PANEL WORKSTATION */}
      <div className={`flex-1 min-h-0 flex gap-4 relative ${isLocked ? "blur-md pointer-events-none select-none" : ""}`}>
        {/* Left Queue Panel (290px on >=1024px) */}
        <aside className="hidden lg:flex w-[290px] shrink-0 bg-white rounded-lg border border-[#E5DCD3] shadow-xs min-h-0 overflow-y-auto overscroll-contain flex-col">
          {queueContent}
        </aside>

        {/* Center Encounter Sheet (1fr) */}
        <main className="flex-1 min-w-0 bg-white rounded-lg border border-[#E5DCD3] shadow-xs min-h-0 overflow-y-auto overscroll-contain flex flex-col">
          {!selectedSession || !draftSummary ? (
            <div className="flex-1 flex items-center justify-center text-sm text-[#475569] p-8">
              Select a patient from the queue to open their clinical encounter sheet.
            </div>
          ) : (
            <div className="flex flex-col">
              {/* Sticky Encounter Header */}
              <div className="sticky top-0 z-10 bg-white border-b border-[#E5DCD3] px-5 py-3 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="text-[20px] font-bold text-[#0F172A] tabular-nums">
                      {selectedSession.token}
                    </h1>
                    <span className="px-2 py-0.5 rounded text-xs font-semibold bg-[#FAF8F5] border border-[#E5DCD3] text-[#0F172A]">
                      {statusDisplayLabel(selectedSession.status)}
                    </span>
                  </div>
                  <div className="text-[12px] text-[#475569] mt-0.5 tabular-nums">
                    {formatDoctorHeaderSubline(selectedSession, confirmationLabel)}
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  {/* Review drawer trigger (<1280px) */}
                  <button
                    type="button"
                    onClick={() => setRailDrawerOpen(true)}
                    className="xl:hidden h-8 px-3 rounded-md border border-[#8C857B] bg-white text-[#0F172A] text-xs font-semibold inline-flex items-center gap-1.5"
                  >
                    <PanelRightOpen className="w-3.5 h-3.5" />
                    <span>Review ({ocrStats.pending + selectedSession.unresolved_json.filter((u) => !u.resolved).length})</span>
                  </button>

                  {/* Secondary: Download FHIR (disabled until exported) */}
                  <button
                    type="button"
                    disabled={selectedSession.status !== "exported" || !selectedSession.fhir_bundle}
                    onClick={() => {
                      if (selectedSession.fhir_bundle) {
                        downloadBundleJson(selectedSession.fhir_bundle, selectedSession.token);
                      }
                    }}
                    className="h-8 px-3 rounded-md border border-[#8C857B] bg-white hover:bg-[#FAF8F5] disabled:opacity-40 text-[#0F172A] text-xs font-semibold inline-flex items-center gap-1.5"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download FHIR</span>
                  </button>

                  {/* Dirty indicator + Save Draft */}
                  {(dirtyFields.size > 0 || editingCard !== null) && canEditOrSign && (
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] font-semibold text-[#B45309]">Unsaved changes</span>
                      <button
                        type="button"
                        onClick={() => void handleSaveCard()}
                        disabled={busyAction}
                        className="h-8 px-3 rounded-md border border-[#8C857B] bg-white hover:bg-[#FAF8F5] text-[#0F172A] text-xs font-semibold"
                      >
                        Save Draft
                      </button>
                    </div>
                  )}

                  {/* Strictly ONE solid teal primary button per state */}
                  {canEditOrSign && (
                    <button
                      type="button"
                      onClick={handlePrimaryApproveClick}
                      disabled={busyAction || activeSignBlockers.length > 0}
                      className="h-9 px-4 rounded-md bg-[#0F766E] hover:bg-[#115E59] disabled:opacity-50 text-white text-xs font-semibold"
                    >
                      Approve & Sign
                    </button>
                  )}
                  {selectedSession.status === "approved" && (
                    <button
                      ref={fhirTriggerRef}
                      type="button"
                      onClick={() => {
                        setFhirResult(null);
                        setConfirmSandbox(false);
                        setIncludeAbha(false);
                        setFhirModalOpen(true);
                        void loadFhirPreview(selectedSession.id, false);
                      }}
                      disabled={busyAction}
                      className="h-9 px-4 rounded-md bg-[#0F766E] hover:bg-[#115E59] text-white text-xs font-semibold"
                    >
                      Export FHIR R4
                    </button>
                  )}
                  {selectedSession.status === "exported" && selectedSession.fhir_bundle_id && (
                    <span className="text-xs font-mono text-[#065F46] bg-[#ECFDF5] px-2.5 py-1 rounded border border-[#A7F3D0]">
                      Exported: {selectedSession.fhir_bundle_id}
                    </span>
                  )}
                </div>
              </div>

              {/* Encounter Body */}
              <div className="p-5 flex flex-col gap-4">
                {/* Read-only banner for in_progress / abandoned */}
                {isReadOnly && (
                  <div className="px-3.5 py-2 rounded-md bg-[#FAF8F5] border border-[#E5DCD3] text-xs text-[#475569] font-medium">
                    Session is <strong>{statusDisplayLabel(selectedSession.status)}</strong>. Editing and signing are disabled until the patient finishes intake.
                  </div>
                )}

                {/* Inline Sign Blockers Checklist */}
                {canEditOrSign && activeSignBlockers.length > 0 && (
                  <div className="rounded-md border border-[#FCD34D] bg-[#FFFBEB] px-3.5 py-2.5 text-xs text-[#92400E] space-y-1.5">
                    <div className="font-bold">
                      Sign blocked ({activeSignBlockers.length} item{activeSignBlockers.length === 1 ? "" : "s"} remaining):
                    </div>
                    <ul className="flex flex-wrap gap-2">
                      {activeSignBlockers.map((b, i) => (
                        <li key={`${b.type}-${b.id}-${i}`}>
                          <button
                            type="button"
                            onClick={() => scrollToBlocker(b)}
                            className="underline font-semibold hover:text-[#0F172A] focus:outline-none focus:ring-2 focus:ring-[#0F766E] rounded"
                          >
                            {b.label}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Red-flag Banner */}
                {selectedSession.red_flag && (
                  selectedSession.acknowledged_by ? (
                    <div
                      id="red-flag-banner"
                      tabIndex={-1}
                      className="rounded-md px-3.5 py-2 border border-[#FECACA] border-l-[3px] border-l-[#B91C1C] bg-[#FEF2F2] text-[#991B1B] text-xs flex flex-wrap items-center justify-between gap-2"
                    >
                      <div className="flex items-center gap-2 flex-wrap">
                        <ShieldAlert className="w-4 h-4 text-[#B91C1C] shrink-0" />
                        <span className="font-bold uppercase">RED FLAG</span>
                        <span>{selectedSession.red_flag_reason || "Urgent pattern"}</span>
                        {latestRedFlagAudit && (
                          <span className="font-mono text-[#475569]">
                            ({latestRedFlagAudit.matched_rule_ids.join(", ") || "LLM_FLAG"} · v{latestRedFlagAudit.rule_version})
                          </span>
                        )}
                        {matchingRedFlagQuote && <ProvenanceBadge entry={matchingRedFlagQuote} />}
                      </div>
                      <span className="tabular-nums font-medium">
                        Acknowledged {selectedSession.acknowledged_at ? new Date(selectedSession.acknowledged_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : ""}
                      </span>
                    </div>
                  ) : (
                    <div
                      id="red-flag-banner"
                      tabIndex={-1}
                      className="rounded-md p-3.5 border border-[#B91C1C] border-l-[3px] border-l-[#B91C1C] bg-[#FEF2F2] text-[#991B1B] flex flex-wrap items-center justify-between gap-3"
                    >
                      <div className="flex items-start gap-2.5">
                        <ShieldAlert className="w-5 h-5 text-[#B91C1C] shrink-0 mt-0.5" />
                        <div>
                          <div className="text-xs font-bold uppercase tracking-wider text-[#B91C1C]">
                            RED FLAG ALERT
                          </div>
                          <div className="text-sm font-semibold text-[#0F172A] mt-0.5">
                            {selectedSession.red_flag_reason || "Urgent clinical pattern detected"}
                          </div>
                          <div className="text-xs text-[#475569] mt-1 flex flex-wrap items-center gap-2 tabular-nums">
                            {latestRedFlagAudit && (
                              <span className="font-mono">
                                {latestRedFlagAudit.matched_rule_ids.join(", ") || "LLM_FLAG"} · v
                                {latestRedFlagAudit.rule_version}
                              </span>
                            )}
                            {matchingRedFlagQuote && <ProvenanceBadge entry={matchingRedFlagQuote} />}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={handleAcknowledge}
                        disabled={busyAction}
                        className="h-8 px-3 rounded-md bg-[#B91C1C] hover:bg-red-800 text-white text-xs font-semibold"
                      >
                        Acknowledge Alert
                      </button>
                    </div>
                  )
                )}

                {/* Status Strip (Emerald Signed + Copy Hash or Amber Draft) */}
                {selectedSession.status === "approved" || selectedSession.status === "exported" ? (
                  <div className="px-3.5 py-2 rounded-md bg-[#ECFDF5] text-[#065F46] text-xs font-medium tabular-nums flex flex-wrap items-center justify-between gap-2">
                    <div>
                      {selectedSession.signed_by_name || selectedSession.approved_by ? (
                        <>
                          Signed by {selectedSession.signed_by_name || selectedSession.approved_by}
                          {selectedSession.signed_by_hpr_id ? ` · HPR ${selectedSession.signed_by_hpr_id}` : ""} ·
                          self-declared, not verified against the HPR ·{" "}
                        </>
                      ) : (
                        <>Signed (access-code session, no name recorded) · </>
                      )}
                      {selectedSession.approved_at ? new Date(selectedSession.approved_at).toLocaleString() : ""} ·{" "}
                      <span className="font-mono">{selectedSession.content_hash?.slice(0, 12)}</span>
                    </div>
                    {selectedSession.content_hash && (
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(selectedSession.content_hash || "");
                          setActionMsg("Audit hash copied.");
                        }}
                        className="h-6 px-2 rounded border border-[#15803D]/30 bg-white text-[#15803D] text-[11px] font-semibold"
                      >
                        Copy hash
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="px-3.5 py-2 rounded-md bg-[#FFFBEB] text-[#92400E] text-xs font-medium">
                    Draft: not signed — AI and OCR output requires clinician review before approval.
                  </div>
                )}

                {actionMsg && (
                  <div className="px-3.5 py-2 rounded-md bg-[#ECFDF5] text-[#065F46] text-xs font-medium">
                    {actionMsg}
                  </div>
                )}
                {actionErr && (
                  <div className="px-3.5 py-2 rounded-md bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] text-xs font-medium">
                    {actionErr}
                  </div>
                )}

                {/* OPD Vitals Strip */}
                {(() => {
                  const vt = selectedSession.vitals_json;
                  const adult = isAdultAgeClient(selectedSession.patient_age);
                  const spo2Sev =
                    vt?.spo2 != null
                      ? vt.spo2 < VITAL_SPO2_RED_BELOW
                        ? "red"
                        : vt.spo2 <= VITAL_SPO2_AMBER_MAX
                        ? "amber"
                        : null
                      : null;
                  const tempSev =
                    vt?.temp_c != null
                      ? vt.temp_c >= VITAL_TEMP_RED_AT
                        ? "red"
                        : vt.temp_c >= VITAL_TEMP_AMBER_MIN
                        ? "amber"
                        : null
                      : null;
                  const bpSev =
                    adult && (vt?.bp_systolic != null || vt?.bp_diastolic != null)
                      ? (vt?.bp_systolic ?? 0) >= VITAL_BP_SYS_RED_AT || (vt?.bp_diastolic ?? 0) >= VITAL_BP_DIA_RED_AT
                        ? "red"
                        : (vt?.bp_systolic ?? 0) >= VITAL_BP_SYS_AMBER_MIN || (vt?.bp_diastolic ?? 0) >= VITAL_BP_DIA_AMBER_MIN
                        ? "amber"
                        : null
                      : null;
                  const pulseSev =
                    adult && vt?.pulse_bpm != null
                      ? vt.pulse_bpm >= VITAL_PULSE_RED_AT
                        ? "red"
                        : vt.pulse_bpm >= VITAL_PULSE_AMBER_HIGH || vt.pulse_bpm < VITAL_PULSE_AMBER_LOW
                        ? "amber"
                        : null
                      : null;

                  const sevBadge = (sev: "red" | "amber" | null) =>
                    sev === "red" ? (
                      <span className="inline-flex items-center gap-0.5 text-[10px] font-bold text-[#B91C1C]">
                        <AlertTriangle className="w-3 h-3" /> RED FLAG
                      </span>
                    ) : sev === "amber" ? (
                      <span className="inline-flex items-center gap-0.5 text-[10px] font-bold text-[#92400E]">
                        <AlertTriangle className="w-3 h-3" /> Abnormal
                      </span>
                    ) : null;

                  return (
                    <section className="rounded-lg border border-[#E5DCD3] overflow-hidden">
                      <div className="bg-[#FAF8F5] px-3.5 py-2 border-b border-[#E5DCD3] flex flex-wrap items-center justify-between gap-2">
                        <h2 className="text-[11px] uppercase font-semibold tracking-wider text-[#475569]">
                          OPD VITALS
                        </h2>
                        <div className="flex items-center gap-2">
                          {vt?.recorded_at && (
                            <span className="text-[11px] text-[#475569] tabular-nums">
                              Recorded {new Date(vt.recorded_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                            </span>
                          )}
                          {canEditOrSign && (
                            <button
                              type="button"
                              onClick={() => void handleSaveVitals()}
                              className="h-7 px-2.5 rounded border border-[#8C857B] bg-white text-xs font-semibold text-[#0F172A]"
                            >
                              Save Vitals
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="bg-white p-3.5 space-y-2">
                        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs tabular-nums">
                          <div className="flex flex-col gap-1">
                            <span className="text-[11px] font-medium text-[#475569] flex items-center gap-1.5">
                              BP (mmHg) {sevBadge(bpSev)}
                            </span>
                            {canEditOrSign ? (
                              <div className="flex items-center gap-1">
                                <input
                                  type="number"
                                  aria-label="BP Systolic"
                                  placeholder="Sys"
                                  value={vitalSys}
                                  onChange={(e) => setVitalSys(e.target.value)}
                                  className="w-16 h-8 px-2 rounded border border-[#8C857B] text-xs"
                                />
                                <span>/</span>
                                <input
                                  type="number"
                                  aria-label="BP Diastolic"
                                  placeholder="Dia"
                                  value={vitalDia}
                                  onChange={(e) => setVitalDia(e.target.value)}
                                  className="w-16 h-8 px-2 rounded border border-[#8C857B] text-xs"
                                />
                              </div>
                            ) : (
                              <span className="text-sm font-medium text-[#0F172A]">
                                {vt?.bp_systolic != null || vt?.bp_diastolic != null
                                  ? `${vt?.bp_systolic ?? "—"}/${vt?.bp_diastolic ?? "—"} mmHg`
                                  : "—"}
                              </span>
                            )}
                          </div>

                          <div className="flex flex-col gap-1">
                            <span className="text-[11px] font-medium text-[#475569] flex items-center gap-1.5">
                              SpO2 (%) {sevBadge(spo2Sev)}
                            </span>
                            {canEditOrSign ? (
                              <input
                                type="number"
                                aria-label="SpO2"
                                placeholder="98"
                                value={vitalSpo2}
                                onChange={(e) => setVitalSpo2(e.target.value)}
                                className="w-20 h-8 px-2 rounded border border-[#8C857B] text-xs"
                              />
                            ) : (
                              <span className="text-sm font-medium text-[#0F172A]">
                                {vt?.spo2 != null ? `${vt.spo2}%` : "—"}
                              </span>
                            )}
                          </div>

                          <div className="flex flex-col gap-1">
                            <span className="text-[11px] font-medium text-[#475569] flex items-center gap-1.5">
                              Pulse (bpm) {sevBadge(pulseSev)}
                            </span>
                            {canEditOrSign ? (
                              <input
                                type="number"
                                aria-label="Pulse bpm"
                                placeholder="76"
                                value={vitalPulse}
                                onChange={(e) => setVitalPulse(e.target.value)}
                                className="w-20 h-8 px-2 rounded border border-[#8C857B] text-xs"
                              />
                            ) : (
                              <span className="text-sm font-medium text-[#0F172A]">
                                {vt?.pulse_bpm != null ? `${vt.pulse_bpm} bpm` : "—"}
                              </span>
                            )}
                          </div>

                          <div className="flex flex-col gap-1">
                            <span className="text-[11px] font-medium text-[#475569] flex items-center gap-1.5">
                              Temp {sevBadge(tempSev)}
                            </span>
                            {canEditOrSign ? (
                              <div className="flex items-center gap-1">
                                <input
                                  type="number"
                                  step="0.1"
                                  aria-label="Temperature"
                                  placeholder={vitalTempUnit === "C" ? "37.0" : "98.6"}
                                  value={vitalTempInput}
                                  onChange={(e) => setVitalTempInput(e.target.value)}
                                  className="w-20 h-8 px-2 rounded border border-[#8C857B] text-xs"
                                />
                                <div className="inline-flex rounded border border-[#8C857B] overflow-hidden">
                                  {(["C", "F"] as const).map((u) => (
                                    <button
                                      key={u}
                                      type="button"
                                      onClick={() => handleToggleTempUnit(u)}
                                      className={`h-8 px-2 text-[11px] font-semibold ${
                                        vitalTempUnit === u ? "bg-[#0F172A] text-white" : "bg-white text-[#475569]"
                                      }`}
                                    >
                                      °{u}
                                    </button>
                                  ))}
                                </div>
                              </div>
                            ) : (
                              <span className="text-sm font-medium text-[#0F172A]">
                                {vt?.temp_c != null ? `${vt.temp_c.toFixed(1)} °C` : "—"}
                              </span>
                            )}
                          </div>
                        </div>

                        {!adult && (
                          <p className="text-[11px] text-[#475569]">
                            Adult BP and pulse thresholds not applied (age under 18 or not recorded). Review manually.
                          </p>
                        )}
                        {vitalsErr && (
                          <p className="text-xs font-semibold text-[#B91C1C]" role="alert">
                            {vitalsErr}
                          </p>
                        )}
                      </div>
                    </section>
                  );
                })()}

                {/* 409 Conflict Merge Panel */}
                {(fieldConflicts.length > 0 || (conflictDiffs && conflictDiffs.length > 0)) && (
                  <div className="rounded-md border border-[#B91C1C] bg-[#FEF2F2] p-3 text-xs space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-bold text-[#991B1B]">Updated elsewhere. Review changes:</span>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            if (dirtyFields.size > 0 && !window.confirm("Discard your unsaved edits and reload latest?")) return;
                            if (selectedSession) {
                              setDraftSummary(structuredClone(selectedSession.summary_json));
                              setBaseSummary(structuredClone(selectedSession.summary_json));
                            }
                            setDirtyFields(new Set());
                            setFieldConflicts([]);
                            setConflictDiffs(null);
                            setEditingCard(null);
                            setActionErr(null);
                          }}
                          className="h-7 px-2.5 rounded border border-[#8C857B] bg-white text-[#0F172A] font-semibold"
                        >
                          Reload Latest
                        </button>
                        <button
                          type="button"
                          disabled={fieldConflicts.length > 0 || busyAction}
                          onClick={() => void handleSaveCard()}
                          className="h-7 px-2.5 rounded bg-[#0F766E] disabled:opacity-40 text-white font-semibold"
                        >
                          Keep my edits
                        </button>
                      </div>
                    </div>
                    {fieldConflicts.length > 0 && (
                      <table className="w-full border border-[#E5DCD3] bg-white text-left">
                        <thead>
                          <tr className="bg-[#FAF8F5] border-b border-[#E5DCD3] text-[11px] uppercase text-[#475569]">
                            <th className="p-2">Field</th>
                            <th className="p-2">My Value</th>
                            <th className="p-2">Server Value</th>
                            <th className="p-2">Resolve</th>
                          </tr>
                        </thead>
                        <tbody>
                          {fieldConflicts.map((c) => (
                            <tr key={c.fieldPath} className="border-b border-[#E5DCD3]">
                              <td className="p-2 font-medium">{c.label}</td>
                              <td className="p-2">{c.localValue || "—"}</td>
                              <td className="p-2">{c.serverValue || "—"}</td>
                              <td className="p-2 flex gap-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (draftSummary) {
                                      const next = structuredClone(draftSummary);
                                      if (c.fieldPath === "chief_complaint") next.chief_complaint = c.serverValue;
                                      else if (c.fieldPath.startsWith("socrates.")) {
                                        const k = c.fieldPath.slice("socrates.".length) as keyof StructuredSummary["socrates"];
                                        next.socrates[k] = c.serverValue;
                                      }
                                      setDraftSummary(next);
                                    }
                                    setFieldConflicts((list) => list.filter((x) => x.fieldPath !== c.fieldPath));
                                  }}
                                  className="h-6 px-2 rounded border border-[#8C857B] bg-white text-[11px] font-semibold"
                                >
                                  Use server
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setFieldConflicts((list) => list.filter((x) => x.fieldPath !== c.fieldPath))}
                                  className="h-6 px-2 rounded bg-[#0F766E] text-white text-[11px] font-semibold"
                                >
                                  Keep mine
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                )}

                {/* CARD 1: Chief Complaint */}
                <section className="rounded-lg border border-[#E5DCD3] overflow-hidden">
                  <div className="bg-[#FAF8F5] px-3.5 py-2 border-b border-[#E5DCD3] flex items-center justify-between">
                    <h2 className="text-[11px] uppercase font-semibold tracking-wider text-[#475569]">
                      CHIEF COMPLAINT
                    </h2>
                    {canEditOrSign && (
                      editingCard === "chief" ? (
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingCard(null);
                              setDraftSummary(structuredClone(selectedSession.summary_json));
                              setConflictDiffs(null);
                            }}
                            className="h-7 px-2.5 rounded border border-[#8C857B] bg-white text-xs font-medium"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleSaveCard()}
                            disabled={busyAction}
                            className="h-7 px-2.5 rounded bg-[#0F766E] text-white text-xs font-semibold"
                          >
                            Save
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setEditingCard("chief")}
                          className="h-7 px-2.5 rounded border border-[#8C857B] bg-white text-xs font-medium inline-flex items-center gap-1"
                        >
                          <Edit3 className="w-3 h-3" />
                          Edit
                        </button>
                      )
                    )}
                  </div>
                  <table className="w-full border-collapse">
                    <tbody>
                      <tr>
                        <td className="w-48 bg-[#FAF8F5] px-3.5 py-2.5 text-[13px] font-medium text-[#0F172A] border-r border-[#E5DCD3] align-top">
                          <span>Primary Concern</span>
                          <ProvenanceBadge entry={provByField["chief_complaint"]} />
                        </td>
                        <td className="bg-white px-3.5 py-2.5 text-[14px] text-[#0F172A] leading-relaxed">
                          {editingCard === "chief" ? (
                            <input
                              type="text"
                              value={draftSummary.chief_complaint}
                              onCompositionStart={() => { isComposingRef.current = true; }}
                              onCompositionEnd={() => { isComposingRef.current = false; }}
                              onChange={(e) => {
                                setDraftSummary({ ...draftSummary, chief_complaint: e.target.value });
                                setDirtyFields((prev) => new Set(prev).add("chief_complaint"));
                              }}
                              className="w-full h-9 px-2.5 rounded border border-[#8C857B] text-[14px]"
                            />
                          ) : (
                            draftSummary.chief_complaint || "—"
                          )}
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </section>

                {/* CARD 2: HPI (SOCRATES) */}
                <section className="rounded-lg border border-[#E5DCD3] overflow-hidden">
                  <div className="bg-[#FAF8F5] px-3.5 py-2 border-b border-[#E5DCD3] flex items-center justify-between">
                    <h2 className="text-[11px] uppercase font-semibold tracking-wider text-[#475569]">
                      HPI (SOCRATES)
                    </h2>
                    {canEditOrSign && (
                      editingCard === "socrates" ? (
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingCard(null);
                              setDraftSummary(structuredClone(selectedSession.summary_json));
                              setConflictDiffs(null);
                            }}
                            className="h-7 px-2.5 rounded border border-[#8C857B] bg-white text-xs font-medium"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleSaveCard()}
                            disabled={busyAction}
                            className="h-7 px-2.5 rounded bg-[#0F766E] text-white text-xs font-semibold"
                          >
                            Save
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setEditingCard("socrates")}
                          className="h-7 px-2.5 rounded border border-[#8C857B] bg-white text-xs font-medium inline-flex items-center gap-1"
                        >
                          <Edit3 className="w-3 h-3" />
                          Edit
                        </button>
                      )
                    )}
                  </div>
                  <table className="w-full border-collapse">
                    <tbody className="divide-y divide-[#E5DCD3]">
                      {(
                        [
                          ["site", "Site"],
                          ["onset", "Onset"],
                          ["character", "Character"],
                          ["radiation", "Radiation"],
                          ["associated", "Associated"],
                          ["timing", "Timing"],
                          ["factors", "Factors"],
                          ["severity", "Severity"],
                        ] as const
                      ).map(([key, label]) => (
                        <tr key={key}>
                          <td className="w-48 bg-[#FAF8F5] px-3.5 py-2 text-[13px] font-medium text-[#0F172A] border-r border-[#E5DCD3]">
                            <span>{label}</span>
                            <ProvenanceBadge entry={provByField[`socrates.${key}`]} />
                          </td>
                          <td className="bg-white px-3.5 py-2 text-[14px] text-[#0F172A] leading-relaxed">
                            {editingCard === "socrates" ? (
                              <input
                                type="text"
                                value={draftSummary.socrates[key]}
                                onCompositionStart={() => { isComposingRef.current = true; }}
                                onCompositionEnd={() => { isComposingRef.current = false; }}
                                onChange={(e) => {
                                  setDraftSummary({
                                    ...draftSummary,
                                    socrates: { ...draftSummary.socrates, [key]: e.target.value },
                                  });
                                  setDirtyFields((prev) => new Set(prev).add(`socrates.${key}`));
                                }}
                                className="w-full h-8 px-2.5 rounded border border-[#8C857B] text-[14px]"
                              />
                            ) : (
                              draftSummary.socrates[key] || "—"
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>

                {/* CARD 3: Ayurveda */}
                <section className="rounded-lg border border-[#E5DCD3] overflow-hidden">
                  <div className="bg-[#FAF8F5] px-3.5 py-2 border-b border-[#E5DCD3] flex items-center justify-between">
                    <h2 className="text-[11px] uppercase font-semibold tracking-wider text-[#475569]">
                      AYURVEDA ASSESSMENT
                    </h2>
                    {canEditOrSign && (
                      editingCard === "ayurveda" ? (
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingCard(null);
                              setDraftSummary(structuredClone(selectedSession.summary_json));
                              setConflictDiffs(null);
                            }}
                            className="h-7 px-2.5 rounded border border-[#8C857B] bg-white text-xs font-medium"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleSaveCard()}
                            disabled={busyAction}
                            className="h-7 px-2.5 rounded bg-[#0F766E] text-white text-xs font-semibold"
                          >
                            Save
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setEditingCard("ayurveda")}
                          className="h-7 px-2.5 rounded border border-[#8C857B] bg-white text-xs font-medium inline-flex items-center gap-1"
                        >
                          <Edit3 className="w-3 h-3" />
                          Edit
                        </button>
                      )
                    )}
                  </div>
                  <table className="w-full border-collapse">
                    <tbody className="divide-y divide-[#E5DCD3]">
                      {(
                        [
                          ["prakriti_cues", "Prakriti Cues"],
                          ["vikriti_notes", "Vikriti Notes"],
                          ["agni", "Agni"],
                          ["kostha", "Kostha"],
                          ["nidra", "Nidra"],
                          ["ahara", "Ahara"],
                          ["satva", "Satva"],
                        ] as const
                      ).map(([key, label]) => (
                        <tr key={key}>
                          <td className="w-48 bg-[#FAF8F5] px-3.5 py-2 text-[13px] font-medium text-[#0F172A] border-r border-[#E5DCD3]">
                            <span>{label}</span>
                            <ProvenanceBadge entry={provByField[`ayurveda.${key}`]} />
                          </td>
                          <td className="bg-white px-3.5 py-2 text-[14px] text-[#0F172A] leading-relaxed">
                            {editingCard === "ayurveda" ? (
                              <input
                                type="text"
                                value={draftSummary.ayurveda[key]}
                                onChange={(e) =>
                                  setDraftSummary({
                                    ...draftSummary,
                                    ayurveda: { ...draftSummary.ayurveda, [key]: e.target.value },
                                  })
                                }
                                className="w-full h-8 px-2.5 rounded border border-[#8C857B] text-[14px]"
                              />
                            ) : (
                              draftSummary.ayurveda[key] || "—"
                            )}
                          </td>
                        </tr>
                      ))}
                      {(
                        [
                          ["sara", "Sara"],
                          ["samhanana", "Samhanana"],
                          ["pramana", "Pramana"],
                          ["satmya", "Satmya"],
                          ["ahara_shakti", "Ahara-shakti"],
                          ["vyayama_shakti", "Vyayama-shakti"],
                          ["vaya", "Vaya"],
                        ] as const
                      ).map(([key, label]) => (
                        <tr key={key}>
                          <td className="w-48 bg-[#FAF8F5] px-3.5 py-2 text-[13px] font-medium text-[#0F172A] border-r border-[#E5DCD3]">
                            <span>{label}</span>
                            <ProvenanceBadge entry={provByField[`ayurveda.other_pariksha_cues.${key}`]} />
                          </td>
                          <td className="bg-white px-3.5 py-2 text-[14px] text-[#0F172A] leading-relaxed">
                            {editingCard === "ayurveda" ? (
                              <input
                                type="text"
                                value={draftSummary.ayurveda.other_pariksha_cues[key]}
                                onChange={(e) =>
                                  setDraftSummary({
                                    ...draftSummary,
                                    ayurveda: {
                                      ...draftSummary.ayurveda,
                                      other_pariksha_cues: {
                                        ...draftSummary.ayurveda.other_pariksha_cues,
                                        [key]: e.target.value,
                                      },
                                    },
                                  })
                                }
                                className="w-full h-8 px-2.5 rounded border border-[#8C857B] text-[14px]"
                              />
                            ) : (
                              draftSummary.ayurveda.other_pariksha_cues[key] || "—"
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>

                {/* CARD 3b: Clinical Coding (NAMASTE · ICD-11 TM2) & ABHA Address */}
                <section className="rounded-lg border border-[#E5DCD3] overflow-hidden">
                  <div className="bg-[#FAF8F5] px-3.5 py-2 border-b border-[#E5DCD3] flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-[11px] uppercase font-semibold tracking-wider text-[#475569]">
                      CLINICAL CODING (NAMASTE · ICD-11 TM2)
                    </h2>
                    <span className="text-[11px] font-medium text-[#475569]">
                      Doctor-selected only, not AI-generated
                    </span>
                  </div>
                  <div className="bg-white p-3.5 flex flex-col gap-3">
                    {!codebookStatus?.loaded ? (
                      <div className="text-xs text-[#475569] bg-[#FAF8F5] border border-[#E5DCD3] rounded-md px-3 py-2">
                        Coding codebook not installed.
                        {import.meta.env.VITE_ENABLE_DEBUG === "true" &&
                          typeof window !== "undefined" &&
                          new URLSearchParams(window.location.search).get("debug") === "1" && (
                            <span className="block mt-1 font-mono text-[11px]">
                              Run: python scripts/build_ayush_codebook.py
                            </span>
                          )}
                      </div>
                    ) : (
                      <div className="relative">
                        <input
                          type="text"
                          role="combobox"
                          aria-expanded={codeDropdownOpen}
                          aria-controls="ayush-code-listbox"
                          aria-activedescendant={
                            codeDropdownOpen && codeOptions[codeHighlightIdx]
                              ? `ayush-opt-${codeOptions[codeHighlightIdx].namaste_code}`
                              : undefined
                          }
                          disabled={!canEditOrSign}
                          value={codeQuery}
                          onChange={(e) => setCodeQuery(e.target.value)}
                          onKeyDown={(e) => {
                            if (!codeDropdownOpen || codeOptions.length === 0) return;
                            if (e.key === "ArrowDown") {
                              e.preventDefault();
                              setCodeHighlightIdx((i) => Math.min(codeOptions.length - 1, i + 1));
                            } else if (e.key === "ArrowUp") {
                              e.preventDefault();
                              setCodeHighlightIdx((i) => Math.max(0, i - 1));
                            } else if (e.key === "Enter") {
                              e.preventDefault();
                              const chosen = codeOptions[codeHighlightIdx];
                              if (chosen) void handleAddDualCode(chosen);
                            } else if (e.key === "Escape") {
                              setCodeDropdownOpen(false);
                            }
                          }}
                          placeholder="Search NAMASTE or TM2 code / term (min 2 chars)…"
                          className="w-full h-9 px-3 rounded-md border border-[#8C857B] text-xs text-[#0F172A] disabled:bg-[#FAF8F5]"
                        />
                        {codeDropdownOpen && codeOptions.length > 0 && (
                          <ul
                            id="ayush-code-listbox"
                            role="listbox"
                            className="absolute z-30 left-0 right-0 mt-1 max-h-52 overflow-y-auto bg-white border border-[#8C857B] rounded-md shadow-lg divide-y divide-[#E5DCD3]"
                          >
                            {codeOptions.map((opt, idx) => (
                              <li
                                key={opt.namaste_code}
                                id={`ayush-opt-${opt.namaste_code}`}
                                role="option"
                                aria-selected={idx === codeHighlightIdx}
                                onMouseDown={(e) => {
                                  e.preventDefault();
                                  void handleAddDualCode(opt);
                                }}
                                className={`px-3 py-2 text-xs cursor-pointer flex items-center justify-between gap-2 ${
                                  idx === codeHighlightIdx ? "bg-[#FAF4EE]" : "hover:bg-[#FAF8F5]"
                                }`}
                              >
                                <span className="font-medium text-[#0F172A]">
                                  NAMASTE {opt.namaste_code} ·{" "}
                                  {opt.tm2_code ? `TM2 ${opt.tm2_code}` : "no TM2 equivalent published"} ·{" "}
                                  {opt.namaste_term_en || opt.namaste_term_sa}
                                </span>
                                {opt.tm2_title && (
                                  <span className="text-[11px] text-[#475569] truncate max-w-[40%]">
                                    {opt.tm2_title}
                                  </span>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}

                    {(selectedSession.dual_codes_resolved || []).length === 0 ? (
                      <div className="text-xs text-[#475569]">No clinical codes selected.</div>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {(selectedSession.dual_codes_resolved || []).map((dc) => (
                          <span
                            key={dc.namaste_code}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[#E5DCD3] bg-[#FAF8F5] text-xs text-[#0F172A]"
                          >
                            <span>
                              NAMASTE {dc.namaste_code} ·{" "}
                              {dc.tm2_code ? `TM2 ${dc.tm2_code}` : "no TM2 equivalent published"} ·{" "}
                              {dc.namaste_term_en || dc.namaste_term_sa}
                            </span>
                            {canEditOrSign && (
                              <button
                                type="button"
                                onClick={() => void handleRemoveDualCode(dc.namaste_code)}
                                aria-label={`Remove ${dc.namaste_code}`}
                                className="text-[#475569] hover:text-[#B91C1C] font-bold px-1"
                              >
                                ×
                              </button>
                            )}
                          </span>
                        ))}
                      </div>
                    )}

                    {/* Optional ABHA address (doctor-editable while draft) */}
                    <div className="pt-2 border-t border-[#E5DCD3] flex flex-wrap items-center gap-2">
                      <label className="text-xs font-medium text-[#0F172A]" htmlFor="abha-address-input">
                        ABHA Address (optional):
                      </label>
                      {canEditOrSign ? (
                        <>
                          <input
                            id="abha-address-input"
                            type="text"
                            value={abhaDraft}
                            onChange={(e) => setAbhaDraft(e.target.value)}
                            placeholder="e.g. patient@abdm"
                            className="h-8 px-2.5 rounded border border-[#8C857B] text-xs text-[#0F172A] w-52"
                          />
                          <button
                            type="button"
                            onClick={() => void handleSaveAbha()}
                            className="h-8 px-2.5 rounded border border-[#8C857B] bg-white text-xs font-semibold text-[#0F172A]"
                          >
                            Save ABHA
                          </button>
                        </>
                      ) : (
                        <span className="text-xs text-[#0F172A] font-mono">
                          {selectedSession.abha_address || "Not recorded"}
                        </span>
                      )}
                      {abhaErr && <span className="text-xs text-[#B91C1C] font-semibold">{abhaErr}</span>}
                    </div>

                    <div className="text-[11px] text-[#475569]">
                      ICD-11 TM2 titles © WHO (CC BY-ND 3.0 IGO), kept verbatim.
                    </div>
                  </div>
                </section>

                {/* CARD 4: Past History, Allergies & Current Medications */}
                <section className="rounded-lg border border-[#E5DCD3] overflow-hidden">
                  <div className="bg-[#FAF8F5] px-3.5 py-2 border-b border-[#E5DCD3] flex items-center justify-between">
                    <h2 className="text-[11px] uppercase font-semibold tracking-wider text-[#475569]">
                      PAST HISTORY, ALLERGIES & MEDICATIONS
                    </h2>
                    {canEditOrSign && (
                      editingCard === "history" ? (
                        <div className="flex gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingCard(null);
                              setDraftSummary(structuredClone(selectedSession.summary_json));
                              setConflictDiffs(null);
                            }}
                            className="h-7 px-2.5 rounded border border-[#8C857B] bg-white text-xs font-medium"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleSaveCard()}
                            disabled={busyAction}
                            className="h-7 px-2.5 rounded bg-[#0F766E] text-white text-xs font-semibold"
                          >
                            Save
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setEditingCard("history")}
                          className="h-7 px-2.5 rounded border border-[#8C857B] bg-white text-xs font-medium inline-flex items-center gap-1"
                        >
                          <Edit3 className="w-3 h-3" />
                          Edit
                        </button>
                      )
                    )}
                  </div>
                  <table className="w-full border-collapse">
                    <tbody className="divide-y divide-[#E5DCD3]">
                      {(
                        [
                          ["past_history", "Past History"],
                          ["allergies", "Allergies"],
                          ["current_medications", "Current Medications"],
                        ] as const
                      ).map(([key, label]) => (
                        <tr key={key}>
                          <td className="w-48 bg-[#FAF8F5] px-3.5 py-2 text-[13px] font-medium text-[#0F172A] border-r border-[#E5DCD3]">
                            <span>{label}</span>
                            <ProvenanceBadge entry={provByField[key] || provByField[`${key}[0]`]} />
                          </td>
                          <td className="bg-white px-3.5 py-2 text-[14px] text-[#0F172A] leading-relaxed">
                            {editingCard === "history" ? (
                              <input
                                type="text"
                                value={
                                  draftSummary[key].length === 1 && draftSummary[key][0] === "NONE_REPORTED"
                                    ? "None reported"
                                    : draftSummary[key].join(", ")
                                }
                                onChange={(e) => {
                                  const raw = e.target.value;
                                  const items =
                                    raw.trim().toLowerCase() === "none reported"
                                      ? ["NONE_REPORTED"]
                                      : raw
                                          .split(",")
                                          .map((x) => x.trim())
                                          .filter(Boolean);
                                  setDraftSummary({ ...draftSummary, [key]: items });
                                }}
                                className="w-full h-8 px-2.5 rounded border border-[#8C857B] text-[14px]"
                              />
                            ) : (
                              formatListDisplay(draftSummary[key])
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>

                {/* CARD 5: Prescription / Lab Timeline Table (Newest First) */}
                <section ref={timelineRef} className="rounded-lg border border-[#E5DCD3] overflow-hidden">
                  <div className="bg-[#FAF8F5] px-3.5 py-2 border-b border-[#E5DCD3] flex items-center justify-between">
                    <h2 className="text-[11px] uppercase font-semibold tracking-wider text-[#475569]">
                      PRESCRIPTION & LAB TIMELINE
                    </h2>
                  </div>

                  {selectedSession.ocr_json.documents.length === 0 ? (
                    <div className="p-4 text-xs text-[#475569] bg-white">
                      No scanned prescriptions or lab reports attached.
                    </div>
                  ) : (
                    <div className="overflow-x-auto bg-white">
                      <table className="w-full border-collapse text-left">
                        <thead>
                          <tr className="bg-[#FAF8F5] border-b border-[#E5DCD3] text-[11px] uppercase font-semibold tracking-wider text-[#475569]">
                            <th className="px-3 py-2">Date</th>
                            <th className="px-3 py-2">Type</th>
                            <th className="px-3 py-2">Item</th>
                            <th className="px-3 py-2">Dose / Frequency</th>
                            <th className="px-3 py-2">Duration</th>
                            <th className="px-3 py-2">Review Status</th>
                            <th className="px-3 py-2">Actions</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#E5DCD3] text-[13px]">
                          {selectedSession.ocr_json.documents
                            .flatMap((doc, dIdx) => [
                              ...doc.medications
                                .filter((m) => m.review_status !== "rejected")
                                .map((m, mIdx) => {
                                  const isPending = m.review_status === "pending";
                                  const isLowConf = m.confidence < 0.8;
                                  const isEditing = Boolean(m.item_id && editingOcrId === m.item_id);
                                  return (
                                    <tr
                                      key={m.item_id || `m-${dIdx}-${mIdx}`}
                                      id={m.item_id ? `ocr-item-${m.item_id}` : undefined}
                                      tabIndex={-1}
                                      className={
                                        isPending
                                          ? "border-l-[3px] border-dashed border-l-[#D97706] bg-[#FFFBEB]/40"
                                          : "opacity-85"
                                      }
                                    >
                                      <td className="px-3 py-2 tabular-nums text-xs text-[#475569]">
                                        {m.date_unknown ? (
                                          <span className="italic">Date unknown</span>
                                        ) : (
                                          m.date_original || doc.date || "—"
                                        )}
                                      </td>
                                      <td className="px-3 py-2 text-xs">{doc.type || "Rx"}</td>
                                      <td className="px-3 py-2 font-medium">
                                        {isEditing ? (
                                          <input
                                            type="text"
                                            value={ocrEditDraft.name || ""}
                                            onChange={(e) => setOcrEditDraft({ ...ocrEditDraft, name: e.target.value })}
                                            className="h-8 px-2 rounded border border-[#8C857B] text-xs w-36"
                                          />
                                        ) : (
                                          <span>
                                            {m.name || "Illegible"}
                                            {isLowConf && (
                                              <span className="ml-1.5 text-[11px] font-normal text-[#B45309]">
                                                ({Math.round(m.confidence * 100)}% conf)
                                              </span>
                                            )}
                                          </span>
                                        )}
                                      </td>
                                      <td className="px-3 py-2">
                                        {isEditing ? (
                                          <div className="flex gap-1">
                                            <input
                                              type="text"
                                              value={ocrEditDraft.dosage || ""}
                                              onChange={(e) => setOcrEditDraft({ ...ocrEditDraft, dosage: e.target.value })}
                                              placeholder="Dose"
                                              className="h-8 px-2 rounded border border-[#8C857B] text-xs w-20"
                                            />
                                            <input
                                              type="text"
                                              value={ocrEditDraft.frequency || ""}
                                              onChange={(e) => setOcrEditDraft({ ...ocrEditDraft, frequency: e.target.value })}
                                              placeholder="Freq"
                                              className="h-8 px-2 rounded border border-[#8C857B] text-xs w-20"
                                            />
                                          </div>
                                        ) : (
                                          [m.dosage, m.frequency_expanded || m.frequency].filter(Boolean).join(" · ") || "—"
                                        )}
                                      </td>
                                      <td className="px-3 py-2 text-xs">{m.duration || "—"}</td>
                                      <td className="px-3 py-2 text-xs">
                                        <span
                                          className={`px-2 py-0.5 rounded font-semibold ${
                                            isPending
                                              ? "bg-[#FFFBEB] text-[#92400E]"
                                              : "bg-[#ECFDF5] text-[#065F46]"
                                          }`}
                                        >
                                          {isPending ? "Unverified" : m.review_status}
                                        </span>
                                      </td>
                                      <td className="px-3 py-2">
                                        {isEditing && m.item_id ? (
                                          <div className="flex items-center gap-1">
                                            <select
                                              value={ocrMedStatusDraft}
                                              onChange={(e) => setOcrMedStatusDraft(e.target.value as MedicationFhirStatus)}
                                              className="h-7 px-1 rounded border border-[#8C857B] text-xs"
                                            >
                                              <option value="unknown">unknown</option>
                                              <option value="active">active</option>
                                              <option value="completed">completed</option>
                                              <option value="stopped">stopped</option>
                                            </select>
                                            <button
                                              type="button"
                                              onClick={() => void handleOcrAction(m.item_id!, "edited", ocrEditDraft, ocrMedStatusDraft)}
                                              className="h-7 px-2 rounded bg-[#0F766E] text-white text-xs font-semibold"
                                            >
                                              Save
                                            </button>
                                            <button
                                              type="button"
                                              onClick={() => setEditingOcrId(null)}
                                              className="h-7 px-2 rounded border border-[#8C857B] text-xs"
                                            >
                                              Cancel
                                            </button>
                                          </div>
                                        ) : (
                                          m.item_id && (
                                            <div className="flex items-center gap-1">
                                              <button
                                                type="button"
                                                onClick={() => void handleOcrAction(m.item_id!, "verified")}
                                                className="h-7 px-2 rounded border border-[#8C857B] hover:bg-[#ECFDF5] text-xs font-medium inline-flex items-center gap-1"
                                              >
                                                <Check className="w-3 h-3" />
                                                Verify
                                              </button>
                                              <button
                                                type="button"
                                                onClick={() => startEditMed(m)}
                                                className="h-7 px-2 rounded border border-[#8C857B] hover:bg-[#FAF8F5] text-xs font-medium"
                                              >
                                                Edit
                                              </button>
                                              <button
                                                type="button"
                                                onClick={() => void handleOcrAction(m.item_id!, "rejected")}
                                                className="h-7 px-2 rounded border border-[#8C857B] hover:bg-[#FEF2F2] text-xs font-medium"
                                              >
                                                Reject
                                              </button>
                                            </div>
                                          )
                                        )}
                                      </td>
                                    </tr>
                                  );
                                }),
                              ...doc.key_findings
                                .filter((kf) => kf.review_status !== "rejected")
                                .map((kf, fIdx) => {
                                  const isPending = kf.review_status === "pending";
                                  const isEditing = Boolean(kf.item_id && editingOcrId === kf.item_id);
                                  return (
                                    <tr
                                      key={kf.item_id || `f-${dIdx}-${fIdx}`}
                                      className={
                                        isPending
                                          ? "border-l-[3px] border-dashed border-l-[#D97706] bg-[#FFFBEB]/40"
                                          : ""
                                      }
                                    >
                                      <td className="px-3 py-2 tabular-nums text-xs text-[#475569]">
                                        {doc.date || "—"}
                                      </td>
                                      <td className="px-3 py-2 text-xs">Lab</td>
                                      <td className="px-3 py-2 font-medium">
                                        {isEditing ? (
                                          <input
                                            type="text"
                                            value={ocrEditDraft.name || ""}
                                            onChange={(e) => setOcrEditDraft({ ...ocrEditDraft, name: e.target.value })}
                                            className="h-8 px-2 rounded border border-[#8C857B] text-xs w-36"
                                          />
                                        ) : (
                                          kf.name || "Finding"
                                        )}
                                      </td>
                                      <td className="px-3 py-2">
                                        {isEditing ? (
                                          <div className="flex gap-1">
                                            <input
                                              type="text"
                                              value={ocrEditDraft.value || ""}
                                              onChange={(e) => setOcrEditDraft({ ...ocrEditDraft, value: e.target.value })}
                                              className="h-8 px-2 rounded border border-[#8C857B] text-xs w-20"
                                            />
                                            <input
                                              type="text"
                                              value={ocrEditDraft.unit || ""}
                                              onChange={(e) => setOcrEditDraft({ ...ocrEditDraft, unit: e.target.value })}
                                              className="h-8 px-2 rounded border border-[#8C857B] text-xs w-16"
                                            />
                                          </div>
                                        ) : (
                                          [kf.value, kf.unit, kf.flag ? `(${kf.flag})` : ""].filter(Boolean).join(" ") || "—"
                                        )}
                                      </td>
                                      <td className="px-3 py-2 text-xs">{kf.reference_range || "—"}</td>
                                      <td className="px-3 py-2 text-xs">
                                        <span
                                          className={`px-2 py-0.5 rounded font-semibold ${
                                            isPending
                                              ? "bg-[#FFFBEB] text-[#92400E]"
                                              : "bg-[#ECFDF5] text-[#065F46]"
                                          }`}
                                        >
                                          {isPending ? "Unverified" : kf.review_status}
                                        </span>
                                      </td>
                                      <td className="px-3 py-2">
                                        {isEditing && kf.item_id ? (
                                          <div className="flex items-center gap-1">
                                            <button
                                              type="button"
                                              onClick={() => void handleOcrAction(kf.item_id!, "edited", ocrEditDraft)}
                                              className="h-7 px-2 rounded bg-[#0F766E] text-white text-xs font-semibold"
                                            >
                                              Save
                                            </button>
                                            <button
                                              type="button"
                                              onClick={() => setEditingOcrId(null)}
                                              className="h-7 px-2 rounded border border-[#8C857B] text-xs"
                                            >
                                              Cancel
                                            </button>
                                          </div>
                                        ) : (
                                          kf.item_id && (
                                            <div className="flex items-center gap-1">
                                              <button
                                                type="button"
                                                onClick={() => void handleOcrAction(kf.item_id!, "verified")}
                                                className="h-7 px-2 rounded border border-[#8C857B] hover:bg-[#ECFDF5] text-xs font-medium inline-flex items-center gap-1"
                                              >
                                                <Check className="w-3 h-3" />
                                                Verify
                                              </button>
                                              <button
                                                type="button"
                                                onClick={() => startEditFinding(kf)}
                                                className="h-7 px-2 rounded border border-[#8C857B] hover:bg-[#FAF8F5] text-xs font-medium"
                                              >
                                                Edit
                                              </button>
                                              <button
                                                type="button"
                                                onClick={() => void handleOcrAction(kf.item_id!, "rejected")}
                                                className="h-7 px-2 rounded border border-[#8C857B] hover:bg-[#FEF2F2] text-xs font-medium"
                                              >
                                                Reject
                                              </button>
                                            </div>
                                          )
                                        )}
                                      </td>
                                    </tr>
                                  );
                                }),
                            ])}
                        </tbody>
                      </table>

                      {ocrStats.rejected > 0 && (
                        <div className="border-t border-[#E5DCD3] px-3 py-2 bg-[#FAF8F5]">
                          <button
                            type="button"
                            onClick={() => setShowRejected((v) => !v)}
                            className="text-xs font-semibold text-[#475569] inline-flex items-center gap-1"
                          >
                            {showRejected ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                            Rejected ({ocrStats.rejected})
                          </button>
                          {showRejected && (
                            <ul className="mt-1.5 space-y-1 text-xs text-[#475569]">
                              {selectedSession.ocr_json.documents.flatMap((d) => [
                                ...d.medications
                                  .filter((m) => m.review_status === "rejected")
                                  .map((m, i) => (
                                    <li key={`rm-${i}`} className="line-through">
                                      Med: {m.name} {m.dosage} ({m.reviewed_by || "doctor"})
                                    </li>
                                  )),
                                ...d.key_findings
                                  .filter((kf) => kf.review_status === "rejected")
                                  .map((kf, i) => (
                                    <li key={`rf-${i}`} className="line-through">
                                      Lab: {kf.name} {kf.value} ({kf.reviewed_by || "doctor"})
                                    </li>
                                  )),
                              ])}
                            </ul>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </section>

                {/* CARD 6: Lab Trends */}
                {(() => {
                  const { trends, unverifiedCount } = computeLabTrends(selectedSession.ocr_json.documents);
                  const visibleTrends = showAllTrends ? trends : trends.slice(0, 6);
                  return (
                    <section className="rounded-lg border border-[#E5DCD3] overflow-hidden">
                      <div className="bg-[#FAF8F5] px-3.5 py-2 border-b border-[#E5DCD3] flex flex-wrap items-center justify-between gap-2">
                        <h2 className="text-[11px] uppercase font-semibold tracking-wider text-[#475569]">
                          LAB TRENDS (VERIFIED RESULTS)
                        </h2>
                        {unverifiedCount > 0 && (
                          <span className="text-[11px] font-medium text-[#92400E]">
                            {unverifiedCount} unverified results not included
                          </span>
                        )}
                      </div>
                      <div className="bg-white p-3.5 text-xs space-y-2">
                        {trends.length === 0 ? (
                          <div className="text-[#475569]">
                            No multi-date verified numeric lab trends available.
                          </div>
                        ) : (
                          <>
                            <ul className="divide-y divide-[#E5DCD3]">
                              {visibleTrends.map((tr) => (
                                <li key={tr.key} className="py-1.5 flex flex-wrap items-center justify-between gap-2 tabular-nums">
                                  <span className="font-medium text-[#0F172A]">{tr.deltaText}</span>
                                  <span className="text-[11px] text-[#475569]">{tr.dateRange}</span>
                                </li>
                              ))}
                            </ul>
                            {trends.length > 6 && (
                              <button
                                type="button"
                                onClick={() => setShowAllTrends((v) => !v)}
                                className="text-xs font-semibold text-[#0F766E] underline"
                              >
                                {showAllTrends ? "Show fewer" : `Show all (${trends.length})`}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </section>
                  );
                })()}
              </div>
            </div>
          )}
        </main>

        {/* Right Review Rail (320px on >=1280px) */}
        <aside className="hidden xl:flex w-[320px] shrink-0 bg-white rounded-lg border border-[#E5DCD3] shadow-xs min-h-0 overflow-y-auto overscroll-contain flex-col">
          {reviewRailContent}
        </aside>
      </div>

      {/* Queue Slide-Over Drawer (<1024px) */}
      {queueDrawerOpen && (
        <div className="fixed inset-0 z-40 bg-slate-900/40 flex lg:hidden">
          <div className="w-[300px] max-w-[85vw] h-full bg-white border-r border-[#E5DCD3] flex flex-col">
            <div className="px-3 py-2 border-b border-[#E5DCD3] flex justify-end">
              <button
                type="button"
                onClick={() => setQueueDrawerOpen(false)}
                className="h-8 px-2.5 rounded border border-[#8C857B] text-xs font-semibold"
              >
                Close
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto">{queueContent}</div>
          </div>
        </div>
      )}

      {/* Review Rail Slide-Over Drawer (<1280px) */}
      {railDrawerOpen && (
        <div className="fixed inset-0 z-40 bg-slate-900/40 flex justify-end xl:hidden">
          <div className="w-[320px] max-w-[90vw] h-full bg-white border-l border-[#E5DCD3] flex flex-col">
            <div className="px-3 py-2 border-b border-[#E5DCD3] flex items-center justify-between">
              <span className="text-[11px] uppercase font-semibold tracking-wider text-[#475569]">
                GOVERNANCE & REVIEW
              </span>
              <button
                type="button"
                onClick={() => setRailDrawerOpen(false)}
                className="h-8 px-2.5 rounded border border-[#8C857B] text-xs font-semibold"
              >
                Close
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto">{reviewRailContent}</div>
          </div>
        </div>
      )}

      {/* Unsaved Changes Switch Guard Modal */}
      {pendingSwitchId && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="bg-white rounded-lg border border-[#E5DCD3] max-w-md w-full p-5 space-y-4 shadow-xl">
            <h3 className="text-base font-bold text-[#0F172A]">Unsaved Changes</h3>
            <p className="text-sm text-[#475569]">
              You have unsaved clinical note edits. Save before switching patients?
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingSwitchId(null)}
                className="h-9 px-3 rounded-md border border-[#8C857B] text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => completeSwitchSession(pendingSwitchId)}
                className="h-9 px-3 rounded-md border border-[#8C857B] text-xs font-semibold text-[#B91C1C]"
              >
                Discard & Switch
              </button>
              <button
                type="button"
                disabled={busyAction}
                onClick={async () => {
                  const ok = await handleSaveCard();
                  if (ok && pendingSwitchId) {
                    completeSwitchSession(pendingSwitchId);
                  } else {
                    setPendingSwitchId(null);
                  }
                }}
                className="h-9 px-4 rounded-md bg-[#0F766E] hover:bg-[#115E59] text-white text-xs font-semibold"
              >
                Save & Switch
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Inline 401 Re-login Modal (preserves unsaved edits in memory) */}
      {reloginOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <form
            onSubmit={handleRelogin}
            className="bg-white rounded-lg border border-[#E5DCD3] max-w-sm w-full p-5 space-y-4 shadow-xl"
          >
            <div className="flex items-center gap-2.5">
              <Lock className="w-5 h-5 text-[#B45309]" />
              <div>
                <h3 className="text-base font-bold text-[#0F172A]">Session Expired</h3>
                <p className="text-xs text-[#475569]">
                  Re-enter access code to resume. Unsaved edits are preserved.
                </p>
              </div>
            </div>
            <input
              type="password"
              value={reloginCode}
              onChange={(e) => setReloginCode(e.target.value)}
              placeholder="Access code"
              required
              autoFocus
              className="w-full h-10 px-3 rounded-md border border-[#8C857B] text-sm"
            />
            {reloginErr && <p className="text-xs text-[#B91C1C] font-semibold">{reloginErr}</p>}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setReloginOpen(false)}
                className="h-9 px-3 rounded-md border border-[#8C857B] text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="h-9 px-4 rounded-md bg-[#0F766E] hover:bg-[#115E59] text-white text-xs font-semibold"
              >
                Sign In & Resume
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Pending OCR Warning Dialog */}
      {confirmPendingOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="bg-white rounded-lg border border-[#E5DCD3] max-w-md w-full p-5 space-y-4">
            <h3 className="text-base font-bold text-[#0F172A]">Unreviewed OCR Items</h3>
            <p className="text-sm text-[#475569]">
              {ocrStats.pending} unreviewed item(s) will be excluded from the FHIR export. Proceed with signing?
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmPendingOpen(false)}
                className="h-9 px-4 rounded-md border border-[#8C857B] text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmPendingOpen(false);
                  void executeApprove(false);
                }}
                className="h-9 px-4 rounded-md bg-[#0F766E] text-white text-xs font-semibold"
              >
                Confirm & Sign
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Acknowledge & Sign Dialog */}
      {confirmAckSignOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="bg-white rounded-lg border border-[#E5DCD3] max-w-md w-full p-5 space-y-4">
            <h3 className="text-base font-bold text-[#0F172A]">Acknowledge and sign?</h3>
            <p className="text-sm text-[#475569]">
              This session has an unacknowledged red flag. Signing will acknowledge the alert as{" "}
              <strong>{doctorName}</strong> and approve the encounter.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmAckSignOpen(false)}
                className="h-9 px-4 rounded-md border border-[#8C857B] text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmAckSignOpen(false);
                  void executeApprove(true);
                }}
                className="h-9 px-4 rounded-md bg-[#0F766E] text-white text-xs font-semibold"
              >
                Acknowledge & Sign
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Idle Lock Modal */}
      {isLocked && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <form
            onSubmit={handleUnlock}
            className="bg-white rounded-lg border border-[#E5DCD3] max-w-sm w-full p-5 space-y-4 shadow-xl"
          >
            <div className="flex items-center gap-2.5">
              <Lock className="w-5 h-5 text-[#0F766E]" />
              <div>
                <h3 className="text-base font-bold text-[#0F172A]">Session Locked</h3>
                <p className="text-xs text-[#475569]">Re-enter access code for {doctorName}</p>
              </div>
            </div>
            <input
              type="password"
              value={unlockCode}
              onChange={(e) => setUnlockCode(e.target.value)}
              placeholder="Access code"
              required
              autoFocus
              className="w-full h-10 px-3 rounded-md border border-[#8C857B] text-sm"
            />
            {unlockError && <p className="text-xs text-[#B91C1C] font-semibold">{unlockError}</p>}
            <button
              type="submit"
              className="w-full h-10 rounded-md bg-[#0F766E] hover:bg-[#115E59] text-white text-sm font-semibold"
            >
              Unlock
            </button>
          </form>
        </div>
      )}

      {/* FHIR R4 Export Modal */}
      {fhirModalOpen && selectedSession && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setFhirModalOpen(false);
              fhirTriggerRef.current?.focus();
            }
          }}
        >
          <div className="bg-white rounded-lg border border-[#E5DCD3] max-w-2xl w-full max-h-[90vh] flex flex-col overflow-hidden shadow-xl">
            <div className="px-5 py-3.5 border-b border-[#E5DCD3] flex items-center justify-between bg-[#FAF8F5]">
              <h3 className="font-bold text-base">Export FHIR R4 Bundle — {selectedSession.token}</h3>
              <button
                type="button"
                autoFocus
                onClick={() => {
                  setFhirModalOpen(false);
                  fhirTriggerRef.current?.focus();
                }}
                className="text-xs font-semibold text-[#475569] hover:text-[#0F172A] focus:outline-none focus:ring-2 focus:ring-[#0F766E] rounded px-1.5 py-0.5"
              >
                Close
              </button>
            </div>

            <div className="p-5 overflow-y-auto flex flex-col gap-4">
              {isPublicFhir && (
                <div className="p-3.5 rounded-md bg-[#FFFBEB] border border-[#FCD34D] text-[#92400E] text-xs">
                  <strong>Public Sandbox Notice:</strong> <code>hapi.fhir.org</code> / unlisted hosts are treated as public FHIR R4 sandboxes.
                  Export demo data only.
                  <label className="mt-2 flex items-center gap-2 font-semibold cursor-pointer">
                    <input
                      type="checkbox"
                      checked={confirmSandbox}
                      onChange={(e) => setConfirmSandbox(e.target.checked)}
                      className="w-4 h-4 accent-[#0F766E]"
                    />
                    <span>I confirm this session contains demo-only data for public sandbox export.</span>
                  </label>
                </div>
              )}

              <div className="p-3 rounded-md bg-[#FAF8F5] border border-[#E5DCD3] text-xs text-[#0F172A]">
                <label className="flex items-center gap-2 font-semibold cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isTrustedFhirHost ? includeAbha : false}
                    disabled={!isTrustedFhirHost}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setIncludeAbha(next);
                      void loadFhirPreview(selectedSession.id, next);
                    }}
                    className="w-4 h-4 accent-[#0F766E]"
                  />
                  <span>Include ABHA address</span>
                </label>
                {!isTrustedFhirHost && (
                  <p className="mt-1 text-[11px] text-[#475569]">ABHA omitted for public sandbox</p>
                )}
              </div>

              {fhirResult && (
                <div
                  className={`p-3 rounded-md border text-xs ${
                    fhirResult.ok
                      ? "bg-[#ECFDF5] border-[#A7F3D0] text-[#065F46]"
                      : "bg-[#FEF2F2] border-[#FECACA] text-[#991B1B]"
                  }`}
                >
                  {fhirResult.ok ? (
                    <div className="space-y-1">
                      <div>
                        <strong>Exported!</strong> Server Bundle ID: <code>{fhirResult.bundle_id}</code>
                      </div>
                      {fhirResult.ocr_items_excluded && (
                        <div>
                          OCR items excluded: {fhirResult.ocr_items_excluded.pending} pending,{" "}
                          {fhirResult.ocr_items_excluded.rejected} rejected.
                        </div>
                      )}
                      {fhirResult.resource_locations && fhirResult.resource_locations.length > 0 && (
                        <div className="font-mono text-[11px] break-all">
                          Resources: {fhirResult.resource_locations.join(", ")}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div>
                      <strong>Export error:</strong> {fhirResult.error}
                    </div>
                  )}
                </div>
              )}

              {fhirResult?.bundle && (
                <pre className="bg-[#0F172A] text-[#F8FAFC] p-3.5 rounded-md text-xs overflow-x-auto max-h-64">
                  {JSON.stringify(fhirResult.bundle, null, 2)}
                </pre>
              )}
            </div>

            <div className="px-5 py-3 border-t border-[#E5DCD3] flex flex-wrap items-center justify-end gap-2 bg-[#FAF8F5]">
              {fhirResult?.bundle && (
                <button
                  type="button"
                  onClick={() => downloadBundleJson(fhirResult.bundle!, selectedSession.token)}
                  className="h-9 px-3.5 rounded-md border border-[#8C857B] bg-white text-xs font-semibold inline-flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download JSON</span>
                </button>
              )}
              {fhirResult?.document_bundle && (
                <button
                  type="button"
                  onClick={() =>
                    downloadBundleJson(fhirResult.document_bundle!, selectedSession.token, "abdm-document-bundle")
                  }
                  className="h-9 px-3.5 rounded-md border border-[#8C857B] bg-white text-xs font-semibold inline-flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>ABDM Document Bundle</span>
                </button>
              )}
              <button
                type="button"
                onClick={handleRunFhirExport}
                disabled={busyAction || (isPublicFhir && !confirmSandbox)}
                className="h-9 px-4 rounded-md bg-[#0F766E] hover:bg-[#115E59] disabled:opacity-40 text-white text-xs font-semibold"
              >
                {busyAction ? "Exporting…" : "Send to FHIR Server"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Sign Confirmation Dialog */}
      {signDialogOpen && selectedSession && (
        <div
          className="fixed inset-0 z-50 bg-[#0F172A]/60 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Approve and sign encounter"
        >
          <form
            onSubmit={handleConfirmSignDialog}
            className="w-full max-w-md bg-white rounded-lg border border-[#E5DCD3] shadow-lg p-5 flex flex-col gap-3"
          >
            <h2 className="text-sm font-bold text-[#0F172A]">Approve &amp; Sign Encounter ({selectedSession.token})</h2>
            <p className="text-xs text-[#475569]">
              {signDialogName.trim()
                ? `Signing as ${signDialogName.trim()}${signDialogHpr.trim() ? ` · ${signDialogHpr.trim()}` : ""}`
                : requireSignerName
                ? "Enter your clinician name to sign."
                : "Signing (access-code session, no name recorded)"}
            </p>
            <label className="flex flex-col gap-1 text-xs font-medium text-[#0F172A]">
              Signer Name {requireSignerName ? "(required)" : "(optional)"}
              <input
                type="text"
                value={signDialogName}
                onChange={(e) => setSignDialogName(e.target.value)}
                placeholder="e.g. Dr. Sharma"
                required={requireSignerName}
                autoFocus
                className="h-9 px-3 rounded-md border border-[#8C857B] text-sm text-[#0F172A]"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs font-medium text-[#0F172A]">
              HPR ID / Registration No. (optional)
              <input
                type="text"
                value={signDialogHpr}
                onChange={(e) => setSignDialogHpr(e.target.value)}
                placeholder="e.g. HPR-12-3456"
                maxLength={40}
                className="h-9 px-3 rounded-md border border-[#8C857B] text-sm text-[#0F172A]"
              />
            </label>
            {signDialogErr && (
              <p className="text-xs font-semibold text-[#B91C1C]" role="alert">
                {signDialogErr}
              </p>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setSignDialogOpen(false)}
                className="h-9 px-3.5 rounded-md border border-[#8C857B] text-xs font-semibold text-[#0F172A]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={busyAction}
                className="h-9 px-4 rounded-md bg-[#0F766E] hover:bg-[#115E59] disabled:opacity-40 text-white text-xs font-semibold"
              >
                {busyAction ? "Signing…" : "Confirm & Sign"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
