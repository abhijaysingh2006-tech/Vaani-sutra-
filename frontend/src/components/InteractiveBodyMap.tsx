import React, { useState } from "react";
import { Check, X } from "lucide-react";
import type { TranslationDict } from "../i18n";

export type BodyZoneId = keyof TranslationDict["bodyZones"];

interface ZoneRect {
  id: BodyZoneId;
  x: number;
  y: number;
  w: number;
  h: number;
  rx?: number;
}

const FRONT_ZONES: ZoneRect[] = [
  { id: "head_face", x: 82, y: 2, w: 76, h: 44, rx: 20 },
  { id: "throat_neck", x: 82, y: 46, w: 76, h: 44, rx: 10 },
  { id: "chest", x: 68, y: 90, w: 104, h: 44, rx: 8 },
  { id: "upper_abdomen", x: 68, y: 134, w: 104, h: 44, rx: 8 },
  { id: "lower_abdomen_hip", x: 68, y: 178, w: 104, h: 44, rx: 10 },
  { id: "arm_right_front", x: 10, y: 90, w: 56, h: 110, rx: 14 },
  { id: "arm_left_front", x: 174, y: 90, w: 56, h: 110, rx: 14 },
  { id: "leg_right_front", x: 68, y: 222, w: 50, h: 44, rx: 10 },
  { id: "leg_left_front", x: 122, y: 222, w: 50, h: 44, rx: 10 },
];

const BACK_ZONES: ZoneRect[] = [
  { id: "head_neck_back", x: 82, y: 2, w: 76, h: 88, rx: 20 },
  { id: "upper_back", x: 68, y: 90, w: 104, h: 44, rx: 8 },
  { id: "lower_back", x: 68, y: 134, w: 104, h: 44, rx: 8 },
  { id: "buttock_hip_back", x: 68, y: 178, w: 104, h: 44, rx: 10 },
  { id: "arm_left_back", x: 10, y: 90, w: 56, h: 110, rx: 14 },
  { id: "arm_right_back", x: 174, y: 90, w: 56, h: 110, rx: 14 },
  { id: "leg_left_back", x: 68, y: 222, w: 50, h: 44, rx: 10 },
  { id: "leg_right_back", x: 122, y: 222, w: 50, h: 44, rx: 10 },
];

interface InteractiveBodyMapProps {
  selectedZones: BodyZoneId[];
  onChange: (zones: BodyZoneId[]) => void;
  t: TranslationDict;
}

export const InteractiveBodyMap: React.FC<InteractiveBodyMapProps> = ({
  selectedZones,
  onChange,
  t,
}) => {
  const [view, setView] = useState<"front" | "back">("front");
  const [limitHint, setLimitHint] = useState(false);

  const zones = view === "front" ? FRONT_ZONES : BACK_ZONES;

  const toggleZone = (id: BodyZoneId) => {
    if (selectedZones.includes(id)) {
      setLimitHint(false);
      onChange(selectedZones.filter((z) => z !== id));
      return;
    }
    if (selectedZones.length >= 3) {
      setLimitHint(true);
      return;
    }
    setLimitHint(false);
    onChange([...selectedZones, id]);
  };

  const handleKeyDown = (e: React.KeyboardEvent, id: BodyZoneId) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      toggleZone(id);
    }
  };

  return (
    <div className="w-full h-full flex flex-col items-center justify-between gap-2 min-h-0">
      {/* Front / Back Segmented Toggle (44px) */}
      <div
        role="radiogroup"
        aria-label="Body view"
        className="inline-flex rounded-xl bg-slate-950/60 border border-white/20 p-1 min-h-[44px] shrink-0"
      >
        {(["front", "back"] as const).map((v) => {
          const active = view === v;
          return (
            <button
              key={v}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => setView(v)}
              className={`min-h-[36px] px-5 rounded-lg text-sm font-semibold transition-colors ${
                active ? "bg-[#0F766E] text-white" : "text-slate-200 active:bg-white/10"
              }`}
            >
              {v === "front" ? t.bodyMapFront : t.bodyMapBack}
            </button>
          );
        })}
      </div>

      {/* Silhouette SVG (min-h-[264px] flex child) */}
      <div className="flex-1 w-full min-h-[264px] flex items-center justify-center relative">
        <svg
          viewBox="0 0 240 268"
          preserveAspectRatio="xMidYMid meet"
          className="h-full w-auto max-w-full"
          role="group"
          aria-label="Interactive body map"
        >
          {/* Laterality markers */}
          <text x="8" y="22" fontSize="10" fontWeight="700" fill="#E2E8F0">
            {view === "front" ? `R (${t.bodyMapYourRight})` : `L (${t.bodyMapYourLeft})`}
          </text>
          <text x="232" y="22" fontSize="10" fontWeight="700" fill="#E2E8F0" textAnchor="end">
            {view === "front" ? `L (${t.bodyMapYourLeft})` : `R (${t.bodyMapYourRight})`}
          </text>

          {zones.map((z) => {
            const selected = selectedZones.includes(z.id);
            const label = t.bodyZones[z.id];
            const cx = z.x + z.w / 2;
            const cy = z.y + z.h / 2;
            return (
              <g
                key={z.id}
                role="button"
                tabIndex={0}
                aria-pressed={selected}
                aria-label={label}
                onClick={() => toggleZone(z.id)}
                onKeyDown={(e) => handleKeyDown(e, z.id)}
                className="cursor-pointer focus:outline-none"
              >
                <rect x={z.x} y={z.y} width={z.w} height={z.h} fill="transparent" />
                <rect
                  x={z.x + 3}
                  y={z.y + 2}
                  width={z.w - 6}
                  height={z.h - 4}
                  rx={z.rx ?? 8}
                  fill={selected ? "#0F766E" : "rgba(255, 255, 255, 0.14)"}
                  stroke={selected ? "#5EEAD4" : "rgba(255, 255, 255, 0.45)"}
                  strokeWidth={selected ? "2.5" : "1.5"}
                  className={selected ? "motion-safe:animate-pulse" : ""}
                />
                {selected && (
                  <g transform={`translate(${cx - 8}, ${cy - 8})`} aria-hidden="true">
                    <circle cx="8" cy="8" r="9" fill="#FFFFFF" />
                    <path
                      d="M 4 8.5 L 7 11.5 L 12.5 5"
                      fill="none"
                      stroke="#0F766E"
                      strokeWidth="2.2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </g>
                )}
              </g>
            );
          })}
        </svg>
      </div>

      {/* Reserved 44px Selected Pills Row */}
      <div className="w-full h-[44px] shrink-0 flex items-center gap-1.5 px-1">
        {limitHint ? (
          <div
            aria-live="polite"
            className="w-full text-center text-xs font-semibold text-amber-200 bg-amber-950/70 border border-amber-400/50 rounded-lg py-2"
          >
            {t.bodyMapUpTo3}
          </div>
        ) : selectedZones.length === 0 ? (
          <div className="w-full text-center text-xs text-slate-300">{t.bodyMapUpTo3}</div>
        ) : (
          selectedZones.map((id) => {
            const label = t.bodyZones[id];
            return (
              <button
                key={id}
                type="button"
                onClick={() => toggleZone(id)}
                aria-label={`Remove ${label}`}
                className="flex-1 min-w-0 h-9 px-2.5 rounded-full bg-[#0F766E] border border-white/40 text-white text-xs font-semibold inline-flex items-center justify-between gap-1"
              >
                <span className="inline-flex items-center gap-1 min-w-0">
                  <Check className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{label}</span>
                </span>
                <X className="w-3.5 h-3.5 shrink-0" />
              </button>
            );
          })
        )}
      </div>
    </div>
  );
};
