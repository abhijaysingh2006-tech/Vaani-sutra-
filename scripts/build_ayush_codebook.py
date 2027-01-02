#!/usr/bin/env python3
"""Build backend/app/data/ayush_dual_codes.json from an official NAMASTE CSV export.

Working-directory independent (uses Path(__file__).resolve()).
Never auto-picks among ambiguous matches.
"""

from __future__ import annotations

import argparse
import csv
import difflib
import hashlib
import io
import json
import re
import sys
import unicodedata
from pathlib import Path
from typing import Any, Optional

ROOT_DIR = Path(__file__).resolve().parents[1]
SOURCE_DIR = ROOT_DIR / "backend" / "app" / "data" / "source"
DEFAULT_SOURCE_CSV = SOURCE_DIR / "namaste_ayurveda.csv"
CURATED_PATH = SOURCE_DIR / "curated_terms.txt"
OUTPUT_PATH = ROOT_DIR / "backend" / "app" / "data" / "ayush_dual_codes.json"
REPORT_PATH = SOURCE_DIR / "build_report.md"

GENERATION_NOTE = "Generated deterministically from official NAMASTE export and curated_terms.txt."

COLUMN_MAP: dict[str, list[str]] = {
    "namaste_code": ["NAMC_CODE", "namaste_code", "code"],
    "namaste_term": ["NAMC_term", "NAMC_TERM", "namaste_term", "namaste_term_sa", "term", "Sanskrit Term"],
    "namaste_term_diacritical": ["NAMC _term_diacritical", "NAMC_term_diacritical", "namaste_term_sa", "term_sa"],
    "namaste_term_devanagari": ["NAMC _term_DEVANAGARI", "NAMC_term_DEVANAGARI", "namaste_term_devanagari", "devanagari"],
    "namaste_term_en": ["namaste_term_en", "English Name", "English Term", "Name English", "term_en"],
    "definition_short": ["short_definition", "Short_definition", "definition_short"],
    "definition_long": ["long_definition", "Long_definition"],
    "system_branch": ["ontology_branches", "system", "branch"],
    "tm2_code": ["tm2_code", "ICD11_TM2_CODE", "TM2_CODE", "ICD11_CODE"],
    "tm2_title": ["tm2_title", "ICD11_TM2_TITLE", "TM2_TITLE", "ICD11_TITLE"],
}


def fold_text(value: str) -> str:
    nfkd = unicodedata.normalize("NFKD", value or "")
    stripped = "".join(ch for ch in nfkd if not unicodedata.combining(ch))
    return " ".join(stripped.lower().split())


def translit_fold(value: str) -> str:
    s = fold_text(value)
    s = s.replace("sh", "s").replace("w", "v").replace("oo", "u").replace("ee", "i").replace("ri", "r")
    s = re.sub(r"h\b", "", s)
    return " ".join(s.split())


def _read_text_with_encoding(path: Path) -> tuple[str, str]:
    raw = path.read_bytes()
    for enc in ("utf-8-sig", "utf-16", "cp1252"):
        try:
            text = raw.decode(enc)
            return unicodedata.normalize("NFC", text), enc
        except UnicodeDecodeError:
            continue
    raise ValueError(f"Could not decode {path.name} with utf-8-sig, utf-16, or cp1252.")


def _detect_delimiter(text: str) -> str:
    sample = "\n".join(text.splitlines()[:20])
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=",;\t")
        return dialect.delimiter
    except Exception:
        return ","


def _parse_csv_rows(path: Path) -> tuple[list[str], list[dict[str, str]], dict[str, Any]]:
    text, enc = _read_text_with_encoding(path)
    delim = _detect_delimiter(text)
    raw_rows = list(csv.reader(io.StringIO(text), delimiter=delim))
    non_blank: list[tuple[int, list[str]]] = [
        (i + 1, [unicodedata.normalize("NFC", c.strip()) for c in r])
        for i, r in enumerate(raw_rows)
        if any(c.strip() for c in r)
    ]
    header_idx: Optional[int] = None
    header_lineno = 0
    headers: list[str] = []
    for idx, (lineno, row) in enumerate(non_blank):
        if sum(1 for c in row if c) >= 3:
            header_idx = idx
            header_lineno = lineno
            headers = row
            break
    if header_idx is None:
        raise ValueError(f"No header row found in {path.name}")

    records: list[dict[str, str]] = []
    for _lineno, row in non_blank[header_idx + 1 :]:
        rec = {headers[i]: (row[i] if i < len(row) else "") for i in range(len(headers)) if headers[i]}
        records.append(rec)
    meta = {"encoding": enc, "delimiter": delim, "header_row": header_lineno, "headers": headers}
    return headers, records, meta


def _map_columns(headers: list[str]) -> dict[str, Optional[str]]:
    lower_to_actual = {h.strip().lower(): h for h in headers if h.strip()}
    mapping: dict[str, Optional[str]] = {}
    for field, candidates in COLUMN_MAP.items():
        matched_hdr: Optional[str] = None
        for cand in candidates:
            actual = lower_to_actual.get(cand.strip().lower())
            if actual is not None:
                matched_hdr = actual
                break
        mapping[field] = matched_hdr

    if not mapping["namaste_code"] or not mapping["namaste_term"]:
        raise ValueError(
            f"Required columns missing (namaste_code={mapping['namaste_code']}, "
            f"namaste_term={mapping['namaste_term']}). Actual headers: {headers}"
        )
    return mapping


def _read_curated_terms(path: Path) -> list[tuple[int, str, Optional[str]]]:
    terms: list[tuple[int, str, Optional[str]]] = []
    if not path.exists():
        return terms
    for lineno, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = unicodedata.normalize("NFC", raw.strip())
        if not line or line.startswith("#"):
            continue
        if "=" in line:
            term_part, code_part = line.split("=", 1)
            terms.append((lineno, term_part.strip(), code_part.strip() or None))
        elif "|" in line:
            term_part, code_part = line.split("|", 1)
            terms.append((lineno, term_part.strip(), code_part.strip() or None))
        else:
            terms.append((lineno, line, None))
    return terms


def _format_markdown_report(rep: dict[str, Any]) -> str:
    lines: list[str] = []
    lines.append("# NAMASTE Codebook Build Report")
    lines.append("")
    lines.append(rep["note"])
    lines.append("")
    lines.append("## Summary")
    lines.append(f"- Source file: `{rep.get('source') or 'none'}`")
    lines.append(f"- Rows read: {rep['rows_read']}")
    lines.append(f"- Rows kept (Ayurveda): {rep['rows_kept']}")
    lines.append(f"- Curated terms: {rep['curated_count']}")
    lines.append(f"- Matched / pinned: {len(rep['matched'])}")
    lines.append(f"- Ambiguous: {len(rep['ambiguous'])}")
    lines.append(f"- Unmatched: {len(rep['unmatched'])}")
    lines.append(f"- Entries with TM2 code: {rep['entries_with_tm2']}")
    lines.append(f"- Codebook version: `{rep.get('codebook_version')}`")
    lines.append("")
    lines.append("## Column Mapping")
    for field, hdr in (rep.get("column_mapping") or {}).items():
        lines.append(f"- `{field}`: `{hdr or 'none'}`")
    lines.append("")
    lines.append("## MATCHED")
    if not rep["matched"]:
        lines.append("_None_")
    else:
        lines.append("| Term | Tier | NAMASTE Code | Transliterated Term | English | TM2 Code |")
        lines.append("| :--- | :--- | :--- | :--- | :--- | :--- |")
        for m in rep["matched"]:
            lines.append(
                f"| {m['term']} | {m['tier']} | `{m['namaste_code']}` | {m['namaste_term_sa']} | "
                f"{m['namaste_term_en'] or 'none in export'} | {m['tm2_code'] or 'none in export'} |"
            )
    lines.append("")
    lines.append("## AMBIGUOUS")
    if not rep["ambiguous"]:
        lines.append("_None_")
    else:
        for amb in rep["ambiguous"]:
            lines.append(f"### {amb['term']} (tier: {amb['tier']})")
            for idx, c in enumerate(amb["candidates"], 1):
                desc = c["namaste_term_en"] or c["definition_short"] or "—"
                branch = c["branch"] or "—"
                tm2 = c["tm2_code"] or "none"
                deva = c["namaste_term_devanagari"] or "—"
                lines.append(
                    f"{idx}. `{c['namaste_code']}` | {c['namaste_term_sa']} | {deva} | {desc} | {branch} | TM2: {tm2}"
                )
            lines.append("")
            lines.append("Ready-to-paste options for `curated_terms.txt`:")
            lines.append("```text")
            for c in amb["candidates"]:
                lines.append(f"# {amb['term']} = {c['namaste_code']}")
            lines.append("```")
            lines.append("")
    lines.append("## UNMATCHED")
    if not rep["unmatched"]:
        lines.append("_None_")
    else:
        for u in rep["unmatched"]:
            lines.append(f"### {u['term']}")
            if not u["similar"]:
                lines.append("- No similar rows (ratio >= 0.75).")
            else:
                lines.append("| Ratio | NAMASTE Code | Transliterated Term | Devanagari | English / Short Def | Branch | TM2 |")
                lines.append("| :--- | :--- | :--- | :--- | :--- | :--- | :--- |")
                for s in u["similar"]:
                    desc = s["namaste_term_en"] or s["definition_short"] or "—"
                    lines.append(
                        f"| {s['ratio']:.2f} | `{s['namaste_code']}` | {s['namaste_term_sa']} | "
                        f"{s['namaste_term_devanagari'] or '—'} | {desc} | {s['branch'] or '—'} | {s['tm2_code'] or 'none'} |"
                    )
            lines.append("")
    lines.append("## DATA PROBLEMS")
    probs = rep.get("data_problems") or {}
    lines.append(f"- Duplicate NAMASTE codes: {len(probs.get('duplicate_codes', []))}")
    for d in probs.get("duplicate_codes", []):
        lines.append(f"  - `{d['code']}` ({d['count']} rows)")
    lines.append(f"- Rows with empty NAMASTE code: {probs.get('empty_code_rows', 0)}")
    lines.append(f"- TM2 codes without title: {len(probs.get('tm2_without_title', []))}")
    lines.append("")
    return "\n".join(lines)


def build_codebook(
    source_dir: Path = SOURCE_DIR,
    curated_path: Path = CURATED_PATH,
    output_path: Path = OUTPUT_PATH,
    report_path: Optional[Path] = REPORT_PATH,
    source_file: Optional[Path] = None,
) -> dict[str, Any]:
    curated = _read_curated_terms(curated_path)

    src_file: Optional[Path] = None
    if source_file is not None and source_file.exists():
        src_file = source_file
    elif source_dir == SOURCE_DIR and DEFAULT_SOURCE_CSV.exists():
        src_file = DEFAULT_SOURCE_CSV
    elif source_dir.exists():
        csvs = sorted(p for p in source_dir.iterdir() if p.is_file() and p.suffix.lower() == ".csv")
        if csvs:
            src_file = csvs[0]

    if src_file is None:
        payload: dict[str, Any] = {
            "codebook_loaded": False,
            "codebook_version": None,
            "entries": [],
            "note": GENERATION_NOTE,
            "source": None,
        }
        output_path.parent.mkdir(parents=True, exist_ok=True)
        with output_path.open("w", encoding="utf-8", newline="\n") as f:
            f.write(json.dumps(payload, indent=2, ensure_ascii=False, sort_keys=True) + "\n")
        return {
            "status": "no_source",
            "note": GENERATION_NOTE,
            "source": None,
            "rows_read": 0,
            "rows_kept": 0,
            "curated_count": len(curated),
            "codebook_version": None,
            "entries_with_tm2": 0,
            "column_mapping": {},
            "matched": [],
            "unmatched": [{"term": t, "similar": []} for _ln, t, _c in curated],
            "ambiguous": [],
            "data_problems": {"duplicate_codes": [], "empty_code_rows": 0, "tm2_without_title": []},
            "output_path": str(output_path),
        }

    headers, raw_rows, meta = _parse_csv_rows(src_file)
    col_map = _map_columns(headers)

    # Check data problems and extract normalized records (file is Ayurveda-only if no Siddha/Unani branch exists)
    code_counts: dict[str, int] = {}
    empty_code_rows = 0
    tm2_without_title: list[str] = []
    normalized_rows: list[dict[str, Any]] = []

    for r in raw_rows:
        code = (r.get(col_map["namaste_code"] or "") or "").strip()
        if not code:
            empty_code_rows += 1
            continue
        code_counts[code] = code_counts.get(code, 0) + 1
        term_plain = (r.get(col_map["namaste_term"] or "") or "").strip()
        term_diac = (r.get(col_map["namaste_term_diacritical"] or "") or "").strip()
        term_deva = (r.get(col_map["namaste_term_devanagari"] or "") or "").strip() or None
        term_en = (r.get(col_map["namaste_term_en"] or "") or "").strip() or None
        def_short = (r.get(col_map["definition_short"] or "") or "").strip() or None
        branch = (r.get(col_map["system_branch"] or "") or "").strip() or None
        tm2_code = (r.get(col_map["tm2_code"] or "") or "").strip() or None
        tm2_title = (r.get(col_map["tm2_title"] or "") or "").strip() or None
        if tm2_code and not tm2_title:
            tm2_without_title.append(code)

        sa_display = term_diac or term_plain
        search_names = [x for x in (term_plain, term_diac, term_en) if x]
        normalized_rows.append(
            {
                "namaste_code": code,
                "namaste_term_sa": sa_display,
                "namaste_term_devanagari": term_deva,
                "namaste_term_en": term_en,
                "definition_short": def_short,
                "tm2_code": tm2_code,
                "tm2_title": tm2_title,
                "branch": branch,
                "source": src_file.name,
                "_search_names": search_names,
                "_exact": [x.lower() for x in search_names],
                "_tier2": [fold_text(x) for x in search_names],
                "_tier3": [translit_fold(x) for x in search_names],
            }
        )

    duplicate_codes = [{"code": c, "count": n} for c, n in sorted(code_counts.items()) if n > 1]
    by_code: dict[str, dict[str, Any]] = {}
    for nr in normalized_rows:
        by_code.setdefault(nr["namaste_code"], nr)

    hasher = hashlib.sha256()
    hasher.update(src_file.read_bytes())
    if curated_path.exists():
        hasher.update(curated_path.read_bytes())
    codebook_version = hasher.hexdigest()[:16]

    entries: list[dict[str, Any]] = []
    seen_entry_codes: set[str] = set()
    matched: list[dict[str, Any]] = []
    ambiguous: list[dict[str, Any]] = []
    unmatched: list[dict[str, Any]] = []
    pin_confirmations: list[dict[str, Any]] = []

    rows_by_code: dict[str, list[dict[str, Any]]] = {}
    for nr in normalized_rows:
        rows_by_code.setdefault(nr["namaste_code"], []).append(nr)

    for lineno, term, pinned_code in curated:
        if pinned_code is not None:
            matching_pinned = rows_by_code.get(pinned_code, [])
            if not matching_pinned:
                raise ValueError(
                    f"Pinned code '{pinned_code}' on line {lineno} of curated_terms.txt does not exist in {src_file.name}."
                )
            if len(matching_pinned) > 1:
                raise ValueError(
                    f"Pinned code '{pinned_code}' on line {lineno} of curated_terms.txt appears on {len(matching_pinned)} rows in {src_file.name}."
                )
            row = matching_pinned[0]
            tier = "pinned"
            cands = [row]

            t3_cur = translit_fold(term)
            best_ratio = max((difflib.SequenceMatcher(None, t3_cur, t3).ratio() for t3 in row["_tier3"]), default=0.0)
            warn_msg = f'WARNING: pinned row does not resemble "{term}"' if best_ratio < 0.6 else None
            raw_row_match = next(
                (rr for rr in raw_rows if (rr.get(col_map["namaste_code"] or "") or "").strip() == pinned_code),
                {},
            )
            pin_confirmations.append(
                {
                    "term": term,
                    "namaste_code": row["namaste_code"],
                    "term_plain": (raw_row_match.get(col_map["namaste_term"] or "") or "").strip(),
                    "namaste_term_sa": row["namaste_term_sa"],
                    "namaste_term_devanagari": row["namaste_term_devanagari"] or "—",
                    "definition_short": (row["definition_short"] or "—")[:120],
                    "ratio": best_ratio,
                    "warning": warn_msg,
                }
            )
        else:
            t1 = term.strip().lower()
            t2 = fold_text(term)
            t3 = translit_fold(term)
            cands = [nr for nr in normalized_rows if t1 in nr["_exact"]]
            tier = "tier1_exact"
            if not cands:
                cands = [nr for nr in normalized_rows if t2 in nr["_tier2"]]
                tier = "tier2_diacritic"
            if not cands:
                cands = [nr for nr in normalized_rows if t3 in nr["_tier3"]]
                tier = "tier3_translit"

        if len(cands) == 1:
            c = cands[0]
            if c["namaste_code"] not in seen_entry_codes:
                seen_entry_codes.add(c["namaste_code"])
                entries.append(
                    {
                        "definition_short": c["definition_short"],
                        "namaste_code": c["namaste_code"],
                        "namaste_term_devanagari": c["namaste_term_devanagari"],
                        "namaste_term_en": c["namaste_term_en"],
                        "namaste_term_sa": c["namaste_term_sa"],
                        "source": c["source"],
                        "tm2_code": c["tm2_code"],
                        "tm2_title": c["tm2_title"],
                    }
                )
            matched.append(
                {
                    "term": term,
                    "tier": tier,
                    "namaste_code": c["namaste_code"],
                    "namaste_term_sa": c["namaste_term_sa"],
                    "namaste_term_en": c["namaste_term_en"],
                    "tm2_code": c["tm2_code"],
                }
            )
        elif len(cands) > 1:
            ambiguous.append(
                {
                    "term": term,
                    "tier": tier,
                    "candidates": [
                        {
                            "namaste_code": c["namaste_code"],
                            "namaste_term_sa": c["namaste_term_sa"],
                            "namaste_term_devanagari": c["namaste_term_devanagari"],
                            "namaste_term_en": c["namaste_term_en"],
                            "definition_short": c["definition_short"],
                            "branch": c["branch"],
                            "tm2_code": c["tm2_code"],
                        }
                        for c in cands
                    ],
                }
            )
        else:
            t3_query = translit_fold(term)
            sim_rows: list[dict[str, Any]] = []
            for nr in normalized_rows:
                best = max((difflib.SequenceMatcher(None, t3_query, cand_t3).ratio() for cand_t3 in nr["_tier3"]), default=0.0)
                if best >= 0.75:
                    sim_rows.append(
                        {
                            "ratio": best,
                            "namaste_code": nr["namaste_code"],
                            "namaste_term_sa": nr["namaste_term_sa"],
                            "namaste_term_devanagari": nr["namaste_term_devanagari"],
                            "namaste_term_en": nr["namaste_term_en"],
                            "definition_short": nr["definition_short"],
                            "branch": nr["branch"],
                            "tm2_code": nr["tm2_code"],
                        }
                    )
            sim_rows.sort(key=lambda x: (-x["ratio"], x["namaste_code"]))
            unmatched.append({"term": term, "similar": sim_rows[:5]})

    entries.sort(key=lambda e: e["namaste_code"])
    payload = {
        "codebook_loaded": len(entries) > 0,
        "codebook_version": codebook_version,
        "entries": entries,
        "note": GENERATION_NOTE,
        "source": src_file.name,
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("w", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps(payload, indent=2, ensure_ascii=False, sort_keys=True) + "\n")

    report = {
        "status": "built",
        "note": GENERATION_NOTE,
        "source": src_file.name,
        "meta": meta,
        "rows_read": len(raw_rows),
        "rows_kept": len(normalized_rows),
        "curated_count": len(curated),
        "codebook_version": codebook_version,
        "entries_with_tm2": sum(1 for e in entries if e.get("tm2_code")),
        "column_mapping": col_map,
        "matched": matched,
        "ambiguous": ambiguous,
        "unmatched": unmatched,
        "pin_confirmations": pin_confirmations,
        "data_problems": {
            "duplicate_codes": duplicate_codes,
            "empty_code_rows": empty_code_rows,
            "tm2_without_title": tm2_without_title,
        },
        "output_path": str(output_path),
    }

    if report_path is not None:
        report_path.parent.mkdir(parents=True, exist_ok=True)
        with report_path.open("w", encoding="utf-8", newline="\n") as f:
            f.write(_format_markdown_report(report))

    return report


def search_export_candidates(
    words: list[str],
    source_file: Path = DEFAULT_SOURCE_CSV,
    group_a: Optional[list[str]] = None,
    group_b: Optional[list[str]] = None,
    prefer_terms: Optional[list[str]] = None,
    prefer_defs: Optional[list[str]] = None,
    label: Optional[str] = None,
    limit: int = 8,
) -> dict[str, Any]:
    headers, raw_rows, _meta = _parse_csv_rows(source_file)
    col_map = _map_columns(headers)

    folded_words = [(w.strip(), translit_fold(w.strip())) for w in words if w.strip()]
    a_folded = {translit_fold(w) for w in (group_a or []) if w.strip()}
    b_folded = {translit_fold(w) for w in (group_b or []) if w.strip()}
    pref_t_folded = {translit_fold(w) for w in (prefer_terms or []) if w.strip()}
    pref_d_folded = {translit_fold(w) for w in (prefer_defs or []) if w.strip()}

    primary_fields = [
        ("NAMC_term", col_map["namaste_term"]),
        ("diacritical", col_map["namaste_term_diacritical"]),
        ("devanagari", col_map["namaste_term_devanagari"]),
        ("english", col_map["namaste_term_en"]),
        ("short_definition", col_map["definition_short"]),
    ]
    long_field = col_map.get("definition_long")

    def _scan(include_long: bool) -> list[dict[str, Any]]:
        hits: list[dict[str, Any]] = []
        for r in raw_rows:
            code = (r.get(col_map["namaste_code"] or "") or "").strip()
            if not code:
                continue
            fields = list(primary_fields)
            if include_long and long_field:
                fields.append(("long-definition match", long_field))

            matched_pairs: list[str] = []
            matched_kw_folded: set[str] = set()
            hit_pref_term = False
            hit_pref_def = False
            used_long = False

            for fname, hdr in fields:
                if not hdr:
                    continue
                val = (r.get(hdr) or "").strip()
                if not val:
                    continue
                val_folded = translit_fold(val)
                val_raw_lower = val.lower()
                for orig_w, fw in folded_words:
                    if (fw and fw in val_folded) or (orig_w.lower() in val_raw_lower):
                        matched_pairs.append(f"{orig_w} ({fname})")
                        matched_kw_folded.add(fw)
                        if fname == "long-definition match":
                            used_long = True
                if fname in ("NAMC_term", "diacritical", "devanagari", "english"):
                    if any(pt in val_folded for pt in pref_t_folded):
                        hit_pref_term = True
                if fname == "short_definition":
                    if any(pd in val_folded for pd in pref_d_folded):
                        hit_pref_def = True

            if not matched_kw_folded:
                continue

            if a_folded and b_folded:
                has_a = bool(matched_kw_folded & a_folded)
                has_b = bool(matched_kw_folded & b_folded)
                if has_a and has_b:
                    tier_rank = 0
                elif has_a:
                    tier_rank = 1
                else:
                    tier_rank = 2
            elif pref_t_folded or pref_d_folded:
                tier_rank = 0 if (hit_pref_term or hit_pref_def) else 1
            else:
                tier_rank = 0

            hits.append(
                {
                    "tier_rank": tier_rank,
                    "match_count": len(matched_kw_folded),
                    "used_long": used_long,
                    "namaste_code": code,
                    "term_plain": (r.get(col_map["namaste_term"] or "") or "").strip(),
                    "term_diac": (r.get(col_map["namaste_term_diacritical"] or "") or "").strip(),
                    "term_deva": (r.get(col_map["namaste_term_devanagari"] or "") or "").strip(),
                    "short_def": (r.get(col_map["definition_short"] or "") or "").strip()[:120],
                    "tm2_code": (r.get(col_map["tm2_code"] or "") or "").strip() or "none",
                    "matched_where": ", ".join(dict.fromkeys(matched_pairs)),
                }
            )
        hits.sort(key=lambda x: (x["tier_rank"], x["used_long"], -x["match_count"], x["namaste_code"]))
        return hits

    results = _scan(include_long=False)
    if len(results) < 3 and long_field:
        results = _scan(include_long=True)

    return {"total": len(results), "top": results[:limit], "label": label}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Build or search NAMASTE Ayush codebook.")
    parser.add_argument("--search", type=str, default=None, help="Comma-separated keywords (read-only)")
    parser.add_argument("--group-a", type=str, default=None, help="Optional group A keywords for dual-hit ranking")
    parser.add_argument("--group-b", type=str, default=None, help="Optional group B keywords for dual-hit ranking")
    parser.add_argument("--prefer-terms", type=str, default=None, help="Preferred term keywords")
    parser.add_argument("--prefer-defs", type=str, default=None, help="Preferred short_definition keywords")
    parser.add_argument("--label", type=str, default="TERM", help="Label for ready-to-paste lines")
    args = parser.parse_args()

    if args.search is not None:
        words = [w.strip() for w in args.search.split(",") if w.strip()]
        ga = [w.strip() for w in args.group_a.split(",")] if args.group_a else None
        gb = [w.strip() for w in args.group_b.split(",")] if args.group_b else None
        pt = [w.strip() for w in args.prefer_terms.split(",")] if args.prefer_terms else None
        pd = [w.strip() for w in args.prefer_defs.split(",")] if args.prefer_defs else None
        res = search_export_candidates(words, group_a=ga, group_b=gb, prefer_terms=pt, prefer_defs=pd, label=args.label)
        print(f"Total matching rows: {res['total']}")
        print("| Rank | NAMASTE Code | Transliterated | Diacritical | Devanagari | Short Definition (120 chars) | Matched (Field) | TM2 |")
        print("| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |")
        for idx, row in enumerate(res["top"], 1):
            print(
                f"| {idx} | `{row['namaste_code']}` | {row['term_plain']} | {row['term_diac']} | "
                f"{row['term_deva'] or '—'} | {row['short_def'] or '—'} | {row['matched_where']} | {row['tm2_code']} |"
            )
        print("")
        for row in res["top"]:
            print(f"# {res['label']} = {row['namaste_code']}")
        sys.exit(0)

    rep = build_codebook()
    if rep.get("pin_confirmations"):
        print("## Pin Confirmation")
        print("| Curated Term | Code | Transliterated | Diacritical | Devanagari | Short Definition (120 chars) |")
        print("| :--- | :--- | :--- | :--- | :--- | :--- |")
        for pc in rep["pin_confirmations"]:
            print(
                f"| {pc['term']} | `{pc['namaste_code']}` | {pc['term_plain']} | {pc['namaste_term_sa']} | "
                f"{pc['namaste_term_devanagari']} | {pc['definition_short']} |"
            )
        for pc in rep["pin_confirmations"]:
            if pc.get("warning"):
                print(pc["warning"])
        print("")
    print(_format_markdown_report(rep))
    sys.exit(0)
