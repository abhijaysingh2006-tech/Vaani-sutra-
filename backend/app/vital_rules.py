"""Deterministic OPD vital-sign validation and red-flag rules.

All thresholds are named constants flagged for clinician review.
BP and pulse red-flag thresholds are adult-only (age >= 18).
"""

from __future__ import annotations

from typing import Any, Optional

VITAL_RULE_VERSION = "1.0.0"

# Validation bounds
BP_SYSTOLIC_MIN = 50
BP_SYSTOLIC_MAX = 300
BP_DIASTOLIC_MIN = 20
BP_DIASTOLIC_MAX = 200
SPO2_MIN = 50
SPO2_MAX = 100
PULSE_MIN = 20
PULSE_MAX = 300
TEMP_C_MIN = 30.0
TEMP_C_MAX = 45.0

# Deterministic red-flag thresholds (clinician-reviewable)
SPO2_RED_FLAG_BELOW = 92
TEMP_C_RED_FLAG_AT_OR_ABOVE = 40.0
BP_SYS_RED_FLAG_AT_OR_ABOVE = 180
BP_DIA_RED_FLAG_AT_OR_ABOVE = 120
PULSE_RED_FLAG_AT_OR_ABOVE = 130

_ADULT_AGE_RANGES = {"18-30", "31-45", "46-60", "61+"}


def is_adult_age(patient_age: Optional[str]) -> bool:
    if not patient_age:
        return False
    val = patient_age.strip()
    if val in _ADULT_AGE_RANGES:
        return True
    if val.isdigit():
        return int(val) >= 18
    return False


def validate_vitals_dict(v: dict[str, Any]) -> list[tuple[str, str]]:
    """Return list of (field_name, error_message) for invalid vital values."""
    errors: list[tuple[str, str]] = []
    sys_val = v.get("bp_systolic")
    dia_val = v.get("bp_diastolic")
    spo2_val = v.get("spo2")
    pulse_val = v.get("pulse_bpm")
    temp_val = v.get("temp_c")

    if sys_val is not None and not (BP_SYSTOLIC_MIN <= sys_val <= BP_SYSTOLIC_MAX):
        errors.append(("bp_systolic", f"bp_systolic must be between {BP_SYSTOLIC_MIN} and {BP_SYSTOLIC_MAX}"))
    if dia_val is not None and not (BP_DIASTOLIC_MIN <= dia_val <= BP_DIASTOLIC_MAX):
        errors.append(("bp_diastolic", f"bp_diastolic must be between {BP_DIASTOLIC_MIN} and {BP_DIASTOLIC_MAX}"))
    if sys_val is not None and dia_val is not None and sys_val <= dia_val:
        errors.append(("bp_systolic", "bp_systolic must be greater than bp_diastolic"))
    if spo2_val is not None and not (SPO2_MIN <= spo2_val <= SPO2_MAX):
        errors.append(("spo2", f"spo2 must be between {SPO2_MIN} and {SPO2_MAX}"))
    if pulse_val is not None and not (PULSE_MIN <= pulse_val <= PULSE_MAX):
        errors.append(("pulse_bpm", f"pulse_bpm must be between {PULSE_MIN} and {PULSE_MAX}"))
    if temp_val is not None and not (TEMP_C_MIN <= temp_val <= TEMP_C_MAX):
        errors.append(("temp_c", f"temp_c must be between {TEMP_C_MIN} and {TEMP_C_MAX}"))
    return errors


def evaluate_vital_red_flags(
    vitals: Optional[dict[str, Any]],
    patient_age: Optional[str],
) -> tuple[list[dict[str, str]], bool]:
    """Evaluate vitals against deterministic red-flag rules.

    Returns (triggered_rules, adult_applied) where each triggered rule is
    {"rule_id": ..., "reason": ..., "rule_version": VITAL_RULE_VERSION}.
    """
    adult = is_adult_age(patient_age)
    if not vitals:
        return [], adult

    triggered: list[dict[str, str]] = []
    spo2 = vitals.get("spo2")
    temp_c = vitals.get("temp_c")
    sys_bp = vitals.get("bp_systolic")
    dia_bp = vitals.get("bp_diastolic")
    pulse = vitals.get("pulse_bpm")

    if spo2 is not None and spo2 < SPO2_RED_FLAG_BELOW:
        triggered.append({
            "rule_id": "RF_VITAL_HYPOXIA",
            "reason": f"Low oxygen saturation (SpO2 {spo2}% < {SPO2_RED_FLAG_BELOW}%)",
            "rule_version": VITAL_RULE_VERSION,
        })
    if temp_c is not None and temp_c >= TEMP_C_RED_FLAG_AT_OR_ABOVE:
        triggered.append({
            "rule_id": "RF_VITAL_HIGH_FEVER",
            "reason": f"High fever (Temp {temp_c:.1f}°C >= {TEMP_C_RED_FLAG_AT_OR_ABOVE:.1f}°C)",
            "rule_version": VITAL_RULE_VERSION,
        })
    if adult:
        if (sys_bp is not None and sys_bp >= BP_SYS_RED_FLAG_AT_OR_ABOVE) or (
            dia_bp is not None and dia_bp >= BP_DIA_RED_FLAG_AT_OR_ABOVE
        ):
            triggered.append({
                "rule_id": "RF_VITAL_HYPERTENSIVE_CRISIS",
                "reason": f"Hypertensive crisis (BP {sys_bp or '?'}/{dia_bp or '?'} mmHg)",
                "rule_version": VITAL_RULE_VERSION,
            })
        if pulse is not None and pulse >= PULSE_RED_FLAG_AT_OR_ABOVE:
            triggered.append({
                "rule_id": "RF_VITAL_TACHYCARDIA",
                "reason": f"Severe tachycardia (Pulse {pulse} bpm >= {PULSE_RED_FLAG_AT_OR_ABOVE})",
                "rule_version": VITAL_RULE_VERSION,
            })

    return triggered, adult
