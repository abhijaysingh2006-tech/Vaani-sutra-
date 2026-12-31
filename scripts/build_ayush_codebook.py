#!/usr/bin/env python3
"""Build backend/app/data/ayush_dual_codes.json from an official NAMASTE CSV/XLSX export.

Reads:
  - backend/app/data/source/curated_terms.txt
  - First *.csv or *.xlsx file found in backend/app/data/source/

Never auto-picks among ambiguous matches. Outputs an empty codebook schema
(codebook_loaded=false) if no source export file is present.
"""

from __future__ import annotations

import csv
import hashlib
import json
import sys
import unicodedata
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parents[1]
SOURCE_DIR = ROOT_DIR / "backend" / "app" / "data" / "source"
CURATED_PATH = SOURCE_DIR / "curated_terms.txt"
OUTPUT_PATH = ROOT_DIR / "backend" / "app" / "data" / "ayush_dual_codes.json"


def fold_text(value: str) -> str:
    nfkd = unicodedata.normalize("NFKD", value or "")
    stripped = "".join(ch for ch in nfkd if not unicodedata.combining(ch))
    return " ".join(stripped.lower().split())


def _read_curated_terms(path: Path) -> list[tuple[str, str | None]]:
    terms: list[tuple[str, str | None]] = []
    if not path.exists():
        return terms
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if "|" in line:
            term_part, code_part = line.split("|", 1)
            terms.append((term_part.strip(), code_part.strip() or None))
        else:
            terms.append((line, None))
    return terms


def _col_index_from_ref(ref: str) -> int:
    letters = "".join(ch for ch in ref if ch.isalpha())
    idx = 0
    for ch in letters:
        idx = idx * 26 + (ord(ch.upper()) - ord("A") + 1)
    return max(0, idx - 1)


def _read_xlsx_rows(path: Path) -> list[dict[str, str]]:
    with zipfile.ZipFile(path, "r") as zf:
        shared_strings: list[str] = []
        if "xl/sharedStrings.xml" in zf.namelist():
            root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in root.iter():
                if si.tag.endswith("}si") or si.tag == "si":
                    parts = [t.text or "" for t in si.iter() if t.tag.endswith("}t") or t.tag == "t"]
                    shared_strings.append("".join(parts))

        sheet_names = sorted(n for n in zf.namelist() if n.startswith("xl/worksheets/sheet") and n.endswith(".xml"))
        if not sheet_names:
            return []
        sheet_root = ET.fromstring(zf.read(sheet_names[0]))
        raw_rows: list[list[str]] = []
        for row_el in sheet_root.iter():
            if not (row_el.tag.endswith("}row") or row_el.tag == "row"):
                continue
            row_vals: list[str] = []
            for cell in row_el:
                if not (cell.tag.endswith("}c") or cell.tag == "c"):
                    continue
                ref = cell.attrib.get("r", "")
                col_idx = _col_index_from_ref(ref) if ref else len(row_vals)
                while len(row_vals) <= col_idx:
                    row_vals.append("")
                ctype = cell.attrib.get("t", "")
                val_text = ""
                for child in cell:
                    if child.tag.endswith("}v") or child.tag == "v":
                        val_text = child.text or ""
                    elif child.tag.endswith("}is") or child.tag == "is":
                        val_text = "".join(t.text or "" for t in child.iter() if t.tag.endswith("}t") or t.tag == "t")
                if ctype == "s" and val_text.isdigit():
                    s_idx = int(val_text)
                    val_text = shared_strings[s_idx] if 0 <= s_idx < len(shared_strings) else ""
                row_vals[col_idx] = val_text.strip()
            if any(v for v in row_vals):
                raw_rows.append(row_vals)

    if not raw_rows:
        return []
    headers = [h.strip() for h in raw_rows[0]]
    records: list[dict[str, str]] = []
    for row in raw_rows[1:]:
        rec = {headers[i]: (row[i] if i < len(row) else "") for i in range(len(headers)) if headers[i]}
        records.append(rec)
    return records


def _read_source_rows(path: Path) -> list[dict[str, str]]:
    if path.suffix.lower() == ".csv":
        with path.open("r", encoding="utf-8-sig", newline="") as f:
            return [{k.strip(): (v or "").strip() for k, v in row.items() if k} for row in csv.DictReader(f)]
    if path.suffix.lower() == ".xlsx":
        return _read_xlsx_rows(path)
    raise ValueError(f"Unsupported source format: {path.suffix}")


def _pick_field(row: dict[str, str], candidates: tuple[str, ...]) -> str:
    lower_map = {fold_text(k): v for k, v in row.items()}
    for c in candidates:
        fc = fold_text(c)
        if fc in lower_map and lower_map[fc]:
            return lower_map[fc].strip()
    return ""


def build_codebook(
    source_dir: Path = SOURCE_DIR,
    curated_path: Path = CURATED_PATH,
    output_path: Path = OUTPUT_PATH,
) -> dict[str, Any]:
    curated = _read_curated_terms(curated_path)
    source_files = sorted(
        p for p in source_dir.iterdir()
        if p.is_file() and p.suffix.lower() in (".csv", ".xlsx")
    ) if source_dir.exists() else []

    if not source_files:
        payload: dict[str, Any] = {
            "codebook_loaded": False,
            "codebook_version": None,
            "source": None,
            "entries": [],
        }
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        return {
            "status": "no_source",
            "matched": [],
            "unmatched": [t for t, _ in curated],
            "ambiguous": [],
            "output_path": str(output_path),
        }

    src_file = source_files[0]
    rows = _read_source_rows(src_file)

    hasher = hashlib.sha256()
    hasher.update(src_file.read_bytes())
    if curated_path.exists():
        hasher.update(curated_path.read_bytes())
    codebook_version = hasher.hexdigest()[:16]

    entries: list[dict[str, Any]] = []
    matched: list[str] = []
    unmatched: list[str] = []
    ambiguous: list[dict[str, Any]] = []

    for term, explicit_code in curated:
        term_folded = fold_text(term)
        candidates: list[dict[str, str]] = []
        for row in rows:
            code = _pick_field(row, ("namaste_code", "NAMC_CODE", "NAMC_ID", "code", "Code"))
            sa = _pick_field(row, ("namaste_term_sa", "NAMC_term", "NAMC_TERM", "term_sa", "Sanskrit Term", "Term"))
            en = _pick_field(row, ("namaste_term_en", "Name English", "English Term", "term_en", "Short_definition"))
            tm2_code = _pick_field(row, ("tm2_code", "ICD11_TM2_CODE", "TM2_CODE", "ICD11_CODE"))
            tm2_title = _pick_field(row, ("tm2_title", "ICD11_TM2_TITLE", "TM2_TITLE", "ICD11_TITLE"))
            if not code:
                continue
            if explicit_code:
                if code.strip().lower() == explicit_code.strip().lower():
                    candidates.append({"code": code, "sa": sa or term, "en": en or sa or term, "tm2_code": tm2_code, "tm2_title": tm2_title})
            else:
                if fold_text(sa) == term_folded or fold_text(en) == term_folded:
                    candidates.append({"code": code, "sa": sa or term, "en": en or sa or term, "tm2_code": tm2_code, "tm2_title": tm2_title})

        if len(candidates) == 1:
            c = candidates[0]
            entries.append({
                "namaste_code": c["code"],
                "namaste_term_sa": c["sa"],
                "namaste_term_en": c["en"],
                "tm2_code": c["tm2_code"] or None,
                "tm2_title": c["tm2_title"] or None,
                "source": src_file.name,
            })
            matched.append(f"{term} -> {c['code']}")
        elif len(candidates) == 0:
            unmatched.append(term)
        else:
            ambiguous.append({
                "term": term,
                "codes": [c["code"] for c in candidates],
            })

    payload = {
        "codebook_loaded": True,
        "codebook_version": codebook_version,
        "source": src_file.name,
        "entries": entries,
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return {
        "status": "built",
        "source": src_file.name,
        "codebook_version": codebook_version,
        "matched": matched,
        "unmatched": unmatched,
        "ambiguous": ambiguous,
        "output_path": str(output_path),
    }


if __name__ == "__main__":
    report = build_codebook()
    print(json.dumps(report, indent=2, ensure_ascii=False))
    sys.exit(0)
