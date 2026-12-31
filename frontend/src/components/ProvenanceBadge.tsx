import React, { useEffect, useId, useRef, useState } from "react";
import { Pencil, Quote } from "lucide-react";
import type { ProvenanceFieldEntry } from "../types";

interface ProvenanceBadgeProps {
  entry?: ProvenanceFieldEntry;
}

export const ProvenanceBadge: React.FC<ProvenanceBadgeProps> = ({ entry }) => {
  const [open, setOpen] = useState(false);
  const [alignRight, setAlignRight] = useState(false);
  const [flipUp, setFlipUp] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popId = useId();

  useEffect(() => {
    if (!open || !btnRef.current) return;
    const rect = btnRef.current.getBoundingClientRect();
    setAlignRight(rect.left + 296 > window.innerWidth - 12);
    setFlipUp(rect.bottom + 150 > window.innerHeight - 12);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        btnRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  if (!entry || !entry.quote) return null;

  return (
    <span
      className="relative inline-flex items-center ml-1.5"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        ref={btnRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        onBlur={(e) => {
          if (!e.currentTarget.parentElement?.contains(e.relatedTarget as Node | null)) {
            setOpen(false);
          }
        }}
        aria-expanded={open}
        aria-describedby={open ? popId : undefined}
        aria-label={`View patient quote (${entry.utterance_id})`}
        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-semibold border focus:outline-none focus:ring-2 focus:ring-[#0F766E] ${
          entry.edited_by_doctor
            ? "bg-[#FFFBEB] border-[#B45309]/40 text-[#B45309]"
            : "bg-[#F0FDF4] border-[#15803D]/30 text-[#0F766E]"
        }`}
      >
        {entry.edited_by_doctor ? <Pencil className="w-3 h-3" /> : <Quote className="w-3 h-3" />}
        {entry.edited_by_doctor && <span>edited by doctor</span>}
      </button>

      {open && (
        <div
          id={popId}
          role="tooltip"
          className={`absolute z-40 w-72 max-w-[calc(100vw-24px)] rounded-lg bg-[#0F172A] text-white p-3 shadow-lg text-xs leading-relaxed ${
            alignRight ? "right-0" : "left-0"
          } ${flipUp ? "bottom-7" : "top-7"}`}
        >
          <div className="font-semibold text-teal-300 mb-1 tabular-nums">
            {entry.utterance_id} · {entry.language.toUpperCase()}
            {entry.ts_utc ? ` · ${new Date(entry.ts_utc).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}
          </div>
          <p
            lang={entry.language || "en"}
            style={{ overflowWrap: "anywhere", lineHeight: 1.6 }}
            className="italic text-slate-100"
          >
            “{entry.quote}”
          </p>
          {entry.edited_by_doctor && (
            <div className="mt-1.5 text-[11px] text-amber-300 font-medium">
              Field edited by doctor (original patient quote preserved)
            </div>
          )}
        </div>
      )}
    </span>
  );
};
