import { api } from "../api";
import type { LanguageCode } from "../types";

export type FixedPromptId =
  | "consent"
  | "demographics"
  | "doctor_preference"
  | "chief_complaint_open";

export class TtsPrefetchManager {
  private cache = new Map<string, Promise<AudioBuffer | null>>();
  private controller: AbortController | null = null;
  private activeCount = 0;
  private queue: Array<() => void> = [];
  private readonly maxConcurrency = 2;

  private makeKey(lang: LanguageCode, promptId: FixedPromptId): string {
    return `${lang}:${promptId}`;
  }

  private ensureController(): AbortController {
    if (!this.controller || this.controller.signal.aborted) {
      this.controller = new AbortController();
    }
    return this.controller;
  }

  private acquireSlot(signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(new DOMException("Aborted", "AbortError"));
    }
    if (this.activeCount < this.maxConcurrency) {
      this.activeCount += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.queue.indexOf(run);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(new DOMException("Aborted", "AbortError"));
      };
      const run = () => {
        signal.removeEventListener("abort", onAbort);
        this.activeCount += 1;
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.queue.push(run);
    });
  }

  private releaseSlot() {
    this.activeCount = Math.max(0, this.activeCount - 1);
    const next = this.queue.shift();
    if (next) next();
  }

  prefetch(
    lang: LanguageCode,
    promptId: FixedPromptId,
    text: string,
    getAudioContext: () => AudioContext
  ): Promise<AudioBuffer | null> {
    const key = this.makeKey(lang, promptId);
    const existing = this.cache.get(key);
    if (existing) return existing;

    const ctrl = this.ensureController();
    const signal = ctrl.signal;

    const promise = (async (): Promise<AudioBuffer | null> => {
      let acquired = false;
      try {
        await this.acquireSlot(signal);
        acquired = true;
        const res = await api.voiceTtsAudio(text, lang, promptId, signal);
        if (res.fallback || signal.aborted) {
          return null;
        }
        const ctx = getAudioContext();
        const decoded = await ctx.decodeAudioData(res.arrayBuffer.slice(0));
        return decoded;
      } catch {
        return null;
      } finally {
        if (acquired) {
          this.releaseSlot();
        }
      }
    })();

    this.cache.set(key, promise);
    // If it resolved to null (e.g. aborted or network miss), allow later retry if not aborted
    promise.then((buf) => {
      if (buf === null && this.cache.get(key) === promise) {
        this.cache.delete(key);
      }
    });
    return promise;
  }

  get(lang: LanguageCode, promptId: FixedPromptId): Promise<AudioBuffer | null> | undefined {
    return this.cache.get(this.makeKey(lang, promptId));
  }

  abortAndClear(): void {
    if (this.controller) {
      this.controller.abort();
      this.controller = null;
    }
    this.queue = [];
    this.cache.clear();
  }
}

export const ttsPrefetch = new TtsPrefetchManager();
