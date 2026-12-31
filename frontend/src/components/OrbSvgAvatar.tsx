import React, { useEffect, useRef, useState } from "react";
import {
  motion,
  MotionValue,
  useMotionValue,
  useReducedMotion,
  useTransform,
} from "framer-motion";
import type { AvatarState } from "../types";

interface AIFaceAvatarProps {
  state: AvatarState;
  audioLevel: MotionValue<number> | number;
  size?: number;
  forceSvgFallback?: boolean;
}

const VERTEX_SHADER_SRC = `#version 300 es
in vec2 aPosition;
out vec2 vUv;
void main() {
  vUv = aPosition * 0.5 + 0.5;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

const FRAGMENT_SHADER_SRC = `#version 300 es
precision mediump float;
in vec2 vUv;
out vec4 fragColor;

uniform float uTime;
uniform float uAudioLevel;
uniform vec3 uStateColor;
uniform float uTurbulence;

void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float r = length(p);
  float angle = atan(p.y, p.x);

  // Subtle breathing + audio-reactive radius
  float breathe = 0.014 * sin(uTime * 1.6);
  float orbRadius = 0.58 + breathe + uAudioLevel * 0.025;

  // Pale orb core (>= #F0FDFA) so #0F172A features always keep >= 3:1 contrast
  vec3 coreCenter = vec3(1.0, 1.0, 1.0);
  vec3 coreMint = vec3(0.941, 0.992, 0.980); // #F0FDFA
  vec3 coreWarm = mix(coreMint, vec3(0.800, 0.984, 0.945), 0.35 + uAudioLevel * 0.35);
  vec3 coreColor = mix(coreCenter, coreWarm, smoothstep(0.0, orbRadius, r));

  // Rim highlight
  float rimMask = smoothstep(orbRadius - 0.06, orbRadius, r) * (1.0 - smoothstep(orbRadius, orbRadius + 0.03, r));

  // Concentric ripples + rotating aurora in aura
  float rippleWave = sin((r - orbRadius) * 28.0 - uTime * 4.5);
  float rippleStrength = (0.18 + uAudioLevel * 0.65) * exp(-max(0.0, r - orbRadius) * 5.0);
  float aurora = 0.5 + 0.5 * sin(angle * 3.0 + uTime * (1.4 + uTurbulence * 1.5));

  float outerAura = exp(-max(0.0, r - orbRadius) * 5.2) * (0.42 + uTurbulence * 0.25 + uAudioLevel * 0.25);
  vec3 auraCol = mix(uStateColor, vec3(0.078, 0.722, 0.651), aurora * 0.35 * uTurbulence);

  // Compose core + rim + aura over transparent background
  float inside = 1.0 - smoothstep(orbRadius - 0.015, orbRadius + 0.015, r);
  vec3 col = mix(auraCol, coreColor, inside);
  col = mix(col, uStateColor, rimMask * 0.85);
  col += uStateColor * max(0.0, rippleWave) * rippleStrength * (1.0 - inside);

  float alpha = clamp(inside + outerAura + max(0.0, rippleWave) * rippleStrength * 0.6, 0.0, 1.0);
  if (r > 0.98) {
    alpha *= smoothstep(1.0, 0.94, r);
  }
  fragColor = vec4(col, alpha);
}`;

const STATE_TARGETS: Record<AvatarState, { color: [number, number, number]; turbulence: number }> = {
  idle: { color: [0.059, 0.463, 0.431], turbulence: 0.15 }, // #0F766E
  listening: { color: [0.078, 0.722, 0.651], turbulence: 0.65 }, // #14B8A6
  thinking: { color: [0.059, 0.463, 0.431], turbulence: 1.0 },
  speaking: { color: [0.059, 0.52, 0.47], turbulence: 0.55 },
  alert: { color: [0.851, 0.467, 0.024], turbulence: 0.45 }, // #D97706 (amber)
};

export const OrbSvgAvatar: React.FC<AIFaceAvatarProps> = ({
  state,
  audioLevel,
  size = 220,
  forceSvgFallback = false,
}) => {
  const prefersReduced = useReducedMotion();
  const internalLevel = useMotionValue(typeof audioLevel === "number" ? audioLevel : 0);
  const levelMV = typeof audioLevel === "number" ? internalLevel : audioLevel;

  useEffect(() => {
    if (typeof audioLevel === "number") {
      internalLevel.set(audioLevel);
    }
  }, [audioLevel, internalLevel]);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef<AvatarState>(state);
  const audioRef = useRef<number>(typeof audioLevel === "number" ? audioLevel : 0);
  stateRef.current = state;

  useEffect(() => {
    const unsub = levelMV.on("change", (v) => {
      audioRef.current = v;
    });
    return () => unsub();
  }, [levelMV]);

  const [webglActive, setWebglActive] = useState<boolean>(false);

  // WebGL2 lifecycle
  useEffect(() => {
    if (prefersReduced || forceSvgFallback || size < 80) {
      setWebglActive(false);
      return;
    }

    const canvas = canvasRef.current;
    if (!canvas) return;

    const isDisposedRef = { current: false };
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    let dprLockedTo1 = false;
    const bufferSize = Math.round(size * dpr);
    canvas.width = bufferSize;
    canvas.height = bufferSize;

    let gl: WebGL2RenderingContext | null = null;
    try {
      gl = canvas.getContext("webgl2", {
        alpha: true,
        antialias: true,
        premultipliedAlpha: false,
      });
    } catch {
      gl = null;
    }

    if (!gl) {
      setWebglActive(false);
      return;
    }

    let program: WebGLProgram | null = null;
    let vbo: WebGLBuffer | null = null;
    let vs: WebGLShader | null = null;
    let fs: WebGLShader | null = null;
    let rafId: number | null = null;
    let paused = document.hidden;

    const compileShader = (type: number, src: string): WebGLShader | null => {
      if (!gl) return null;
      const sh = gl.createShader(type);
      if (!sh) return null;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        gl.deleteShader(sh);
        return null;
      }
      return sh;
    };

    const initGL = (): boolean => {
      if (!gl || isDisposedRef.current) return false;
      vs = compileShader(gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
      fs = compileShader(gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
      if (!vs || !fs) return false;

      program = gl.createProgram();
      if (!program) return false;
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        return false;
      }

      vbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
        gl.STATIC_DRAW
      );

      const loc = gl.getAttribLocation(program, "aPosition");
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      return true;
    };

    const cleanupResources = () => {
      if (!gl) return;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (vbo) {
        gl.deleteBuffer(vbo);
        vbo = null;
      }
      if (program) {
        gl.deleteProgram(program);
        program = null;
      }
      if (vs) {
        gl.deleteShader(vs);
        vs = null;
      }
      if (fs) {
        gl.deleteShader(fs);
        fs = null;
      }
    };

    if (!initGL()) {
      cleanupResources();
      setWebglActive(false);
      return;
    }

    setWebglActive(true);

    let currColor: [number, number, number] = [...STATE_TARGETS[stateRef.current].color];
    let currTurb = STATE_TARGETS[stateRef.current].turbulence;
    let lastTime = performance.now();
    let frameSumMs = 0;
    let frameCount = 0;
    let windowStart = lastTime;
    const startTime = lastTime;

    const render = (now: number) => {
      if (isDisposedRef.current || paused || !gl || !program) return;
      const dt = Math.min(0.1, (now - lastTime) / 1000);
      lastTime = now;

      // Adaptive DPR check over 1 second
      if (!dprLockedTo1 && dpr > 1) {
        frameSumMs += dt * 1000;
        frameCount += 1;
        if (now - windowStart >= 1000) {
          const avg = frameSumMs / Math.max(1, frameCount);
          if (avg > 24) {
            dpr = 1;
            dprLockedTo1 = true;
            canvas.width = size;
            canvas.height = size;
            gl.viewport(0, 0, size, size);
          }
          frameSumMs = 0;
          frameCount = 0;
          windowStart = now;
        }
      }

      // Time-based 400ms lerp
      const target = STATE_TARGETS[stateRef.current];
      const alpha = Math.min(1, dt / 0.4);
      currColor[0] += (target.color[0] - currColor[0]) * alpha;
      currColor[1] += (target.color[1] - currColor[1]) * alpha;
      currColor[2] += (target.color[2] - currColor[2]) * alpha;
      currTurb += (target.turbulence - currTurb) * alpha;

      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(program);

      const uTimeLoc = gl.getUniformLocation(program, "uTime");
      const uAudioLoc = gl.getUniformLocation(program, "uAudioLevel");
      const uColorLoc = gl.getUniformLocation(program, "uStateColor");
      const uTurbLoc = gl.getUniformLocation(program, "uTurbulence");

      gl.uniform1f(uTimeLoc, (now - startTime) / 1000);
      gl.uniform1f(uAudioLoc, audioRef.current);
      gl.uniform3f(uColorLoc, currColor[0], currColor[1], currColor[2]);
      gl.uniform1f(uTurbLoc, currTurb);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      rafId = requestAnimationFrame(render);
    };

    const handleContextLost = (e: Event) => {
      e.preventDefault();
      if (isDisposedRef.current) return;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      setWebglActive(false);
    };

    const handleContextRestored = () => {
      if (isDisposedRef.current) return;
      if (initGL()) {
        setWebglActive(true);
        lastTime = performance.now();
        if (!paused) rafId = requestAnimationFrame(render);
      }
    };

    const handleVisibility = () => {
      if (isDisposedRef.current) return;
      paused = document.hidden;
      if (!paused && rafId === null) {
        lastTime = performance.now();
        rafId = requestAnimationFrame(render);
      } else if (paused && rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    canvas.addEventListener("webglcontextlost", handleContextLost);
    canvas.addEventListener("webglcontextrestored", handleContextRestored);
    document.addEventListener("visibilitychange", handleVisibility);

    if (!paused) {
      rafId = requestAnimationFrame(render);
    }

    return () => {
      isDisposedRef.current = true;
      canvas.removeEventListener("webglcontextlost", handleContextLost);
      canvas.removeEventListener("webglcontextrestored", handleContextRestored);
      document.removeEventListener("visibilitychange", handleVisibility);
      cleanupResources();
      try {
        gl?.getExtension("WEBGL_lose_context")?.loseContext();
      } catch {
        // ignore
      }
    };
  }, [prefersReduced, forceSvgFallback, size]);

  // Blinking timer (3.5-5s)
  const [isBlinking, setIsBlinking] = useState(false);
  useEffect(() => {
    if (prefersReduced) return;
    let timeoutId: number;
    const scheduleBlink = () => {
      const delay = 3500 + Math.random() * 1500;
      timeoutId = window.setTimeout(() => {
        setIsBlinking(true);
        window.setTimeout(() => {
          setIsBlinking(false);
          scheduleBlink();
        }, 140);
      }, delay);
    };
    scheduleBlink();
    return () => window.clearTimeout(timeoutId);
  }, [prefersReduced]);

  // MotionValue-driven facial transforms
  const mouthScaleY = useTransform(levelMV, [0, 1], [0.4, 1.85]);
  const mouthScaleX = useTransform(levelMV, [0, 1], [0.95, 1.12]);

  const isAlert = state === "alert";
  const isListening = state === "listening";
  const isThinking = state === "thinking";
  const isSpeaking = state === "speaking";
  const isMini = size < 80;

  const pupilX = isThinking ? 4 : 0;
  const pupilY = isThinking ? -4 : 0;
  const eyeScale = isListening ? 1.12 : 1;
  const leftBrowY = isAlert ? -2 : isSpeaking ? -2.5 : isListening ? -2 : 0;
  const rightBrowY = isAlert ? -2 : isSpeaking ? -2.5 : isListening ? -2 : 0;
  const leftBrowRotate = isAlert ? -10 : 0;
  const rightBrowRotate = isAlert ? 10 : 0;

  const fallbackBg = isAlert
    ? "radial-gradient(circle, #FFFFFF 45%, #FEF3C7 78%, #D97706 100%)"
    : "radial-gradient(circle, #FFFFFF 45%, #CCFBF1 78%, #0F766E 100%)";

  return (
    <motion.div
      layout="position"
      className="relative flex items-center justify-center select-none shrink-0"
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {/* Layer 1: WebGL2 Orb Canvas (fixed CSS px) */}
      <canvas
        ref={canvasRef}
        style={{
          width: size,
          height: size,
          display: webglActive ? "block" : "none",
        }}
        className="absolute inset-0 pointer-events-none"
      />

      {/* Static CSS/SVG Gradient Orb Fallback */}
      {!webglActive && (
        <div
          className="absolute inset-2 rounded-full border-2 transition-colors duration-300"
          style={{
            background: fallbackBg,
            borderColor: isAlert ? "#D97706" : "#0F766E",
          }}
        />
      )}

      {/* Layer 2: Sculpted Bust Portrait SVG Features (#0F172A for >= 3:1 contrast on pale orb core) */}
      <svg
        viewBox="0 0 240 240"
        className="relative z-10 w-full h-full pointer-events-none"
        role="img"
        aria-label={`AI assistant avatar in ${state} state`}
      >
        <defs>
          <linearGradient id="bustShade" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.95" />
            <stop offset="65%" stopColor="#F1F5F9" stopOpacity="0.9" />
            <stop offset="100%" stopColor="#CBD5E1" stopOpacity="0.85" />
          </linearGradient>
        </defs>

        <motion.g
          style={{ transformOrigin: "120px 120px" }}
          animate={
            prefersReduced
              ? { rotate: 0 }
              : isListening
              ? { rotate: -2.5 }
              : { rotate: 0 }
          }
          transition={{ duration: 0.3 }}
        >
          {/* Sculpted Bust Neck & Shoulders (hidden below 80px) */}
          {!isMini && (
            <g>
              <path
                d="M 74 196 Q 92 178 105 174 L 105 162 L 135 162 L 135 174 Q 148 178 166 196 Q 144 206 120 206 Q 96 206 74 196 Z"
                fill="url(#bustShade)"
                stroke="#0F172A"
                strokeWidth="2.4"
                strokeLinejoin="round"
              />
              {/* Head & Jawline */}
              <path
                d="M 68 98 C 68 56, 172 56, 172 98 C 172 136, 152 164, 120 170 C 88 164, 68 136, 68 98 Z"
                fill="url(#bustShade)"
                stroke="#0F172A"
                strokeWidth="2.6"
              />
              {/* Ears */}
              <path
                d="M 67 98 C 60 98, 60 118, 68 120"
                fill="#F1F5F9"
                stroke="#0F172A"
                strokeWidth="2.2"
                strokeLinecap="round"
              />
              <path
                d="M 173 98 C 180 98, 180 118, 172 120"
                fill="#F1F5F9"
                stroke="#0F172A"
                strokeWidth="2.2"
                strokeLinecap="round"
              />
              {/* Sculpted Hairline & Crown */}
              <path
                d="M 69 90 C 72 54, 168 54, 171 90 C 158 72, 138 66, 120 67 C 102 66, 82 72, 69 90 Z"
                fill="#0F172A"
                opacity="0.88"
              />
              {/* Subtle Cheekbone & Chin Contours */}
              <path
                d="M 78 126 Q 84 138 96 144"
                fill="none"
                stroke="#64748B"
                strokeWidth="1.5"
                strokeLinecap="round"
                opacity="0.55"
              />
              <path
                d="M 162 126 Q 156 138 144 144"
                fill="none"
                stroke="#64748B"
                strokeWidth="1.5"
                strokeLinecap="round"
                opacity="0.55"
              />
              {/* Sculpted Nose Bridge & Tip */}
              <path
                d="M 120 98 L 117 123 Q 120 127 124 123"
                fill="none"
                stroke="#0F172A"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <path
                d="M 113 125 Q 116 127 118 126 M 122 126 Q 124 127 127 125"
                fill="none"
                stroke="#0F172A"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </g>
          )}

          {/* Brows (hidden below 80px) */}
          {!isMini && (
            <>
              <motion.path
                d="M 76 89 Q 90 82 104 87"
                fill="none"
                stroke="#0F172A"
                strokeWidth="3.6"
                strokeLinecap="round"
                style={{ transformOrigin: "90px 86px" }}
                animate={{ y: leftBrowY, rotate: leftBrowRotate }}
                transition={{ duration: 0.25 }}
              />
              <motion.path
                d="M 136 87 Q 150 82 164 89"
                fill="none"
                stroke="#0F172A"
                strokeWidth="3.6"
                strokeLinecap="round"
                style={{ transformOrigin: "150px 86px" }}
                animate={{ y: rightBrowY, rotate: rightBrowRotate }}
                transition={{ duration: 0.25 }}
              />
            </>
          )}

          {/* Almond Eyes with pupils & catchlights */}
          <motion.g
            style={{ transformOrigin: "90px 103px" }}
            animate={{ scaleY: isBlinking ? 0.08 : eyeScale, scaleX: eyeScale }}
            transition={{ duration: 0.12 }}
          >
            <path
              d="M 78 103 Q 90 92 102 103 Q 90 113 78 103 Z"
              fill="#FFFFFF"
              stroke="#0F172A"
              strokeWidth="2.6"
            />
            <motion.circle
              cx="90"
              cy="103"
              r="4.8"
              fill="#0F172A"
              animate={{ x: pupilX, y: pupilY }}
              transition={{ duration: 0.3 }}
            />
            <circle cx="91.8" cy="101" r="1.7" fill="#FFFFFF" />
          </motion.g>

          <motion.g
            style={{ transformOrigin: "150px 103px" }}
            animate={{ scaleY: isBlinking ? 0.08 : eyeScale, scaleX: eyeScale }}
            transition={{ duration: 0.12 }}
          >
            <path
              d="M 138 103 Q 150 92 162 103 Q 150 113 138 103 Z"
              fill="#FFFFFF"
              stroke="#0F172A"
              strokeWidth="2.6"
            />
            <motion.circle
              cx="150"
              cy="103"
              r="4.8"
              fill="#0F172A"
              animate={{ x: pupilX, y: pupilY }}
              transition={{ duration: 0.3 }}
            />
            <circle cx="151.8" cy="101" r="1.7" fill="#FFFFFF" />
          </motion.g>

          {/* Mouth */}
          {isSpeaking ? (
            <motion.ellipse
              cx="120"
              cy="144"
              rx="14"
              ry="5.5"
              fill="#0F172A"
              style={{
                scaleY: mouthScaleY,
                scaleX: mouthScaleX,
                transformOrigin: "120px 144px",
              }}
            />
          ) : isAlert ? (
            <path
              d="M 105 147 Q 120 140 135 147"
              fill="none"
              stroke="#0F172A"
              strokeWidth="3.8"
              strokeLinecap="round"
            />
          ) : isThinking ? (
            <path
              d="M 108 144 Q 120 144 132 142"
              fill="none"
              stroke="#0F172A"
              strokeWidth="3.4"
              strokeLinecap="round"
            />
          ) : (
            <path
              d="M 104 140 Q 120 152 136 140"
              fill="none"
              stroke="#0F172A"
              strokeWidth="3.8"
              strokeLinecap="round"
            />
          )}
        </motion.g>
      </svg>
    </motion.div>
  );
};
