import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useMotionValue } from "framer-motion";
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  ChevronRight,
  Globe,
  Info,
  Mic,
  MicOff,
  Pause,
  Play,
  RotateCcw,
  Send,
  Settings,
  ShieldCheck,
  SkipForward,
  Volume2,
  X,
} from "lucide-react";
import { api, makeClientRequestId } from "../api";
import { DigitalHumanAvatar } from "../components/DigitalHumanAvatar";
import { BodyZoneId, InteractiveBodyMap } from "../components/InteractiveBodyMap";
import { LANGUAGE_LIST, TRANSLATIONS } from "../i18n";
import type {
  AvatarState,
  ClinicalMode,
  ConfirmationCard,
  DoctorPreference,
  InputType,
  InterviewStage,
  LanguageCode,
  PatientGender,
} from "../types";
import { KioskAudioController } from "../utils/audio";
import { compressAndStripExif } from "../utils/image";
import { ttsPrefetch, type FixedPromptId } from "../utils/ttsPrefetch";

const AGE_RANGE_CHIPS = ["<18", "18-30", "31-45", "46-60", "61+"] as const;

function parseIndicAgeInput(raw: string): { valid: boolean; canonical: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { valid: false, canonical: null };
  let out = "";
  for (const ch of trimmed.normalize("NFC")) {
    const cp = ch.codePointAt(0) ?? 0;
    // ASCII 0-9, Devanagari 0x0966-0x096F, Kannada 0x0CE6-0x0CEF, Tamil 0x0BE6-0x0BEF, Telugu 0x0C66-0x0C6F
    if (cp >= 0x30 && cp <= 0x39) out += String.fromCharCode(cp);
    else if (cp >= 0x0966 && cp <= 0x096f) out += String(cp - 0x0966);
    else if (cp >= 0x0ce6 && cp <= 0x0cef) out += String(cp - 0x0ce6);
    else if (cp >= 0x0be6 && cp <= 0x0bef) out += String(cp - 0x0be6);
    else if (cp >= 0x0c66 && cp <= 0x0c6f) out += String(cp - 0x0c66);
    else return { valid: false, canonical: null };
  }
  const num = Number(out);
  if (!Number.isInteger(num) || num < 0 || num > 120) {
    return { valid: false, canonical: null };
  }
  return { valid: true, canonical: String(num) };
}

type KioskStep = "LANGUAGE" | "CONSENT" | "INTERVIEW" | "CONFIRM" | "SCAN" | "WIPE";

const STAGE_INDEX: Record<InterviewStage, number> = {
  CHIEF_COMPLAINT: 0,
  CLINICAL_PROBING: 1,
  HISTORY_ALLERGIES: 2,
  READY_FOR_SUMMARY: 3,
};

function parseMode(raw: string | null): ClinicalMode {
  if (raw === "Allopathy" || raw === "Ayurveda" || raw === "Integrated") return raw;
  return "Integrated";
}

export const KioskPage: React.FC = () => {
  const [searchParams] = useSearchParams();
  const debugAllowed = import.meta.env.VITE_ENABLE_DEBUG === "true";
  const isDemo = debugAllowed && searchParams.get("demo") === "1";
  const isDebug = debugAllowed && searchParams.get("debug") === "1";
  const brandName = (import.meta.env.VITE_BRAND_NAME as string | undefined)?.trim() || "Vaani Sutra";
  const clinicalMode = useMemo(() => parseMode(searchParams.get("mode")), [searchParams]);

  // Orientation & visualViewport tracking (no scroll, mobile keyboard safe)
  const [vp, setVp] = useState<{ w: number; h: number; kbOpen: boolean }>(() => ({
    w: typeof window !== "undefined" ? window.innerWidth : 1024,
    h: typeof window !== "undefined" ? window.innerHeight : 768,
    kbOpen: false,
  }));

  useEffect(() => {
    const updateVp = () => {
      const w = window.visualViewport?.width ?? window.innerWidth;
      const h = window.visualViewport?.height ?? window.innerHeight;
      const kbOpen = window.visualViewport ? h < window.innerHeight * 0.78 : false;
      setVp({ w, h, kbOpen });
    };
    updateVp();
    window.addEventListener("resize", updateVp);
    window.visualViewport?.addEventListener("resize", updateVp);
    window.visualViewport?.addEventListener("scroll", updateVp);
    return () => {
      window.removeEventListener("resize", updateVp);
      window.visualViewport?.removeEventListener("resize", updateVp);
      window.visualViewport?.removeEventListener("scroll", updateVp);
    };
  }, []);

  const isLandscape = vp.w / Math.max(1, vp.h) >= 1.25;
  const layoutMode: "landscape" | "stacked" = isLandscape ? "landscape" : "stacked";

  // Backdrop state
  const [bgMissing, setBgMissing] = useState(false);

  // Kiosk flow state
  const [step, setStep] = useState<KioskStep>("LANGUAGE");
  const [language, setLanguage] = useState<LanguageCode>("en");
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [stage, setStage] = useState<InterviewStage>("CHIEF_COMPLAINT");
  const [subtitle, setSubtitle] = useState<string>(TRANSLATIONS.en.chooseLanguage);
  const [quickReplies, setQuickReplies] = useState<string[]>([]);
  const [inputType, setInputType] = useState<InputType>("chips");
  const [typedText, setTypedText] = useState("");
  const [isInputFocused, setIsInputFocused] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [isAlert, setIsAlert] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Top bar popovers & modals
  const [gearOpen, setGearOpen] = useState(false);
  const [noticeOpen, setNoticeOpen] = useState(false);
  const [startOverOpen, setStartOverOpen] = useState(false);

  // Severity 3-step scale (1..10)
  const [severityBand, setSeverityBand] = useState<"mild" | "moderate" | "severe">("moderate");
  const [severityValue, setSeverityValue] = useState<number>(5);

  // Confirmation & Scan & Wipe
  const [confirmationCard, setConfirmationCard] = useState<ConfirmationCard | null>(null);
  const [correctionMode, setCorrectionMode] = useState(false);
  const [correctionUsed, setCorrectionUsed] = useState(false);
  const [scanCount, setScanCount] = useState(0);
  const [isUploadingScan, setIsUploadingScan] = useState(false);
  const [wipeCountdown, setWipeCountdown] = useState<number>(5);
  const [tokenPauseMaxSec, setTokenPauseMaxSec] = useState<number>(30);
  const [wipePaused, setWipePaused] = useState<boolean>(false);
  const [pauseUsedSec, setPauseUsedSec] = useState<number>(0);
  const [submitConfirmed, setSubmitConfirmed] = useState<boolean>(false);
  const [docPrefChosen, setDocPrefChosen] = useState<DoctorPreference | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== "undefined" ? navigator.onLine : true
  );
  const [retryAvailable, setRetryAvailable] = useState<boolean>(false);
  const pendingRetryRef = useRef<(() => Promise<void>) | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const objectUrlsRef = useRef<string[]>([]);

  // Demographics & Doctor Preference state
  const [demoAgeInput, setDemoAgeInput] = useState("");
  const [demoAgeRange, setDemoAgeRange] = useState<string | null>(null);
  const [demoGender, setDemoGender] = useState<PatientGender | null>(null);
  const [docPrefSubmitted, setDocPrefSubmitted] = useState(false);
  const stepMountMsRef = useRef<number>(0);

  // Avatar & Audio & Body Map
  const [avatarState, setAvatarState] = useState<AvatarState>("idle");
  const [debugOverride, setDebugOverride] = useState<AvatarState | null>(null);
  const [forceSvgFallback, setForceSvgFallback] = useState(false);
  const [speechAudio, setSpeechAudio] = useState<AudioBuffer | null>(null);
  const [selectedZones, setSelectedZones] = useState<BodyZoneId[]>([]);
  const audioLevel = useMotionValue(0);
  const audioLevelRef = useRef<number>(0);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const audioCtrlRef = useRef<KioskAudioController | null>(null);
  if (!audioCtrlRef.current) {
    audioCtrlRef.current = new KioskAudioController(audioLevel, audioLevelRef, analyserRef);
  }

  const t = TRANSLATIONS[language];

  // Close modals on Escape
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setNoticeOpen(false);
        setStartOverOpen(false);
        setGearOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const wipePatientData = useCallback(() => {
    audioCtrlRef.current?.cleanupAll();
    objectUrlsRef.current.forEach((u) => URL.revokeObjectURL(u));
    objectUrlsRef.current = [];

    try {
      localStorage.clear();
      sessionStorage.clear();
      if (typeof indexedDB !== "undefined" && indexedDB.databases) {
        void indexedDB.databases().then((dbs) => {
          dbs.forEach((db) => {
            if (db.name) indexedDB.deleteDatabase(db.name);
          });
        });
      }
    } catch {
      // ignore
    }

    setStep("LANGUAGE");
    setLanguage("en");
    setSessionId(null);
    setToken(null);
    setStage("CHIEF_COMPLAINT");
    setSubtitle(TRANSLATIONS.en.chooseLanguage);
    setQuickReplies([]);
    setInputType("chips");
    setTypedText("");
    setIsInputFocused(false);
    setIsBusy(false);
    setIsListening(false);
    setIsAlert(false);
    setErrorMsg(null);
    setGearOpen(false);
    setNoticeOpen(false);
    setStartOverOpen(false);
    setSeverityBand("moderate");
    setSeverityValue(5);
    setConfirmationCard(null);
    setCorrectionMode(false);
    setCorrectionUsed(false);
    setScanCount(0);
    setIsUploadingScan(false);
    setWipeCountdown(5);
    setWipePaused(false);
    setPauseUsedSec(0);
    setSubmitConfirmed(false);
    setDocPrefChosen(null);
    setRetryAvailable(false);
    pendingRetryRef.current = null;
    setAvatarState("idle");
    setDebugOverride(null);
    setForceSvgFallback(false);
    setSpeechAudio(null);
    setSelectedZones([]);
    setDemoAgeInput("");
    setDemoAgeRange(null);
    setDemoGender(null);
    setDocPrefSubmitted(false);
    ttsPrefetch.abortAndClear();
  }, []);

  // Warm TTS cache once on kiosk mount via requestIdleCallback
  useEffect(() => {
    const runWarm = () => {
      void api
        .warmTts([
          { prompt_id: "consent", lang: "en", text: TRANSLATIONS.en.consentBody },
          { prompt_id: "demographics", lang: "en", text: TRANSLATIONS.en.demographicsPrompt },
        ])
        .catch(() => {});
    };
    const w = window as unknown as { requestIdleCallback?: (cb: () => void) => number };
    if (typeof w.requestIdleCallback === "function") {
      w.requestIdleCallback(runWarm);
    } else {
      const id = window.setTimeout(runWarm, 200);
      return () => window.clearTimeout(id);
    }
  }, []);

  // Chained prefetch for upcoming fixed prompts
  useEffect(() => {
    if (step !== "INTERVIEW" || !audioCtrlRef.current) return;
    const getCtx = audioCtrlRef.current.getAudioContext;
    if (inputType === "demographics") {
      void ttsPrefetch.prefetch(language, "doctor_preference", t.doctorPrefPrompt, getCtx);
    } else if (inputType === "doctor_preference") {
      void ttsPrefetch.prefetch(language, "chief_complaint_open", t.chiefComplaintOpen, getCtx);
    }
  }, [step, inputType, language, t.doctorPrefPrompt, t.chiefComplaintOpen]);

  useEffect(() => {
    const handlePageHide = () => wipePatientData();
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      window.removeEventListener("pagehide", handlePageHide);
      audioCtrlRef.current?.cleanupAll();
    };
  }, [wipePatientData]);

  // 90s idle wipe timer
  const lastActivityRef = useRef<number>(Date.now());
  const touchActivity = useCallback(() => {
    lastActivityRef.current = Date.now();
  }, []);

  useEffect(() => {
    if (step === "LANGUAGE") return;
    const id = window.setInterval(() => {
      if (Date.now() - lastActivityRef.current >= 90_000) {
        wipePatientData();
      }
    }, 5000);
    return () => window.clearInterval(id);
  }, [step, wipePatientData]);

  // Fetch tokenPauseMaxSec from /api/health & listen for online/offline
  useEffect(() => {
    void api
      .health()
      .then((h) => {
        if (typeof h.token_pause_max_sec === "number" && h.token_pause_max_sec > 0) {
          setTokenPauseMaxSec(h.token_pause_max_sec);
        }
      })
      .catch(() => {});
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  // 5s countdown on WIPE (supports Pause up to tokenPauseMaxSec)
  useEffect(() => {
    if (step !== "WIPE") return;
    setWipeCountdown(5);
    setWipePaused(false);
    setPauseUsedSec(0);
    const id = window.setInterval(() => {
      setWipePaused((currentlyPaused) => {
        if (currentlyPaused) {
          setPauseUsedSec((used) => {
            const nextUsed = used + 1;
            if (nextUsed >= tokenPauseMaxSec) {
              setWipePaused(false);
            }
            return nextUsed;
          });
          return true;
        }
        setWipeCountdown((prev) => {
          if (prev <= 1) {
            window.clearInterval(id);
            wipePatientData();
            return 0;
          }
          return prev - 1;
        });
        return false;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [step, tokenPauseMaxSec, wipePatientData]);

  const speakAndShow = useCallback(
    async (
      text: string,
      lang: LanguageCode,
      keepAlert = false,
      promptId?: FixedPromptId,
      mountMs?: number
    ) => {
      setSubtitle(text);
      await audioCtrlRef.current?.speak(
        text,
        lang,
        () => {
          if (!keepAlert) setAvatarState("speaking");
        },
        () => {
          setAvatarState(keepAlert ? "alert" : "idle");
        },
        (buf) => {
          setSpeechAudio(buf);
        },
        promptId ? { promptId, mountMs } : undefined
      );
    },
    []
  );

  // Screen 1a -> Screen 1b
  const handleSelectLanguage = (lang: LanguageCode) => {
    touchActivity();
    audioCtrlRef.current?.unlockAudio();
    ttsPrefetch.abortAndClear();
    setLanguage(lang);
    setSubtitle(TRANSLATIONS[lang].consentTitle);
    setStep("CONSENT");
    if (audioCtrlRef.current) {
      const getCtx = audioCtrlRef.current.getAudioContext;
      const dict = TRANSLATIONS[lang];
      void ttsPrefetch.prefetch(lang, "consent", dict.consentBody, getCtx);
      void ttsPrefetch.prefetch(lang, "demographics", dict.demographicsPrompt, getCtx);
    }
  };

  // Screen 1b -> Start Interview (begins with Q1 Demographics)
  const handleAgreeAndStart = async () => {
    touchActivity();
    setIsBusy(true);
    setErrorMsg(null);
    setAvatarState("thinking");
    try {
      const consentAt = new Date().toISOString();
      const sess = await api.createSession(
        language,
        clinicalMode,
        "DPDP-2026-v1",
        consentAt,
        "demographics"
      );
      setSessionId(sess.id);
      setToken(sess.token);
      setStage("CHIEF_COMPLAINT");
      setDemoAgeInput("");
      setDemoAgeRange(null);
      setDemoGender(null);
      setDocPrefSubmitted(false);
      setQuickReplies([]);
      setInputType("demographics");
      stepMountMsRef.current = performance.now();
      setStep("INTERVIEW");
      setIsBusy(false);
      await speakAndShow(t.demographicsPrompt, language, false, "demographics", stepMountMsRef.current);
    } catch (err) {
      setIsBusy(false);
      setAvatarState("idle");
      setErrorMsg(err instanceof Error ? err.message : "Could not start session");
    }
  };

  // Start Over handling
  const handleStartOverClick = () => {
    touchActivity();
    if (step === "CONSENT") {
      // No session created yet -> return straight to Step 1a with no dialog and no API call
      ttsPrefetch.abortAndClear();
      setStep("LANGUAGE");
      setLanguage("en");
      setSubtitle(TRANSLATIONS.en.chooseLanguage);
      return;
    }
    setStartOverOpen(true);
  };

  const handleConfirmStartOver = async () => {
    setStartOverOpen(false);
    if (sessionId) {
      try {
        await api.abandonSession(sessionId);
      } catch {
        // proceed with client wipe even if offline
      }
    }
    wipePatientData();
  };

  // Send patient turn
  const handleSendPatientTurn = async (
    message: string,
    source: "voice" | "chip" | "scale" | "keyboard" | "body_map" | "demographics" | "doctor_preference",
    bodyZones?: string[],
    extra?: {
      inputType?: InputType;
      patientAge?: string;
      patientGender?: PatientGender;
      doctorPreference?: DoctorPreference;
      clientRequestId?: string;
    }
  ) => {
    if (!sessionId || (!message.trim() && !extra) || isBusy) return;
    touchActivity();
    const reqId = extra?.clientRequestId || makeClientRequestId();
    if (extra?.doctorPreference) {
      setDocPrefChosen(extra.doctorPreference);
    }
    setIsBusy(true);
    setErrorMsg(null);
    setRetryAvailable(false);
    pendingRetryRef.current = null;
    setIsInputFocused(false);
    audioCtrlRef.current?.stopSpeaking();
    setAvatarState("thinking");

    try {
      const wasCorrection = correctionMode;
      const res = await api.chat(
        sessionId,
        language,
        clinicalMode,
        message.trim(),
        source,
        wasCorrection,
        bodyZones,
        { ...extra, clientRequestId: reqId }
      );
      setTypedText("");
      setStage(res.stage);
      setQuickReplies(res.quick_replies || []);
      setInputType(res.input_type);
      setSelectedZones([]);
      if (res.prefill) {
        if (res.prefill.age) {
          setDemoAgeInput(res.prefill.age);
          setDemoAgeRange(null);
        }
        if (res.prefill.gender) {
          setDemoGender(res.prefill.gender);
        }
      }
      if (res.input_type === "doctor_preference") {
        setDocPrefSubmitted(false);
        stepMountMsRef.current = performance.now();
      } else if (res.intake_stage === "done" && inputType === "doctor_preference") {
        stepMountMsRef.current = performance.now();
      }
      setIsBusy(false);
      if (wasCorrection) {
        setCorrectionMode(false);
        setCorrectionUsed(true);
      }

      if (res.red_flag) {
        setIsAlert(true);
        setAvatarState("alert");
        await speakAndShow(res.reply_text || t.alertSubtitle, language, true);
        window.setTimeout(() => {
          setStep("WIPE");
        }, 2500);
        return;
      }

      if (res.is_complete || res.stage === "READY_FOR_SUMMARY") {
        setConfirmationCard(res.confirmation_card ?? null);
        setStep("CONFIRM");
        const cardSpeech = res.confirmation_card?.items?.length
          ? `${t.confirmTitle}. ${res.confirmation_card.items.map((i) => `${i.label}: ${i.value}`).join(". ")}`
          : res.reply_text;
        await speakAndShow(cardSpeech, language);
        return;
      }

      const nextPromptId: FixedPromptId | undefined =
        res.input_type === "demographics" && !res.prefill && res.reply_text === t.demographicsPrompt
          ? "demographics"
          : res.input_type === "doctor_preference" && res.reply_text === t.doctorPrefPrompt
          ? "doctor_preference"
          : res.intake_stage === "done" && res.reply_text === t.chiefComplaintOpen
          ? "chief_complaint_open"
          : undefined;
      await speakAndShow(res.reply_text, language, false, nextPromptId, stepMountMsRef.current);
    } catch (err) {
      setIsBusy(false);
      setAvatarState("idle");
      pendingRetryRef.current = () =>
        handleSendPatientTurn(message, source, bodyZones, { ...extra, clientRequestId: reqId });
      setRetryAvailable(true);
      setErrorMsg(err instanceof Error ? err.message : t.networkRetryMessage);
    }
  };

  const handleTapSpeak = async () => {
    touchActivity();
    if (isListening) {
      audioCtrlRef.current?.stopListening();
      setIsListening(false);
      setAvatarState("idle");
      return;
    }

    audioCtrlRef.current?.stopSpeaking();
    setErrorMsg(null);
    setIsListening(true);
    setAvatarState("listening");

    await audioCtrlRef.current?.startListening(
      language,
      (transcript) => {
        setIsListening(false);
        void handleSendPatientTurn(transcript, "voice");
      },
      (err) => {
        setIsListening(false);
        setAvatarState("idle");
        setErrorMsg(err);
      },
      () => {
        setIsListening(false);
        setAvatarState("idle");
      }
    );
  };

  const handleDemoMic = async () => {
    touchActivity();
    if (step !== "INTERVIEW" || isBusy) return;
    setGearOpen(false);
    setIsListening(true);
    setAvatarState("listening");
    await audioCtrlRef.current?.simulateDemoMic(1400);
    setIsListening(false);
    const samplePhrase =
      language === "hi"
        ? "मुझे कल से हल्का बुखार और खांसी है"
        : language === "kn"
        ? "ನನಗೆ ನಿನ್ನೆಯಿಂದ ಸ್ವಲ್ಪ ಜ್ವರ ಮತ್ತು ಕೆಮ್ಮು ಇದೆ"
        : "I have had a mild fever and cough since yesterday";
    await handleSendPatientTurn(samplePhrase, "voice");
  };

  const selectSeverityBand = (band: "mild" | "moderate" | "severe") => {
    touchActivity();
    setSeverityBand(band);
    if (band === "mild") setSeverityValue(2);
    else if (band === "moderate") setSeverityValue(5);
    else setSeverityValue(9);
  };

  const handleConfirmSummary = async (status: "confirmed" | "skipped") => {
    if (!sessionId || isBusy) return;
    touchActivity();
    setIsBusy(true);
    try {
      await api.confirmSession(sessionId, status);
    } catch {
      // ignore
    } finally {
      setIsBusy(false);
    }
    setStep("SCAN");
    await speakAndShow(t.scanTitle, language);
  };

  const handleRequestCorrection = async () => {
    if (correctionUsed || isBusy) return;
    touchActivity();
    setCorrectionMode(true);
    setQuickReplies([]);
    setInputType("free_text");
    setStep("INTERVIEW");
    await speakAndShow(t.correctionPrompt, language);
  };

  const uploadCompressedScan = async (compressedFile: File, reqId: string) => {
    if (!sessionId) return;
    setIsUploadingScan(true);
    setErrorMsg(null);
    setRetryAvailable(false);
    pendingRetryRef.current = null;
    setAvatarState("thinking");
    try {
      await api.uploadOcr(compressedFile, sessionId, reqId);
      setScanCount((c) => c + 1);
      setIsUploadingScan(false);
      setAvatarState("idle");
    } catch (err) {
      setIsUploadingScan(false);
      setAvatarState("idle");
      pendingRetryRef.current = () => uploadCompressedScan(compressedFile, reqId);
      setRetryAvailable(true);
      setErrorMsg(err instanceof Error ? err.message : t.networkRetryMessage);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !sessionId) return;
    touchActivity();
    const reqId = makeClientRequestId();
    try {
      const compressed = await compressAndStripExif(file);
      await uploadCompressedScan(compressed, reqId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not process image.");
    } finally {
      e.target.value = "";
    }
  };

  const executeFinishScan = async (reqId: string) => {
    if (!sessionId || isUploadingScan) return;
    touchActivity();
    setIsBusy(true);
    setErrorMsg(null);
    setRetryAvailable(false);
    pendingRetryRef.current = null;
    try {
      await api.finishSession(sessionId, reqId);
      setSubmitConfirmed(true);
      setStep("WIPE");
    } catch (err) {
      pendingRetryRef.current = () => executeFinishScan(reqId);
      setRetryAvailable(true);
      setErrorMsg(err instanceof Error ? err.message : t.networkRetryMessage);
    } finally {
      setIsBusy(false);
    }
  };

  const handleFinishScan = async () => {
    const reqId = makeClientRequestId();
    await executeFinishScan(reqId);
  };

  const effectiveAvatarState: AvatarState = debugOverride ?? avatarState;
  const activeDot = STAGE_INDEX[stage] ?? 0;
  const bodyMapActive = step === "INTERVIEW" && inputType === "body_map";
  const intakeStructuredActive =
    step === "INTERVIEW" && (inputType === "demographics" || inputType === "doctor_preference");
  const keyboardOpen = vp.kbOpen || isInputFocused;
  const compactMode =
    !isLandscape &&
    (bodyMapActive || (step === "INTERVIEW" && (vp.kbOpen || (inputType === "demographics" && isInputFocused))));
  const isShortViewport = vp.h < 700;
  const parsedTypedAge = useMemo(() => parseIndicAgeInput(demoAgeInput), [demoAgeInput]);
  const demoAgeError = demoAgeInput.trim().length > 0 && !parsedTypedAge.valid ? t.ageError : null;
  const resolvedDemoAge = demoAgeRange ?? (parsedTypedAge.valid ? parsedTypedAge.canonical : null);
  const canContinueDemographics = Boolean(resolvedDemoAge && demoGender && !demoAgeError && !isBusy);
  const showStartOver = step !== "LANGUAGE" && step !== "WIPE";
  const hasTypedText = typedText.trim().length > 0;

  return (
    <div
      style={{ height: `${vp.h}px` }}
      className="relative w-full overflow-hidden text-white flex flex-col select-none bg-slate-900"
      onClick={touchActivity}
    >
      {/* Full-bleed Pre-blurred Clinic Backdrop (or warm slate gradient fallback) */}
      {!bgMissing ? (
        <img
          src="/images/clinic-bg.webp"
          alt=""
          onError={() => setBgMissing(true)}
          className="absolute inset-0 w-full h-full object-cover pointer-events-none"
        />
      ) : (
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            background: "linear-gradient(135deg, #0f172a 0%, #1e293b 50%, #134e4a 100%)",
          }}
        />
      )}

      {/* Top Scrim (96px) */}
      <div
        className="absolute inset-x-0 top-0 h-24 pointer-events-none z-10"
        style={{
          background: "linear-gradient(to bottom, rgba(15,23,42,0.55) 0%, rgba(15,23,42,0) 100%)",
        }}
      />

      {/* Orientation Scrim */}
      <div
        className="absolute inset-0 pointer-events-none z-10"
        style={{
          background: isLandscape
            ? "linear-gradient(to right, rgba(15,23,42,0.08) 0%, rgba(15,23,42,0.22) 48%, rgba(15,23,42,0.68) 100%)"
            : "linear-gradient(to bottom, rgba(15,23,42,0) 26%, rgba(15,23,42,0.78) 42%, rgba(15,23,42,0.92) 100%)",
        }}
      />

      {/* TOP BAR (transparent overlay; 64px, 56px at <=480px) */}
      <header className="relative z-30 h-14 min-[481px]:h-16 px-3 min-[481px]:px-6 flex items-center justify-between shrink-0">
        {/* Left: Brand (hidden <=480px) + 4-step progress pills */}
        <div className="flex items-center gap-3">
          <span className="hidden min-[481px]:inline text-lg font-bold tracking-tight text-white">
            {brandName}
          </span>
          <div className="flex items-center gap-1.5" aria-label="Interview progress">
            <span className="sr-only">
              {t.stepLabel} {activeDot + 1} {t.of4Label}
            </span>
            {[0, 1, 2, 3].map((idx) => {
              const isActive = idx === activeDot;
              const isCompleted = idx < activeDot;
              return (
                <span
                  key={idx}
                  aria-current={isActive ? "step" : undefined}
                  className={`h-2.5 rounded-full transition-all ${
                    isActive
                      ? `w-6 ${isAlert ? "bg-amber-400" : "bg-[#0F766E] ring-1 ring-white/40"}`
                      : isCompleted
                      ? `w-2.5 ${isAlert ? "bg-amber-400" : "bg-[#14B8A6]"}`
                      : "w-2.5 bg-white/30"
                  }`}
                />
              );
            })}
          </div>
          {token && (
            <span className="text-xs font-semibold px-2 py-0.5 rounded-md bg-slate-900/60 border border-white/20 text-white">
              {token}
            </span>
          )}
        </div>

        {/* Right: Start over, Language pill, Gear (?demo=1 only), (i) in stacked */}
        <div className="flex items-center gap-2">
          {showStartOver && (
            <button
              type="button"
              onClick={handleStartOverClick}
              aria-label={t.startOver}
              className="min-w-[44px] h-11 px-2.5 min-[481px]:px-3 rounded-xl bg-slate-900/55 border border-white/20 text-white text-sm font-semibold inline-flex items-center justify-center gap-1.5 active:bg-slate-800"
            >
              <RotateCcw className="w-4 h-4 shrink-0" />
              <span className="hidden min-[481px]:inline">{t.startOver}</span>
            </button>
          )}

          {/* Language Pill (read-only after I Agree & Start) */}
          <div
            className="h-11 px-3 rounded-xl bg-slate-900/55 border border-white/20 text-white text-sm font-semibold inline-flex items-center gap-1.5"
            aria-label="Selected language"
          >
            <Globe className="w-4 h-4 text-teal-300" />
            <span>{t.langName}</span>
          </div>

          {/* Gear (only when VITE_ENABLE_DEBUG="true" and ?demo=1) */}
          {isDemo && (
            <div className="relative">
              <button
                type="button"
                onClick={() => setGearOpen((v) => !v)}
                aria-label="Demo controls"
                className="w-11 h-11 rounded-xl bg-slate-900/55 border border-white/20 text-white inline-flex items-center justify-center active:bg-slate-800"
              >
                <Settings className="w-4 h-4" />
              </button>
              {gearOpen && (
                <div className="absolute right-0 top-12 z-40 w-52 rounded-xl hud-glass p-2.5 flex flex-col gap-2 shadow-xl">
                  <div className="text-xs font-semibold text-teal-300 px-2">Mode: {clinicalMode}</div>
                  <button
                    type="button"
                    onClick={handleDemoMic}
                    disabled={step !== "INTERVIEW" || isBusy}
                    className="h-10 px-3 rounded-lg bg-[#0F766E] text-white text-xs font-semibold inline-flex items-center gap-2 disabled:opacity-40"
                  >
                    <Mic className="w-4 h-4" />
                    <span>{t.demoMic}</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* (i) Info button in top bar for stacked layout */}
          {!isLandscape && (
            <button
              type="button"
              onClick={() => setNoticeOpen(true)}
              aria-label={t.privacyAndNotice}
              className="w-11 h-11 rounded-xl bg-slate-900/55 border border-white/20 text-white inline-flex items-center justify-center active:bg-slate-800"
            >
              <Info className="w-4 h-4" />
            </button>
          )}
        </div>
      </header>

      {/* Optional ?debug=1 Avatar State Switcher */}
      {isDebug && (
        <div className="relative z-30 bg-slate-950/90 text-white px-3 py-1 flex items-center gap-1.5 overflow-x-auto text-xs shrink-0 border-b border-white/10">
          <span className="font-semibold text-teal-300 mr-1">DEBUG:</span>
          {(["idle", "listening", "thinking", "speaking", "alert"] as AvatarState[]).map((st) => (
            <button
              key={st}
              type="button"
              onClick={() => setDebugOverride(st)}
              className={`px-2 py-0.5 rounded ${
                effectiveAvatarState === st ? "bg-[#0F766E] text-white" : "bg-slate-800 text-slate-200"
              }`}
            >
              {st}
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              setStep("INTERVIEW");
              setInputType((prev) => (prev === "body_map" ? "chips" : "body_map"));
            }}
            className={`px-2 py-0.5 rounded ${
              inputType === "body_map" ? "bg-amber-600 text-white" : "bg-slate-800 text-slate-200"
            }`}
          >
            Body Map
          </button>
          <button
            type="button"
            onClick={() => setForceSvgFallback((v) => !v)}
            className={`px-2 py-0.5 rounded ${
              forceSvgFallback ? "bg-amber-600 text-white" : "bg-slate-800 text-slate-200"
            }`}
          >
            SVG Fallback
          </button>
          {debugOverride && (
            <button
              type="button"
              onClick={() => setDebugOverride(null)}
              className="ml-auto px-2 py-0.5 rounded bg-slate-800"
            >
              Auto
            </button>
          )}
        </div>
      )}

      {/* MAIN STAGE: Landscape Split (48% / 52%) OR Stacked (42% / 58% or Compact 56px strip) */}
      <main
        className={`relative z-20 flex-1 min-h-0 flex ${
          isLandscape ? "flex-row items-center" : "flex-col"
        }`}
      >
        {/* AVATAR AREA */}
        {compactMode ? (
          /* 56px Compact Strip in Stacked Mode when Body Map or Keyboard is open */
          <div className="h-[56px] px-4 flex items-center gap-3 shrink-0 bg-slate-900/70 border-b border-white/15 transition-opacity duration-200">
            <DigitalHumanAvatar
              state={effectiveAvatarState}
              audioLevel={audioLevel}
              audioLevelRef={audioLevelRef}
              analyserRef={analyserRef}
              speechAudio={speechAudio}
              layoutMode="stacked"
              compact
              forceSvgFallback={forceSvgFallback}
              label={t.aiAssistantLabel}
            />
            <div
              aria-live="polite"
              className="flex-1 text-[16px] font-semibold leading-tight text-white line-clamp-2"
            >
              {isBusy && !isAlert ? t.thinking : subtitle}
            </div>
          </div>
        ) : (
          <div
            className={`${
              isLandscape
                ? "w-[48%] h-full px-4 py-2"
                : intakeStructuredActive
                ? "w-full flex-1 min-h-[120px] px-4 pt-1"
                : "w-full h-[42%] px-4 pt-1"
            } flex flex-col items-center justify-center shrink-0 overflow-hidden`}
          >
            <DigitalHumanAvatar
              state={effectiveAvatarState}
              audioLevel={audioLevel}
              audioLevelRef={audioLevelRef}
              analyserRef={analyserRef}
              speechAudio={speechAudio}
              layoutMode={layoutMode}
              forceSvgFallback={forceSvgFallback}
              label={t.aiAssistantLabel}
            />
          </div>
        )}

        {/* HUD AREA */}
        <section
          className={`${
            isLandscape
              ? "w-[52%] h-full px-8 pt-2 pb-[72px] flex flex-col justify-center"
              : compactMode
              ? "w-full flex-1 min-h-0 px-3 pt-1 pb-[calc(8px+env(safe-area-inset-bottom))] flex flex-col justify-center"
              : intakeStructuredActive
              ? "w-full shrink-0 px-4 pt-1 pb-[calc(10px+env(safe-area-inset-bottom))] flex flex-col justify-center"
              : "w-full h-[58%] px-4 pt-2 pb-[calc(12px+env(safe-area-inset-bottom))] flex flex-col justify-center"
          } overflow-hidden`}
        >
          <div className="w-full max-w-xl mx-auto h-full flex flex-col justify-center gap-2.5 min-h-0">
            {/* Amber Patient-Facing Alert Banner */}
            {isAlert && (
              <div className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-amber-950/85 border border-amber-400/60 text-amber-100 text-sm font-semibold">
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                <span>{t.alertSubtitle}</span>
              </div>
            )}

            {(errorMsg || retryAvailable) && (
              <div
                role="alert"
                className="text-xs sm:text-sm text-amber-100 bg-amber-950/85 border border-amber-400/60 px-3.5 py-2 rounded-xl flex flex-wrap items-center justify-between gap-2"
              >
                <span>{!isOnline ? t.offlineNotice : retryAvailable ? t.networkRetryMessage : errorMsg}</span>
                {retryAvailable && pendingRetryRef.current && (
                  <button
                    type="button"
                    disabled={!isOnline || isBusy || isUploadingScan}
                    onClick={() => void pendingRetryRef.current?.()}
                    className="min-h-[36px] px-3.5 rounded-lg bg-[#0F766E] active:bg-teal-800 disabled:opacity-40 text-white text-xs font-semibold shrink-0"
                  >
                    {t.retryButton}
                  </button>
                )}
              </div>
            )}

            {/* STEP 1a: Language Selection */}
            {step === "LANGUAGE" && (
              <div className="flex flex-col gap-3">
                <h1 className="text-[22px] sm:text-[26px] font-bold text-white leading-snug">
                  {t.chooseLanguage}
                </h1>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                  {LANGUAGE_LIST.map((item) => (
                    <button
                      key={item.code}
                      type="button"
                      onClick={() => handleSelectLanguage(item.code)}
                      className="min-h-[60px] px-3 py-2 rounded-2xl hud-glass active:bg-[#0F766E] flex flex-col items-center justify-center transition-colors"
                    >
                      <span className="text-[20px] font-semibold leading-tight text-white">
                        {item.native}
                      </span>
                      {item.code !== "en" && (
                        <span className="text-[12px] text-slate-300 leading-tight mt-0.5">
                          {item.label}
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* STEP 1b: DPDP Consent Card */}
            {step === "CONSENT" && (
              <div className="hud-glass rounded-2xl p-4 sm:p-5 flex flex-col gap-3">
                <div className="flex items-start gap-2.5">
                  <ShieldCheck className="w-6 h-6 text-teal-300 shrink-0 mt-0.5" />
                  <div>
                    <h2 className="text-base sm:text-lg font-bold text-white">{t.consentTitle}</h2>
                    <p className="text-xs sm:text-sm text-slate-200 leading-snug mt-1 line-clamp-4">
                      {t.consentBody}
                    </p>
                    <button
                      type="button"
                      onClick={() => setNoticeOpen(true)}
                      className="mt-1.5 text-xs font-semibold text-teal-300 underline"
                    >
                      {t.readFullNotice}
                    </button>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2.5">
                  <button
                    type="button"
                    onClick={() => void speakAndShow(t.consentBody, language, false, "consent")}
                    className="flex-1 min-w-[140px] min-h-[56px] px-4 rounded-xl bg-slate-800/80 border border-white/25 text-white font-semibold text-sm sm:text-base inline-flex items-center justify-center gap-2 active:bg-slate-700"
                  >
                    <Volume2 className="w-5 h-5 text-teal-300" />
                    <span>{t.listenConsent}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleAgreeAndStart}
                    disabled={isBusy}
                    className="flex-1 min-w-[160px] min-h-[56px] px-4 rounded-xl bg-[#0F766E] active:bg-teal-800 text-white font-semibold text-sm sm:text-base inline-flex items-center justify-center gap-2 disabled:opacity-60"
                  >
                    <CheckCircle2 className="w-5 h-5" />
                    <span>{t.agreeAndStart}</span>
                  </button>
                </div>
              </div>
            )}

            {/* STEP 2: Conversation */}
            {step === "INTERVIEW" && (
              <div className={`flex flex-col ${bodyMapActive ? "h-full min-h-0 gap-2" : "gap-3"}`}>
                {/* Question + Replay Voice (hidden in compactMode since it's in the 56px strip) */}
                {!compactMode && (
                  <div className="flex items-start justify-between gap-2">
                    <div
                      aria-live="polite"
                      className={`text-[20px] sm:text-[23px] font-semibold leading-snug text-white ${
                        bodyMapActive ? "line-clamp-2" : "line-clamp-3"
                      }`}
                    >
                      {isBusy && !isAlert ? t.thinking : subtitle}
                    </div>
                    <button
                      type="button"
                      onClick={() => void speakAndShow(subtitle, language, isAlert)}
                      aria-label={t.replayVoice}
                      className="w-11 h-11 rounded-xl hud-glass inline-flex items-center justify-center shrink-0 active:bg-slate-800"
                    >
                      <Volume2 className="w-5 h-5 text-teal-300" />
                    </button>
                  </div>
                )}

                {bodyMapActive ? (
                  /* Dark-glass Body Map + 2x56px Action Rows */
                  <div
                    className={`hud-glass rounded-2xl p-2 flex-1 min-h-0 flex flex-col gap-2 ${
                      compactMode ? "my-0" : ""
                    }`}
                  >
                    <div className="flex-1 min-h-0">
                      <InteractiveBodyMap
                        selectedZones={selectedZones}
                        onChange={setSelectedZones}
                        t={t}
                      />
                    </div>
                    <div className="flex flex-col gap-2 shrink-0">
                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={selectedZones.length === 0 || isBusy}
                          onClick={() => {
                            const msg = selectedZones.map((z) => t.bodyZones[z]).join(", ");
                            void handleSendPatientTurn(msg, "body_map", selectedZones);
                          }}
                          className="flex-1 h-14 py-1.5 px-3 rounded-xl bg-[#0F766E] active:bg-teal-800 disabled:opacity-40 text-white font-semibold text-sm leading-tight overflow-hidden line-clamp-2 inline-flex items-center justify-center gap-1.5"
                        >
                          <CheckCircle2 className="w-4 h-4 shrink-0" />
                          <span>
                            {t.bodyMapConfirmArea} ({selectedZones.length})
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={handleTapSpeak}
                          disabled={isBusy || isAlert}
                          aria-label={t.tapToSpeak}
                          className={`w-14 h-14 rounded-xl inline-flex items-center justify-center shrink-0 ${
                            isListening
                              ? "bg-[#0F766E] ring-4 ring-teal-400/50 motion-safe:animate-pulse text-white"
                              : "bg-slate-800 border border-white/25 text-white"
                          }`}
                        >
                          {isListening ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5 text-teal-300" />}
                        </button>
                      </div>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            void handleSendPatientTurn(t.bodyMapWholeBodyUnsure, "body_map", ["unsure"])
                          }
                          className="flex-1 h-14 py-1.5 px-3 rounded-xl bg-slate-800/80 border border-white/20 active:bg-slate-700 text-white font-medium text-sm leading-tight overflow-hidden line-clamp-2"
                        >
                          {t.bodyMapWholeBodyUnsure}
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            setSelectedZones([]);
                            setInputType("free_text");
                          }}
                          className="flex-1 h-14 py-1.5 px-3 rounded-xl bg-slate-800/80 border border-white/20 active:bg-slate-700 text-white font-medium text-sm leading-tight overflow-hidden line-clamp-2"
                        >
                          {t.bodyMapSomewhereElse}
                        </button>
                      </div>
                    </div>
                  </div>
                ) : inputType === "scale" ? (
                  /* 3-Step Severity Scale + Fine-Tune Slider */
                  <div className="hud-glass rounded-2xl p-3.5 flex flex-col gap-3">
                    <div className="grid grid-cols-3 gap-2">
                      {(
                        [
                          { id: "mild", label: t.severityMild },
                          { id: "moderate", label: t.severityModerate },
                          { id: "severe", label: t.severitySevere },
                        ] as const
                      ).map((b) => {
                        const active = severityBand === b.id;
                        return (
                          <button
                            key={b.id}
                            type="button"
                            onClick={() => selectSeverityBand(b.id)}
                            className={`min-h-[56px] px-2 rounded-xl border font-semibold text-xs sm:text-sm inline-flex items-center justify-center gap-1.5 ${
                              active
                                ? "bg-[#0F766E] border-white text-white"
                                : "bg-slate-800/70 border-white/20 text-slate-200"
                            }`}
                          >
                            {active && <CheckCircle2 className="w-4 h-4 shrink-0" />}
                            <span>{b.label}</span>
                          </button>
                        );
                      })}
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="text-xs font-semibold text-slate-200 shrink-0">
                        {t.fineTuneLabel}: {severityValue}/10
                      </span>
                      <input
                        type="range"
                        min={1}
                        max={10}
                        value={severityValue}
                        onChange={(e) => setSeverityValue(Number(e.target.value))}
                        aria-label={t.fineTuneLabel}
                        className="flex-1 accent-[#0F766E]"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          void handleSendPatientTurn(`${severityValue}/10 (${severityBand})`, "scale")
                        }
                        disabled={isBusy}
                        className="min-h-[56px] px-5 rounded-xl bg-[#0F766E] active:bg-teal-800 text-white font-semibold inline-flex items-center gap-2"
                      >
                        <CheckCircle2 className="w-5 h-5" />
                        <span>{t.confirmSeverity}</span>
                      </button>
                    </div>
                  </div>
                ) : inputType === "demographics" ? (
                  /* Q1: Age & Gender (deterministic, no LLM) */
                  <div className="hud-glass rounded-2xl p-3 sm:p-4 flex flex-col gap-2">
                    <div className="flex items-center gap-2">
                      <label htmlFor="kiosk-age-input" className="text-xs font-semibold text-slate-200 shrink-0">
                        {t.ageLabel}
                      </label>
                      <input
                        id="kiosk-age-input"
                        type="text"
                        inputMode="numeric"
                        enterKeyHint="done"
                        value={demoAgeInput}
                        onChange={(e) => {
                          setDemoAgeInput(e.target.value);
                          setDemoAgeRange(null);
                        }}
                        onFocus={() => setIsInputFocused(true)}
                        onBlur={() => setIsInputFocused(false)}
                        placeholder={t.agePlaceholder}
                        className="flex-1 h-12 px-3 rounded-xl bg-slate-900/60 border border-white/25 focus:border-teal-300 focus:outline-none text-base text-white placeholder:text-slate-300"
                      />
                    </div>
                    {demoAgeError && (
                      <div role="alert" className="text-xs font-medium text-amber-300">
                        {demoAgeError}
                      </div>
                    )}
                    <div
                      role="group"
                      aria-label={t.ageGroupAria}
                      className={isShortViewport ? "grid grid-cols-5 gap-1.5" : "flex flex-wrap gap-1.5"}
                    >
                      {AGE_RANGE_CHIPS.map((range) => {
                        const active = demoAgeRange === range;
                        return (
                          <button
                            key={range}
                            type="button"
                            aria-pressed={active}
                            onClick={() => {
                              setDemoAgeRange(range);
                              setDemoAgeInput("");
                            }}
                            className={`${
                              isShortViewport ? "min-h-[44px] px-1 text-xs" : "min-h-[44px] px-3 text-sm flex-1"
                            } rounded-xl border font-semibold inline-flex items-center justify-center gap-1 ${
                              active
                                ? "bg-[#0F766E] border-white text-white"
                                : "bg-slate-900/55 border-white/20 text-white active:bg-slate-800"
                            }`}
                          >
                            {active && <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />}
                            <span>{range}</span>
                          </button>
                        );
                      })}
                    </div>
                    <div
                      role="radiogroup"
                      aria-label={t.genderGroupAria}
                      className="grid grid-cols-2 gap-1.5"
                    >
                      {(
                        [
                          { id: "female", label: t.genderFemale },
                          { id: "male", label: t.genderMale },
                          { id: "other", label: t.genderOther },
                          { id: "prefer_not_to_say", label: t.genderPreferNotToSay },
                        ] as const
                      ).map((g) => {
                        const active = demoGender === g.id;
                        return (
                          <button
                            key={g.id}
                            type="button"
                            role="radio"
                            aria-checked={active}
                            onClick={() => setDemoGender(g.id)}
                            className={`${
                              isShortViewport ? "min-h-[44px] text-xs" : "min-h-[52px] text-sm"
                            } px-2.5 rounded-xl border font-semibold inline-flex items-center justify-center gap-1.5 ${
                              active
                                ? "bg-[#0F766E] border-white text-white"
                                : "bg-slate-900/55 border-white/20 text-white active:bg-slate-800"
                            }`}
                          >
                            {active && <CheckCircle2 className="w-4 h-4 shrink-0" />}
                            <span className="truncate">{g.label}</span>
                          </button>
                        );
                      })}
                    </div>
                    <button
                      type="button"
                      disabled={!canContinueDemographics}
                      onClick={() => {
                        if (!resolvedDemoAge || !demoGender) return;
                        void handleSendPatientTurn(
                          `${resolvedDemoAge}, ${demoGender}`,
                          "demographics",
                          undefined,
                          {
                            inputType: "demographics",
                            patientAge: resolvedDemoAge,
                            patientGender: demoGender,
                          }
                        );
                      }}
                      className="w-full min-h-[56px] px-4 rounded-xl bg-[#0F766E] active:bg-teal-800 disabled:opacity-40 text-white font-semibold text-base inline-flex items-center justify-center gap-2"
                    >
                      <CheckCircle2 className="w-5 h-5" />
                      <span>{t.continueBtn}</span>
                    </button>
                  </div>
                ) : inputType === "doctor_preference" ? (
                  /* Q2: Doctor Preference (deterministic, no LLM, single tap advances) */
                  <div
                    role="radiogroup"
                    aria-label={t.docPrefGroupAria}
                    className="hud-glass rounded-2xl p-3 flex flex-col gap-2"
                  >
                    {(
                      [
                        { id: "female", label: t.docPrefFemale },
                        { id: "male", label: t.docPrefMale },
                        { id: "any", label: t.docPrefAny },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={false}
                        disabled={isBusy || docPrefSubmitted}
                        onClick={() => {
                          if (docPrefSubmitted || isBusy) return;
                          setDocPrefSubmitted(true);
                          void handleSendPatientTurn(opt.label, "doctor_preference", undefined, {
                            inputType: "doctor_preference",
                            doctorPreference: opt.id,
                          });
                        }}
                        className={`${
                          isShortViewport ? "min-h-[44px]" : "min-h-[52px]"
                        } w-full px-4 rounded-xl bg-slate-900/55 border border-white/20 active:bg-[#0F766E] text-white font-semibold text-sm sm:text-base inline-flex items-center justify-center gap-2 disabled:opacity-50`}
                      >
                        <span>{opt.label}</span>
                      </button>
                    ))}
                  </div>
                ) : (
                  /* Underline Input Row (56px, NO autofocus) + Mic/Send (56px) + Chips */
                  <>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (hasTypedText) void handleSendPatientTurn(typedText, "keyboard");
                      }}
                      className="hud-glass rounded-2xl px-3.5 py-1.5 flex items-center gap-2.5 min-h-[64px]"
                    >
                      <input
                        type="text"
                        value={typedText}
                        onChange={(e) => setTypedText(e.target.value)}
                        onFocus={() => setIsInputFocused(true)}
                        onBlur={() => setIsInputFocused(false)}
                        placeholder={t.typeAnswerPlaceholder}
                        className="flex-1 h-14 bg-transparent border-b border-white/30 focus:border-teal-300 focus:outline-none text-base text-white placeholder:text-slate-300"
                      />
                      {hasTypedText ? (
                        <button
                          type="submit"
                          disabled={isBusy || isAlert}
                          aria-label={t.send}
                          className="h-14 px-5 rounded-xl bg-[#0F766E] active:bg-teal-800 text-white font-semibold inline-flex items-center gap-2 shrink-0 disabled:opacity-50"
                        >
                          <Send className="w-5 h-5" />
                          <span>{t.send}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={handleTapSpeak}
                          disabled={isBusy || isAlert}
                          aria-label={isListening ? t.listening : t.tapToSpeak}
                          className={`min-w-[56px] h-14 px-4 rounded-xl font-semibold inline-flex items-center justify-center gap-2 shrink-0 transition-all ${
                            isListening
                              ? "bg-[#0F766E] ring-4 ring-teal-400/60 motion-safe:animate-pulse text-white"
                              : "bg-[#0F766E] active:bg-teal-800 text-white"
                          } disabled:opacity-50`}
                        >
                          {isListening ? <MicOff className="w-6 h-6" /> : <Mic className="w-6 h-6" />}
                          <span className="hidden sm:inline">
                            {isListening ? t.listening : t.tapToSpeak}
                          </span>
                        </button>
                      )}
                    </form>

                    {/* Quick-reply chips (hidden while keyboard open in stacked mode) */}
                    {quickReplies.length > 0 && !(compactMode && keyboardOpen) && (
                      <div className="flex flex-wrap gap-2">
                        {quickReplies.slice(0, 4).map((chip) => (
                          <button
                            key={chip}
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleSendPatientTurn(chip, "chip")}
                            className="min-h-[52px] px-4 py-2 rounded-full hud-glass active:bg-[#0F766E] text-white font-medium text-sm sm:text-base disabled:opacity-50"
                          >
                            {chip}
                          </button>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {/* CONFIRMATION CARD */}
            {step === "CONFIRM" && (
              <div className="hud-glass rounded-2xl p-4 flex flex-col gap-3">
                <div className="text-sm sm:text-base font-bold text-teal-300">{t.confirmTitle}</div>
                <div className="grid grid-cols-1 gap-1.5 text-xs sm:text-sm text-white">
                  {(confirmationCard?.items || []).slice(0, 4).map((item, idx) => (
                    <div
                      key={idx}
                      className="flex justify-between gap-2 border-b border-white/15 pb-1.5 last:border-b-0"
                    >
                      <span className="font-semibold text-slate-300">{item.label}:</span>
                      <span className="text-right font-medium truncate max-w-[60%]">{item.value}</span>
                    </div>
                  ))}
                </div>
                <div className="flex gap-2.5">
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleConfirmSummary("confirmed")}
                    className="flex-1 min-h-[56px] px-3 rounded-xl bg-[#0F766E] active:bg-teal-800 text-white font-semibold text-sm sm:text-base inline-flex items-center justify-center gap-2"
                  >
                    <CheckCircle2 className="w-5 h-5" />
                    <span>{t.yesLooksRight}</span>
                  </button>
                  {!correctionUsed ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleRequestCorrection()}
                      className="flex-1 min-h-[56px] px-3 rounded-xl bg-slate-800/80 border border-white/25 active:bg-slate-700 text-white font-semibold text-sm sm:text-base inline-flex items-center justify-center gap-2"
                    >
                      <span>{t.fixSomething}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleConfirmSummary("skipped")}
                      className="flex-1 min-h-[56px] px-3 rounded-xl bg-slate-800/80 border border-white/25 active:bg-slate-700 text-white font-semibold text-sm sm:text-base inline-flex items-center justify-center gap-2"
                    >
                      <span>{t.skipConfirm}</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* STEP 3: Optional Scan */}
            {step === "SCAN" && (
              <div className="hud-glass rounded-2xl p-4 sm:p-5 flex flex-col gap-3">
                <h2 className="text-lg sm:text-xl font-bold text-white">{t.scanTitle}</h2>
                <p className="text-sm text-slate-200">
                  {t.scanSubtitle}
                  {scanCount > 0 && <strong className="ml-1 text-teal-300">({scanCount} uploaded)</strong>}
                </p>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  capture="environment"
                  onChange={handleFileChange}
                  className="hidden"
                />
                <div className="flex flex-wrap gap-3">
                  <button
                    type="button"
                    disabled={isUploadingScan}
                    onClick={() => fileInputRef.current?.click()}
                    className="flex-1 min-w-[160px] min-h-[56px] px-4 rounded-xl bg-[#0F766E] active:bg-teal-800 text-white font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-60"
                  >
                    <Camera className="w-5 h-5" />
                    <span>{isUploadingScan ? t.processingScan : t.takePhotoUpload}</span>
                  </button>
                  <button
                    type="button"
                    disabled={isUploadingScan || isBusy}
                    onClick={() => void handleFinishScan()}
                    className="flex-1 min-w-[140px] min-h-[56px] px-4 rounded-xl bg-slate-800/80 border border-white/25 active:bg-slate-700 text-white font-semibold inline-flex items-center justify-center gap-2"
                  >
                    <SkipForward className="w-5 h-5 text-teal-300" />
                    <span>{scanCount > 0 ? t.scanDoneFinish : t.skipAndFinish}</span>
                  </button>
                </div>
              </div>
            )}

            {/* STEP 4: Queue Token Handoff & Wipe (shown only after server-confirmed submit or red-flag alert) */}
            {step === "WIPE" && (submitConfirmed || isAlert) && (
              <div className="hud-glass rounded-2xl p-4 sm:p-5 flex flex-col items-center gap-2.5 text-center">
                <div className="text-xs uppercase tracking-wider font-semibold text-teal-300">
                  {t.tokenHandoffHeading}
                </div>
                {token && (
                  <div
                    aria-label={token.split("").join(", ")}
                    className="text-4xl sm:text-5xl font-extrabold text-white tracking-wider tabular-nums"
                  >
                    {token}
                  </div>
                )}
                <div className="text-xs sm:text-sm font-medium text-teal-200">
                  {docPrefChosen === "female"
                    ? t.tokenPrefFemale
                    : docPrefChosen === "male"
                    ? t.tokenPrefMale
                    : t.tokenPrefAny}
                </div>
                <div className="text-xs sm:text-sm text-slate-200 max-w-md">
                  {t.tokenReassurance}
                </div>
                <div className="text-xs text-slate-300 tabular-nums">
                  {t.thankYouSub} <span className="font-bold text-white">{wipeCountdown}</span> {t.seconds}
                  {wipePaused && ` (${Math.max(0, tokenPauseMaxSec - pauseUsedSec)}s)`}
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
                  <button
                    type="button"
                    disabled={pauseUsedSec >= tokenPauseMaxSec && !wipePaused}
                    onClick={() => setWipePaused((p) => !p)}
                    className="min-h-[56px] px-4 rounded-xl bg-slate-800/80 border border-white/25 text-white text-sm font-semibold inline-flex items-center gap-2 disabled:opacity-40"
                  >
                    {wipePaused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}
                    <span>
                      {pauseUsedSec >= tokenPauseMaxSec && !wipePaused
                        ? t.pausedCapReached
                        : wipePaused
                        ? t.resumeCountdown
                        : t.pauseCountdown}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={wipePatientData}
                    className="min-h-[56px] px-6 rounded-xl bg-[#0F766E] active:bg-teal-800 text-white font-semibold inline-flex items-center gap-2"
                  >
                    <span>{t.nextPatient}</span>
                    <ChevronRight className="w-5 h-5" />
                  </button>
                </div>
              </div>
            )}
          </div>
        </section>
      </main>

      {/* Landscape Bottom-Right (i) Info Button */}
      {isLandscape && (
        <button
          type="button"
          onClick={() => setNoticeOpen(true)}
          aria-label={t.privacyAndNotice}
          className="fixed right-5 bottom-4 z-30 w-11 h-11 rounded-full bg-slate-900/65 border border-white/25 text-white inline-flex items-center justify-center active:bg-slate-800 shadow-lg"
        >
          <Info className="w-5 h-5" />
        </button>
      )}

      {/* Start Over Confirm Modal */}
      {startOverOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/75 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="start-over-title"
        >
          <div className="hud-glass rounded-2xl max-w-md w-full p-5 flex flex-col gap-4 shadow-2xl">
            <h2 id="start-over-title" className="text-lg font-bold text-white">
              {t.startOverTitle}
            </h2>
            <div className="flex flex-col sm:flex-row gap-2.5">
              <button
                type="button"
                onClick={handleConfirmStartOver}
                className="flex-1 min-h-[56px] px-4 rounded-xl bg-[#0F766E] active:bg-teal-800 text-white font-semibold"
              >
                {t.startOverConfirm}
              </button>
              <button
                type="button"
                onClick={() => setStartOverOpen(false)}
                className="flex-1 min-h-[56px] px-4 rounded-xl bg-slate-800 border border-white/25 active:bg-slate-700 text-white font-semibold"
              >
                {t.startOverKeepGoing}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* DPDP & Non-Diagnostic Notice Modal */}
      {noticeOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/75 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="notice-modal-title"
        >
          <div className="hud-glass rounded-2xl max-w-lg w-full max-h-[85vh] flex flex-col overflow-hidden shadow-2xl">
            <div className="px-5 py-4 border-b border-white/15 flex items-center justify-between">
              <h2 id="notice-modal-title" className="text-lg font-bold text-white">
                {t.privacyAndNotice}
              </h2>
              <button
                type="button"
                onClick={() => setNoticeOpen(false)}
                aria-label="Close notice"
                className="w-10 h-10 rounded-lg bg-slate-800/80 text-white inline-flex items-center justify-center"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-5 overflow-y-auto text-sm text-slate-200 space-y-3 leading-relaxed">
              <p>{t.consentBody}</p>
              <p>
                <strong>Non-Diagnostic Notice:</strong> This kiosk only collects intake information and
                never diagnoses conditions, names causes, or advises on medications.
              </p>
              <p>
                <strong>Data Retention:</strong> No name or phone number is collected. Sessions are
                pseudonymous and automatically purged after 24 hours.
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
