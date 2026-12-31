import type { MotionValue } from "framer-motion";
import { api } from "../api";
import type { LanguageCode } from "../types";
import { ttsPrefetch, type FixedPromptId } from "./ttsPrefetch";

const LOCALE_MAP: Record<LanguageCode, string> = {
  en: "en-IN",
  hi: "hi-IN",
  kn: "kn-IN",
  ta: "ta-IN",
  te: "te-IN",
  mr: "mr-IN",
};

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

export const MIC_SILENCE_STOP_MS = 1500;
export const MIC_MAX_DURATION_MS = 30_000;

export class KioskAudioController {
  private audioCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private rafId: number | null = null;
  private activeSource: AudioBufferSourceNode | null = null;
  private recognition: SpeechRecognitionLike | null = null;
  private micMaxTimer: number | null = null;
  private micEndCallback: (() => void) | null = null;
  private levelMV: MotionValue<number>;
  private levelRef?: { current: number };
  private analyserRef?: { current: AnalyserNode | null };
  private smoothed = 0;

  constructor(
    levelMV: MotionValue<number>,
    levelRef?: { current: number },
    analyserRef?: { current: AnalyserNode | null }
  ) {
    this.levelMV = levelMV;
    this.levelRef = levelRef;
    this.analyserRef = analyserRef;
  }

  private setLevel(v: number) {
    this.levelMV.set(v);
    if (this.levelRef) {
      this.levelRef.current = v;
    }
  }

  private ensureContext(): AudioContext {
    if (!this.audioCtx || this.audioCtx.state === "closed") {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.audioCtx = new Ctx();
    }
    if (this.audioCtx.state === "suspended") {
      void this.audioCtx.resume();
    }
    return this.audioCtx;
  }

  getAudioContext = (): AudioContext => {
    return this.ensureContext();
  };

  /**
   * Synchronously resume the shared AudioContext inside a user tap handler
   * and play a 1-sample silent buffer for iOS Safari unlock.
   */
  unlockAudio(): void {
    try {
      const ctx = this.ensureContext();
      if (ctx.state === "suspended") {
        void ctx.resume();
      }
      const silent = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = silent;
      src.connect(ctx.destination);
      src.start(0);
    } catch {
      // Ignore if AudioContext is unavailable in headless/restricted environments
    }
  }

  private stopRaf() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.smoothed = 0;
    this.setLevel(0);
  }

  async speak(
    text: string,
    language: LanguageCode,
    onStart?: () => void,
    onEnd?: () => void,
    onSpeechAudio?: (buf: AudioBuffer | null) => void,
    options?: { promptId?: FixedPromptId; mountMs?: number }
  ): Promise<void> {
    this.stopSpeaking();
    onStart?.();
    onSpeechAudio?.(null);

    const promptId = options?.promptId;
    const mountMs = options?.mountMs;

    // Try prefetched AudioBuffer or Sarvam TTS binary endpoint
    try {
      let buffer: AudioBuffer | null = null;
      if (promptId) {
        const prefetched = ttsPrefetch.get(language, promptId);
        if (prefetched) {
          buffer = await prefetched;
        }
      }
      if (!buffer) {
        const res = await api.voiceTtsAudio(text, language, promptId);
        if (!res.fallback) {
          const ctx = this.ensureContext();
          buffer = await ctx.decodeAudioData(res.arrayBuffer.slice(0));
        }
      }

      if (buffer) {
        const ctx = this.ensureContext();
        onSpeechAudio?.(buffer);
        const source = ctx.createBufferSource();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        source.buffer = buffer;
        source.connect(analyser);
        analyser.connect(ctx.destination);
        this.activeSource = source;
        if (this.analyserRef) {
          this.analyserRef.current = analyser;
        }

        const data = new Uint8Array(analyser.fftSize);
        const tick = () => {
          analyser.getByteTimeDomainData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i++) {
            const v = (data[i] - 128) / 128;
            sum += v * v;
          }
          const rms = Math.min(1, Math.sqrt(sum / data.length) * 3.5);
          this.smoothed = this.smoothed * 0.65 + rms * 0.35;
          this.setLevel(this.smoothed);
          this.rafId = requestAnimationFrame(tick);
        };

        await new Promise<void>((resolve) => {
          source.onended = () => {
            this.stopRaf();
            this.activeSource = null;
            if (this.analyserRef) {
              this.analyserRef.current = null;
            }
            onSpeechAudio?.(null);
            onEnd?.();
            resolve();
          };
          source.start();
          if (import.meta.env.DEV && promptId && mountMs !== undefined) {
            console.info(`[TTS startup] ${promptId} (${language}): ${(performance.now() - mountMs).toFixed(1)}ms`);
          }
          this.rafId = requestAnimationFrame(tick);
        });
        return;
      }
    } catch {
      // Fall back to browser speechSynthesis
    }

    // Browser speechSynthesis fallback with sine cadence + boundary pulse
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      onEnd?.();
      return;
    }

    await new Promise<void>((resolve) => {
      try {
        window.speechSynthesis.cancel();
        const utter = new SpeechSynthesisUtterance(text);
        utter.lang = LOCALE_MAP[language] || "en-IN";
        utter.rate = 0.96;

        let active = true;
        let boundaryBoost = 0;
        const startTime = performance.now();
        let maxTimer = 0;
        let startGuardTimer = 0;

        const tick = (now: number) => {
          if (!active) return;
          const t = (now - startTime) / 1000;
          const sine = 0.35 + 0.3 * Math.abs(Math.sin(t * 7.5));
          boundaryBoost *= 0.85;
          this.setLevel(Math.min(1, sine + boundaryBoost));
          this.rafId = requestAnimationFrame(tick);
        };

        const finish = () => {
          if (!active) return;
          active = false;
          window.clearTimeout(maxTimer);
          window.clearTimeout(startGuardTimer);
          this.stopRaf();
          onEnd?.();
          resolve();
        };

        utter.onstart = () => {
          window.clearTimeout(startGuardTimer);
          this.rafId = requestAnimationFrame(tick);
        };
        utter.onboundary = () => {
          boundaryBoost = 0.35;
        };
        utter.onend = finish;
        utter.onerror = finish;

        // Safety timeout in case browser speechSynthesis hangs (or lacks an Indic voice)
        const maxMs = Math.max(2500, Math.min(12000, text.length * 85));
        maxTimer = window.setTimeout(finish, maxMs);
        startGuardTimer = window.setTimeout(finish, 1200);
        window.speechSynthesis.speak(utter);
      } catch {
        this.stopRaf();
        onEnd?.();
        resolve();
      }
    });
  }

  stopSpeaking() {
    if (this.analyserRef) {
      this.analyserRef.current = null;
    }
    if (this.activeSource) {
      try {
        this.activeSource.stop();
      } catch {
        // ignore
      }
      this.activeSource = null;
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }
    }
    this.stopRaf();
  }

  isSpeechRecognitionSupported(): boolean {
    if (typeof window === "undefined") return false;
    const w = window as unknown as Record<string, unknown>;
    return Boolean(w.SpeechRecognition || w.webkitSpeechRecognition);
  }

  async startListening(
    language: LanguageCode,
    onTranscript: (text: string) => void,
    onError: (msg: string) => void,
    onEnd?: () => void
  ): Promise<void> {
    this.stopListening();
    this.micEndCallback = onEnd || null;
    const startedAt = performance.now();
    let lastSoundAt = startedAt;
    let heardSpeech = false;

    this.micMaxTimer = window.setTimeout(() => {
      const cb = this.micEndCallback;
      this.stopListening();
      cb?.();
    }, MIC_MAX_DURATION_MS);

    // Start mic analyser for live RMS ripples + 1.5s silence stop
    try {
      if (navigator.mediaDevices?.getUserMedia) {
        this.micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const ctx = this.ensureContext();
        const src = ctx.createMediaStreamSource(this.micStream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        src.connect(analyser);
        const data = new Uint8Array(analyser.fftSize);
        const tick = () => {
          if (!this.micStream) return;
          analyser.getByteTimeDomainData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i++) {
            const v = (data[i] - 128) / 128;
            sum += v * v;
          }
          const rms = Math.min(1, Math.sqrt(sum / data.length) * 4);
          this.smoothed = this.smoothed * 0.7 + rms * 0.3;
          this.setLevel(this.smoothed);
          const now = performance.now();
          if (rms > 0.04) {
            heardSpeech = true;
            lastSoundAt = now;
          } else if (heardSpeech && now - lastSoundAt >= MIC_SILENCE_STOP_MS) {
            const cb = this.micEndCallback;
            this.stopListening();
            cb?.();
            return;
          }
          this.rafId = requestAnimationFrame(tick);
        };
        this.rafId = requestAnimationFrame(tick);
      }
    } catch {
      // Mic permission denied or unavailable
    }

    const w = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionLike;
      webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    };
    const SR = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!SR) {
      this.stopListening();
      onError("Speech recognition is not supported in this browser. Please use the chips or keyboard.");
      return;
    }

    const rec = new SR();
    rec.lang = LOCALE_MAP[language] || "en-IN";
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    let gotResult = false;
    rec.onresult = (ev) => {
      const transcript = ev.results?.[0]?.[0]?.transcript?.trim();
      this.stopListening();
      if (transcript) {
        gotResult = true;
        onTranscript(transcript);
      }
    };
    rec.onerror = (ev) => {
      this.stopListening();
      onError(ev.error || "Voice recognition error");
    };
    rec.onend = () => {
      this.stopListening();
      if (!gotResult) {
        onEnd?.();
      }
    };
    this.recognition = rec;
    rec.start();
  }

  stopListening() {
    if (this.micMaxTimer !== null) {
      window.clearTimeout(this.micMaxTimer);
      this.micMaxTimer = null;
    }
    this.micEndCallback = null;
    if (this.recognition) {
      try {
        this.recognition.stop();
      } catch {
        // ignore
      }
      this.recognition = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => t.stop());
      this.micStream = null;
    }
    this.stopRaf();
  }

  simulateDemoMic(durationMs = 1600): Promise<void> {
    this.stopRaf();
    const start = performance.now();
    return new Promise((resolve) => {
      const tick = (now: number) => {
        const elapsed = now - start;
        if (elapsed >= durationMs) {
          this.stopRaf();
          resolve();
          return;
        }
        const wave = 0.4 + 0.5 * Math.abs(Math.sin(elapsed / 120));
        this.setLevel(wave);
        this.rafId = requestAnimationFrame(tick);
      };
      this.rafId = requestAnimationFrame(tick);
    });
  }

  cleanupAll() {
    this.stopListening();
    this.stopSpeaking();
    if (this.audioCtx && this.audioCtx.state !== "closed") {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }
}
