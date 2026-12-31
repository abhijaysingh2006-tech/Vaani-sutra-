import React, { useEffect, useRef, useState, type MutableRefObject } from "react";
import { type MotionValue, useReducedMotion } from "framer-motion";
import type { AvatarState } from "../types";
import { FRAMING, loadGlbAvatarScene, MODEL_YAW, type GlbAvatarInstance } from "./avatar/glbScene";

export interface AIFaceAvatarProps {
  state: AvatarState;
  audioLevelRef?: MutableRefObject<number>;
  analyserRef?: MutableRefObject<AnalyserNode | null>;
  compact?: boolean;
  className?: string;
  onReady?: () => void;
  // Legacy compatibility props
  audioLevel?: MotionValue<number> | number;
  speechAudio?: AudioBuffer | null;
  layoutMode?: "landscape" | "stacked";
  forceSvgFallback?: boolean;
  label?: string;
}

const POSTER_URL = (st: AvatarState) => `/avatars/posters/${st}.webp`;

export const AIFaceAvatar: React.FC<AIFaceAvatarProps> = ({
  state,
  audioLevelRef,
  analyserRef,
  compact = false,
  className = "",
  onReady,
  audioLevel,
  forceSvgFallback = false,
  label = "AI assistant",
}) => {
  const prefersReduced = useReducedMotion();
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const debugBadgeRef = useRef<HTMLDivElement | null>(null);

  // Read ?debug=1 and ?gestures=off once at mount
  const showDebugBadge = useRef<boolean>(
    typeof window !== "undefined" &&
      import.meta.env.VITE_ENABLE_DEBUG === "true" &&
      new URLSearchParams(window.location.search).get("debug") === "1"
  ).current;
  const gesturesOff = useRef<boolean>(
    typeof window !== "undefined" &&
      import.meta.env.VITE_ENABLE_DEBUG === "true" &&
      new URLSearchParams(window.location.search).get("debug") === "1" &&
      new URLSearchParams(window.location.search).get("gestures") === "off"
  ).current;

  // Keep mutable refs for rAF loop so state/prop updates never remount WebGL
  const stateRef = useRef<AvatarState>(state);
  stateRef.current = state;

  const compactRef = useRef<boolean>(compact);
  compactRef.current = compact;

  const reducedRef = useRef<boolean>(Boolean(prefersReduced));
  reducedRef.current = Boolean(prefersReduced);

  const fallbackLevelRef = useRef<number>(typeof audioLevel === "number" ? audioLevel : 0);
  useEffect(() => {
    if (typeof audioLevel === "number") {
      fallbackLevelRef.current = audioLevel;
    } else if (audioLevel && typeof audioLevel.on === "function") {
      fallbackLevelRef.current = audioLevel.get();
      return audioLevel.on("change", (v) => {
        fallbackLevelRef.current = v;
      });
    }
  }, [audioLevel]);

  const [posterVisible, setPosterVisible] = useState(true);
  const [posterFading, setPosterFading] = useState(false);
  const [tier3Halo, setTier3Halo] = useState(false);

  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  useEffect(() => {
    if (forceSvgFallback) {
      setPosterVisible(true);
      setPosterFading(false);
      return;
    }

    const wrapper = wrapperRef.current;
    if (!wrapper) return;

    let isDisposed = false;
    let rafId = 0;
    let fadeTimer = 0;
    let debugTimer = 0;
    let instance: GlbAvatarInstance | null = null;
    let isOffscreen = false;
    let isContextLost = false;
    let lastTime = performance.now();
    let firstFrameDone = false;

    const canvas = document.createElement("canvas");
    canvas.className = "absolute inset-0 w-full h-full bg-transparent pointer-events-none";
    canvas.setAttribute("aria-hidden", "true");
    wrapper.appendChild(canvas);

    const isPaused = () =>
      isDisposed || document.hidden || isOffscreen || compactRef.current || isContextLost;

    const handleContextLost = (e: Event) => {
      e.preventDefault();
      isContextLost = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      setPosterVisible(true);
      setPosterFading(false);
    };

    const handleContextRestored = () => {
      if (isDisposed) return;
      isContextLost = false;
      setPosterVisible(false);
      lastTime = performance.now();
      scheduleTick();
    };

    canvas.addEventListener("webglcontextlost", handleContextLost);
    canvas.addEventListener("webglcontextrestored", handleContextRestored);

    const tick = (now: number) => {
      if (isPaused() || !instance) {
        rafId = 0;
        return;
      }
      const dt = Math.min(0.05, Math.max(0, (now - lastTime) / 1000));
      lastTime = now;

      const lvl = audioLevelRef ? audioLevelRef.current : fallbackLevelRef.current;
      instance.controller.update(dt, {
        state: stateRef.current,
        audioLevel: lvl,
        analyser: analyserRef?.current ?? null,
        reducedMotion: reducedRef.current,
      });
      instance.gesture.update(dt, {
        state: stateRef.current,
        speechLevel: instance.controller.diagnostics.speechLevel,
        synthetic: instance.controller.diagnostics.audioDriver === "synthetic",
        reducedMotion: reducedRef.current,
      });
      instance.render();

      if (!firstFrameDone) {
        firstFrameDone = true;
        setPosterFading(true);
        fadeTimer = window.setTimeout(() => {
          if (!isDisposed) {
            setPosterVisible(false);
            onReadyRef.current?.();
          }
        }, 300);
      }

      rafId = requestAnimationFrame(tick);
    };

    const scheduleTick = () => {
      if (!rafId && !isPaused() && instance) {
        instance.gesture.resetVelocities();
        lastTime = performance.now();
        rafId = requestAnimationFrame(tick);
      }
    };

    const handleVisibility = () => {
      if (document.hidden) {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else {
        scheduleTick();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);

    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        isOffscreen = entry ? !entry.isIntersecting : false;
        if (isOffscreen && rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        } else if (!isOffscreen) {
          scheduleTick();
        }
      },
      { threshold: 0.05 }
    );
    io.observe(wrapper);

    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && instance && rect.width > 0 && rect.height > 0) {
        instance.resize(rect.width, rect.height);
      }
    });
    ro.observe(wrapper);

    // Watch compact prop transitions to resume rAF with reset clock
    const compactPoll = window.setInterval(() => {
      if (!compactRef.current && instance && !rafId && !isPaused()) {
        scheduleTick();
      }
    }, 120);

    if (showDebugBadge) {
      debugTimer = window.setInterval(() => {
        const el = debugBadgeRef.current;
        if (!el || !instance) return;
        const d = instance.controller.diagnostics;
        const g = instance.gesture.diagnostics;
        const features = [
          d.jawActive ? "jaw" : null,
          d.cornersActive ? "corners" : null,
          d.lidBlinkActive ? "lidBlink" : null,
        ]
          .filter(Boolean)
          .join("+") || "none";
        el.textContent =
          `${d.tierLabel} | face:${features} | drv:${d.audioDriver} | open:${d.openness.toFixed(2)} | ` +
          `gest:${g.enabled ? g.activeGroups.join(",") : "off"} | skipF:${g.skippedFingers.join(",") || "none"} | ` +
          `frm:${FRAMING} | beat:${g.currentBeatArm} | yaw:${MODEL_YAW}`;
      }, 250);
    }

    const rect = wrapper.getBoundingClientRect();
    const initW = Math.max(1, rect.width || 640);
    const initH = Math.max(1, rect.height || 640);

    loadGlbAvatarScene(canvas, initW, initH, () => isDisposed, {
      initialState: stateRef.current,
      reducedMotion: reducedRef.current,
      gesturesEnabled: !gesturesOff,
    })
      .then((loaded) => {
        if (isDisposed) {
          loaded.dispose();
          return;
        }
        instance = loaded;
        if (loaded.controller.diagnostics.tier === 3) {
          setTier3Halo(true);
        }
        scheduleTick();
      })
      .catch(() => {
        // Silent fallback to poster still
        if (!isDisposed) {
          setPosterVisible(true);
          setPosterFading(false);
        }
      });

    return () => {
      isDisposed = true;
      canvas.removeEventListener("webglcontextlost", handleContextLost);
      canvas.removeEventListener("webglcontextrestored", handleContextRestored);
      if (rafId) cancelAnimationFrame(rafId);
      window.clearTimeout(fadeTimer);
      window.clearInterval(debugTimer);
      window.clearInterval(compactPoll);
      document.removeEventListener("visibilitychange", handleVisibility);
      io.disconnect();
      ro.disconnect();
      if (instance) {
        instance.dispose();
        instance = null;
      }
      if (canvas.parentNode === wrapper) {
        wrapper.removeChild(canvas);
      }
    };
  }, [forceSvgFallback, showDebugBadge, audioLevelRef, analyserRef]);

  return (
    <>
      {/* Compact 56px mobile strip mode */}
      {compact && (
        <div
          role="img"
          aria-label={label}
          className={`relative w-11 h-11 rounded-full overflow-hidden border-2 shrink-0 ${
            state === "alert"
              ? "border-amber-400 shadow-[0_0_14px_rgba(217,119,6,0.65)]"
              : state === "listening"
              ? "border-teal-400 shadow-[0_0_14px_rgba(20,184,166,0.65)]"
              : "border-white/30"
          } ${className}`}
        >
          <img
            src={POSTER_URL(state)}
            alt=""
            aria-hidden="true"
            className="w-full h-full object-cover object-top"
          />
        </div>
      )}

      <div
        ref={wrapperRef}
        role="img"
        aria-label={label}
        aria-hidden={compact ? "true" : undefined}
        className={`relative w-full h-full flex flex-col items-center justify-center overflow-hidden ${
          compact ? "hidden" : ""
        } ${className}`}
      >
      {/* Tier 3 soft voice-reactive teal halo (only when static mesh) */}
      {tier3Halo && (
        <div
          aria-hidden="true"
          className="absolute inset-0 pointer-events-none"
          style={{
            background:
              state === "alert"
                ? "radial-gradient(closest-side at 50% 48%, rgba(217,119,6,0.28), rgba(217,119,6,0) 100%)"
                : "radial-gradient(closest-side at 50% 48%, rgba(20,184,166,0.28), rgba(20,184,166,0) 100%)",
          }}
        />
      )}

      {/* Poster still shown while loading or on WebGL fallback; fades out 300ms after first frame */}
      {posterVisible && (
        <img
          src={POSTER_URL(state)}
          alt=""
          aria-hidden="true"
          className={`absolute inset-0 w-full h-full object-contain object-center pointer-events-none transition-opacity duration-300 ${
            posterFading ? "opacity-0" : "opacity-100"
          }`}
        />
      )}

      {/* ?debug=1 diagnostics badge (ref-updated at 4 Hz, no React state) */}
      {showDebugBadge && (
        <div
          ref={debugBadgeRef}
          className="absolute top-2 left-2 z-30 px-2.5 py-1 rounded bg-slate-900/75 border border-white/20 text-[11px] font-mono text-teal-200 pointer-events-none"
        >
          loading...
        </div>
      )}
      </div>
    </>
  );
};

export default AIFaceAvatar;
