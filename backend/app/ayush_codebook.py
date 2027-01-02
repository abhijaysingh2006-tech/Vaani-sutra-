"""Loader, diacritic-folding search, and validation for Ayush NAMASTE + ICD-11 TM2 dual codes."""

from __future__ import annotations

import json
import logging
import re
import unicodedata
from pathlib import Path
from typing import Any, Optional

from app.config import get_settings

logger = logging.getLogger("vaani_sutra")

MAX_DUAL_CODES_PER_SESSION = 10


def fold_text(value: str) -> str:
    nfkd = unicodedata.normalize("NFKD", value or "")
    stripped = "".join(ch for ch in nfkd if not unicodedata.combining(ch))
    return " ".join(stripped.lower().split())


def translit_fold(value: str) -> str:
    s = fold_text(value)
    s = s.replace("sh", "s").replace("w", "v").replace("oo", "u").replace("ee", "i").replace("ri", "r")
    s = re.sub(r"h\b", "", s)
    return " ".join(s.split())


class AyushCodebook:
    def __init__(
        self,
        loaded: bool,
        codebook_version: Optional[str],
        source: Optional[str],
        entries: list[dict[str, Any]],
    ) -> None:
        self.loaded = loaded
        self.codebook_version = codebook_version
        self.source = source
        self.entries = entries
        self._by_namaste: dict[str, dict[str, Any]] = {
            str(e["namaste_code"]): e for e in entries if e.get("namaste_code")
        }

    @property
    def entry_count(self) -> int:
        return len(self.entries)

    @property
    def entries_with_tm2(self) -> int:
        return sum(1 for e in self.entries if e.get("tm2_code"))

    def status(self) -> dict[str, Any]:
        return {
            "loaded": self.loaded,
            "codebook_version": self.codebook_version,
            "entry_count": self.entry_count,
            "entries_with_tm2": self.entries_with_tm2,
        }

    def get_entry(self, namaste_code: str) -> Optional[dict[str, Any]]:
        return self._by_namaste.get(namaste_code)

    def search(self, query: str, limit: int = 20) -> list[dict[str, Any]]:
        if not self.loaded:
            return []
        q_raw = (query or "").strip()
        if len(q_raw) < 2:
            return []
        q_folded = fold_text(q_raw)
        q_translit = translit_fold(q_raw)

        exact_code: list[dict[str, Any]] = []
        prefix_matches: list[dict[str, Any]] = []
        substr_matches: list[dict[str, Any]] = []
        translit_matches: list[dict[str, Any]] = []
        def_matches: list[dict[str, Any]] = []

        for entry in self.entries:
            nc = str(entry.get("namaste_code") or "")
            tc = str(entry.get("tm2_code") or "")
            sa = str(entry.get("namaste_term_sa") or "")
            deva = str(entry.get("namaste_term_devanagari") or "")
            en = str(entry.get("namaste_term_en") or "")
            short_def = str(entry.get("definition_short") or "")

            nc_f = fold_text(nc)
            tc_f = fold_text(tc)
            sa_f = fold_text(sa)
            deva_f = fold_text(deva)
            en_f = fold_text(en)
            def_f = fold_text(short_def)

            if q_folded == nc_f or (tc_f and q_folded == tc_f):
                exact_code.append(entry)
            elif (
                nc_f.startswith(q_folded)
                or (tc_f and tc_f.startswith(q_folded))
                or sa_f.startswith(q_folded)
                or (deva_f and deva_f.startswith(q_folded))
                or (en_f and en_f.startswith(q_folded))
            ):
                prefix_matches.append(entry)
            elif (
                q_folded in nc_f
                or (tc_f and q_folded in tc_f)
                or q_folded in sa_f
                or (deva_f and q_folded in deva_f)
                or (en_f and q_folded in en_f)
            ):
                substr_matches.append(entry)
            elif q_translit and (
                q_translit in translit_fold(sa) or (en and q_translit in translit_fold(en))
            ):
                translit_matches.append(entry)
            elif def_f and q_folded in def_f:
                def_matches.append(entry)

        ordered = (exact_code + prefix_matches + substr_matches + translit_matches + def_matches)[:limit]
        return self.resolve_items(ordered)

    def resolve_items(self, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        resolved: list[dict[str, Any]] = []
        for item in items:
            nc = str(item.get("namaste_code") or "").strip()
            entry = self._by_namaste.get(nc)
            if entry:
                resolved.append(
                    {
                        "namaste_code": entry["namaste_code"],
                        "namaste_term_sa": entry.get("namaste_term_sa") or "",
                        "namaste_term_devanagari": entry.get("namaste_term_devanagari"),
                        "namaste_term_en": entry.get("namaste_term_en"),
                        "definition_short": entry.get("definition_short"),
                        "tm2_code": entry.get("tm2_code"),
                        "tm2_title": entry.get("tm2_title"),
                        "source": entry.get("source"),
                    }
                )
        return resolved


_WARNED_STALE_PATHS: set[str] = set()


def load_ayush_codebook() -> AyushCodebook:
    settings = get_settings()
    cb_path = Path(settings.ayush_codebook_path)
    source_dir = cb_path.parent / "source"

    if source_dir.exists():
        src_files = [p for p in source_dir.iterdir() if p.is_file() and p.suffix.lower() in (".csv", ".xlsx")]
        if src_files:
            newest_src = max(p.stat().st_mtime for p in src_files)
            if not cb_path.exists() or cb_path.stat().st_mtime < newest_src:
                key = str(cb_path)
                if key not in _WARNED_STALE_PATHS:
                    _WARNED_STALE_PATHS.add(key)
                    logger.warning(
                        "NAMASTE source file found in %s but %s is missing or stale. "
                        "Run `python scripts/build_ayush_codebook.py` to build the codebook.",
                        source_dir,
                        cb_path,
                    )

    if not cb_path.exists():
        return AyushCodebook(loaded=False, codebook_version=None, source=None, entries=[])

    try:
        data = json.loads(cb_path.read_text(encoding="utf-8"))
        loaded = bool(data.get("codebook_loaded"))
        entries = list(data.get("entries") or [])
        return AyushCodebook(
            loaded=loaded,
            codebook_version=data.get("codebook_version"),
            source=data.get("source"),
            entries=entries,
        )
    except Exception as exc:
        logger.warning("Failed to load Ayush codebook at %s: %s", cb_path, exc)
        return AyushCodebook(loaded=False, codebook_version=None, source=None, entries=[])
