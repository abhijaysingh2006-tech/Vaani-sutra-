import json
import re
import unicodedata
from pathlib import Path
from typing import Any, Optional

from pydantic import BaseModel

TRIAGE_RULES_VERSION = "1.1.0"

_RULES_DIR = Path(__file__).resolve().parents[1] / "triage_rules"
_SEVERITY_RANK = {"critical": 3, "high": 2, "medium": 1, "low": 0}


class TriageMatch(BaseModel):
    rule_id: str
    severity: str
    utterance_id: Optional[str] = None


class TriageEvaluationResult(BaseModel):
    rule_version: str
    red_flag: bool
    matched_rule_id: Optional[str] = None
    matches: list[TriageMatch] = []
    utterance_id: Optional[str] = None
    reason: Optional[str] = None
    is_self_harm: bool = False


def normalize_for_triage(text: str, preserve_colon: bool = False) -> str:
    """NFC normalize, lowercase, and strip punctuation while preserving Unicode letters/marks."""
    nfc = unicodedata.normalize("NFC", text or "").lower()
    cleaned = "".join(
        ch
        if (
            unicodedata.category(ch)[0] in ("L", "M", "N")
            or ch.isspace()
            or (preserve_colon and ch == ":")
        )
        else " "
        for ch in nfc
    )
    return re.sub(r"\s+", " ", cleaned).strip()


def _load_rules_file(version: str = TRIAGE_RULES_VERSION) -> dict[str, Any]:
    path = _RULES_DIR / f"{version}.json"
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def _is_negated(norm_text: str, match_start: int, match_end: int, negation_tokens: list[str], window: int) -> bool:
    prefix_words = norm_text[:match_start].split()
    pre_window = " ".join(prefix_words[-window:]) if prefix_words else ""
    suffix_words = norm_text[match_end:].split()
    post_window = " ".join(suffix_words[:3]) if suffix_words else ""

    for neg in negation_tokens:
        norm_neg = normalize_for_triage(neg)
        if not norm_neg:
            continue
        if re.search(rf"(?:^|\s){re.escape(norm_neg)}(?:$|\s)", pre_window):
            return True
        if re.match(rf"^{re.escape(norm_neg)}(?:$|\s)", post_window):
            return True
    return False


def _pattern_matches_unnegated(
    norm_text: str,
    pattern: str,
    negation_tokens: list[str],
    negation_window: int,
) -> bool:
    is_zone_tok = pattern.startswith("zone:")
    norm_pat = normalize_for_triage(pattern, preserve_colon=is_zone_tok)
    if not norm_pat:
        return False
    regex = re.compile(rf"(?:^|\s){re.escape(norm_pat)}(?:$|\s)" if is_zone_tok else rf"(?:^|\s){re.escape(norm_pat)}")

    for m in regex.finditer(norm_text):
        if is_zone_tok:
            return True
        if not _is_negated(norm_text, m.start(), m.end(), negation_tokens, negation_window):
            return True
    return False


def _utterance_text_with_zones(text: str, zones: Optional[list[str]] = None) -> str:
    zone_tokens = " ".join(f"zone:{z}" for z in (zones or []))
    return f"{zone_tokens} {text or ''}".strip()


def evaluate_triage(
    text: str,
    utterance_id: Optional[str] = None,
    version: str = TRIAGE_RULES_VERSION,
    zones: Optional[list[str]] = None,
    recent_patient_utterances: Optional[list[dict[str, Any]]] = None,
) -> TriageEvaluationResult:
    """
    Evaluate triage rules against the current patient utterance.
    For `requires_all` rules, evaluates across the current utterance plus up to 2 previous
    patient utterances; the matched utterance_id is the one that completed the combination.
    """
    current_combined = normalize_for_triage(_utterance_text_with_zones(text, zones), preserve_colon=True)
    if not current_combined:
        return TriageEvaluationResult(
            rule_version=version,
            red_flag=False,
            utterance_id=utterance_id,
        )

    window_texts: list[str] = [current_combined]
    if recent_patient_utterances:
        for prev in recent_patient_utterances[-2:]:
            prev_str = _utterance_text_with_zones(
                str(prev.get("text", "")),
                prev.get("zones"),
            )
            norm_prev = normalize_for_triage(prev_str, preserve_colon=True)
            if norm_prev:
                window_texts.append(norm_prev)

    cfg = _load_rules_file(version)
    negation_tokens: list[str] = cfg.get("negation_tokens", [])
    rules: list[dict[str, Any]] = cfg.get("rules", [])

    matched_rules: list[dict[str, Any]] = []
    for rule in rules:
        window = int(rule.get("negation_window", 4))
        requires_all = rule.get("requires_all")
        patterns = rule.get("patterns")

        hit = False
        if requires_all:
            # Each group can match in any of the up-to-3 recent patient utterances,
            # AND at least one group must match in the current utterance so it's newly completed.
            all_groups_matched = all(
                any(
                    _pattern_matches_unnegated(wt, p, negation_tokens, window)
                    for wt in window_texts
                    for p in group
                )
                for group in requires_all
            )
            current_contributed = any(
                _pattern_matches_unnegated(current_combined, p, negation_tokens, window)
                for group in requires_all
                for p in group
            )
            hit = all_groups_matched and current_contributed
        elif patterns:
            hit = any(_pattern_matches_unnegated(current_combined, p, negation_tokens, window) for p in patterns)

        if hit:
            matched_rules.append(rule)

    if not matched_rules:
        return TriageEvaluationResult(
            rule_version=version,
            red_flag=False,
            utterance_id=utterance_id,
        )

    matched_rules.sort(key=lambda r: _SEVERITY_RANK.get(r.get("severity", "high"), 1), reverse=True)
    top = matched_rules[0]

    return TriageEvaluationResult(
        rule_version=version,
        red_flag=True,
        matched_rule_id=top["id"],
        matches=[
            TriageMatch(
                rule_id=r["id"],
                severity=r["severity"],
                utterance_id=utterance_id,
            )
            for r in matched_rules
        ],
        utterance_id=utterance_id,
        reason=top["reason"],
        is_self_harm=bool(top.get("is_self_harm", False)),
    )
