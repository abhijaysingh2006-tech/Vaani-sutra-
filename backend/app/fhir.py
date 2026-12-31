import uuid
from typing import Any

import httpx

from app.config import get_settings
from app.schemas import SessionOut

PATIENT_AGE_EXTENSION_URL = "https://vaani-sutra.example.org/fhir/StructureDefinition/patient-age"
DOCTOR_PREF_EXTENSION_URL = "https://vaani-sutra.example.org/fhir/StructureDefinition/doctor-preference"

_AGE_RANGE_BOUNDS: dict[str, tuple[int | None, int | None]] = {
    "<18": (None, 17),
    "18-30": (18, 30),
    "31-45": (31, 45),
    "46-60": (46, 60),
    "61+": (61, None),
}


def _fhir_gender(patient_gender: str | None) -> str:
    if patient_gender in ("female", "male", "other"):
        return patient_gender
    return "unknown"


def _age_quantity(val: int) -> dict[str, Any]:
    return {
        "value": val,
        "unit": "years",
        "system": "http://unitsofmeasure.org",
        "code": "a",
    }


def _build_age_extension(patient_age: str | None) -> dict[str, Any] | None:
    if not patient_age:
        return None
    trimmed = patient_age.strip()
    if trimmed in _AGE_RANGE_BOUNDS:
        low, high = _AGE_RANGE_BOUNDS[trimmed]
        rng: dict[str, Any] = {}
        if low is not None:
            rng["low"] = _age_quantity(low)
        if high is not None:
            rng["high"] = _age_quantity(high)
        return {"url": PATIENT_AGE_EXTENSION_URL, "valueRange": rng}
    if trimmed.isdigit():
        return {"url": PATIENT_AGE_EXTENSION_URL, "valueAge": _age_quantity(int(trimmed))}
    return None


def _det_id(session_id: str, role_key: str) -> str:
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"vaani-sutra:{session_id}:{role_key}"))


def build_fhir_bundle(session: SessionOut) -> tuple[dict[str, Any], dict[str, int]]:
    """
    Build a FHIR R4 transaction Bundle with deterministic UUIDv5 IDs and PUT requests.
    Uses CodeableConcept.text only; never invents SNOMED, LOINC, NAMASTE, or ICD-11 codes.
    Only includes OCR items with review_status in ('verified', 'edited').
    Omits 'NONE_REPORTED' from allergies and current_medications.
    Returns (bundle, ocr_items_excluded).
    """
    patient_id = _det_id(session.id, "patient")
    encounter_id = _det_id(session.id, "encounter")
    patient_uuid = f"urn:uuid:{patient_id}"
    encounter_uuid = f"urn:uuid:{encounter_id}"
    entries: list[dict[str, Any]] = []
    excluded_counts = {"pending": 0, "rejected": 0}

    # 1. Patient (pseudonymous)
    patient_resource: dict[str, Any] = {
        "resourceType": "Patient",
        "id": patient_id,
        "identifier": [
            {
                "system": "urn:vaani-sutra:kiosk-token",
                "value": session.token,
            }
        ],
        "active": True,
        "gender": _fhir_gender(session.patient_gender),
    }
    age_ext = _build_age_extension(session.patient_age)
    if age_ext is not None:
        patient_resource["extension"] = [age_ext]

    entries.append(
        {
            "fullUrl": patient_uuid,
            "resource": patient_resource,
            "request": {"method": "PUT", "url": f"Patient/{patient_id}"},
        }
    )

    # 2. Encounter
    encounter_resource: dict[str, Any] = {
        "resourceType": "Encounter",
        "id": encounter_id,
        "status": "finished",
        "class": {"code": "AMB", "display": "ambulatory"},
        "subject": {"reference": patient_uuid},
        "period": {"start": session.created_at, "end": session.approved_at or session.updated_at},
    }
    if session.doctor_preference in ("female", "male", "any"):
        encounter_resource["extension"] = [
            {
                "url": DOCTOR_PREF_EXTENSION_URL,
                "valueCode": session.doctor_preference,
            }
        ]
    entries.append(
        {
            "fullUrl": encounter_uuid,
            "resource": encounter_resource,
            "request": {"method": "PUT", "url": f"Encounter/{encounter_id}"},
        }
    )

    # 3. Condition (unconfirmed)
    chief = session.summary_json.chief_complaint.strip() or "Patient reported intake concern"
    cond_id = _det_id(session.id, "condition:chief")
    entries.append(
        {
            "fullUrl": f"urn:uuid:{cond_id}",
            "resource": {
                "resourceType": "Condition",
                "id": cond_id,
                "clinicalStatus": {"text": "active"},
                "verificationStatus": {"text": "unconfirmed"},
                "code": {"text": chief},
                "subject": {"reference": patient_uuid},
                "encounter": {"reference": encounter_uuid},
            },
            "request": {"method": "PUT", "url": f"Condition/{cond_id}"},
        }
    )

    # 4. Observations (SOCRATES, Ayurveda cues, verified/edited OCR key findings)
    def add_observation(label: str, value: str, effective_dt: str | None = None, role_suffix: str = "") -> None:
        if not value or not value.strip():
            return
        obs_id = _det_id(session.id, f"obs:{label}:{role_suffix}")
        res: dict[str, Any] = {
            "resourceType": "Observation",
            "id": obs_id,
            "status": "preliminary",
            "code": {"text": label},
            "valueString": value.strip(),
            "subject": {"reference": patient_uuid},
            "encounter": {"reference": encounter_uuid},
        }
        if effective_dt:
            res["effectiveDateTime"] = effective_dt
        entries.append(
            {
                "fullUrl": f"urn:uuid:{obs_id}",
                "resource": res,
                "request": {"method": "PUT", "url": f"Observation/{obs_id}"},
            }
        )

    soc = session.summary_json.socrates
    for key, val in [
        ("Symptom site", soc.site),
        ("Symptom onset", soc.onset),
        ("Symptom character", soc.character),
        ("Symptom radiation", soc.radiation),
        ("Associated symptoms", soc.associated),
        ("Symptom timing", soc.timing),
        ("Modifying factors", soc.factors),
        ("Symptom severity", soc.severity),
    ]:
        add_observation(key, val)

    ayu = session.summary_json.ayurveda
    for key, val in [
        ("Ayurveda Prakriti cues (unconfirmed)", ayu.prakriti_cues),
        ("Ayurveda Agni", ayu.agni),
        ("Ayurveda Kostha", ayu.kostha),
        ("Ayurveda Nidra", ayu.nidra),
        ("Ayurveda Ahara", ayu.ahara),
        ("Ayurveda Satva", ayu.satva),
        ("Ayurveda Vikriti notes", ayu.vikriti_notes),
    ]:
        add_observation(key, val)

    for k, v in ayu.other_pariksha_cues.model_dump().items():
        if v:
            add_observation(f"Ayurveda {k.replace('_', ' ')}", v)

    for doc in session.ocr_json.documents:
        for kf in doc.key_findings:
            if kf.review_status == "pending":
                excluded_counts["pending"] += 1
                continue
            if kf.review_status == "rejected":
                excluded_counts["rejected"] += 1
                continue
            if kf.name:
                val_str = " ".join(p for p in [kf.value, kf.unit, f"({kf.flag})" if kf.flag else ""] if p)
                eff_dt = kf.collected_at if (not kf.date_unknown and kf.collected_at) else None
                add_observation(
                    f"Lab finding: {kf.name}",
                    val_str or "Recorded",
                    effective_dt=eff_dt,
                    role_suffix=kf.item_id or "",
                )

    # 5. MedicationStatement (omit NONE_REPORTED; OCR meds only if verified or edited)
    meds_seen: set[str] = set()
    for med in session.summary_json.current_medications:
        m = med.strip()
        if (
            m
            and m.upper() != "NONE_REPORTED"
            and m.lower() not in ("none", "none currently", "none reported")
            and m not in meds_seen
        ):
            meds_seen.add(m)
            med_id = _det_id(session.id, f"med:self:{m}")
            entries.append(
                {
                    "fullUrl": f"urn:uuid:{med_id}",
                    "resource": {
                        "resourceType": "MedicationStatement",
                        "id": med_id,
                        "status": "unknown",
                        "medicationCodeableConcept": {"text": m},
                        "subject": {"reference": patient_uuid},
                        "context": {"reference": encounter_uuid},
                    },
                    "request": {"method": "PUT", "url": f"MedicationStatement/{med_id}"},
                }
            )

    for doc in session.ocr_json.documents:
        for med in doc.medications:
            if med.review_status == "pending":
                excluded_counts["pending"] += 1
                continue
            if med.review_status == "rejected":
                excluded_counts["rejected"] += 1
                continue
            label = " ".join(p for p in [med.name, med.dosage, med.frequency_expanded or med.frequency] if p)
            if label and label not in meds_seen:
                meds_seen.add(label)
                med_id = _det_id(session.id, f"med:ocr:{med.item_id or label}")
                res: dict[str, Any] = {
                    "resourceType": "MedicationStatement",
                    "id": med_id,
                    "status": med.med_status or "unknown",
                    "medicationCodeableConcept": {"text": label},
                    "subject": {"reference": patient_uuid},
                    "context": {"reference": encounter_uuid},
                }
                if not med.date_unknown and med.collected_at:
                    res["effectiveDateTime"] = med.collected_at
                entries.append(
                    {
                        "fullUrl": f"urn:uuid:{med_id}",
                        "resource": res,
                        "request": {"method": "PUT", "url": f"MedicationStatement/{med_id}"},
                    }
                )

    # 6. AllergyIntolerance (omit NONE_REPORTED)
    for allergy in session.summary_json.allergies:
        a = allergy.strip()
        if (
            a
            and a.upper() != "NONE_REPORTED"
            and not any(neg in a.lower() for neg in ("none", "no known", "no allerg"))
        ):
            alg_id = _det_id(session.id, f"allergy:{a}")
            entries.append(
                {
                    "fullUrl": f"urn:uuid:{alg_id}",
                    "resource": {
                        "resourceType": "AllergyIntolerance",
                        "id": alg_id,
                        "verificationStatus": {"text": "unconfirmed"},
                        "code": {"text": a},
                        "patient": {"reference": patient_uuid},
                    },
                    "request": {"method": "PUT", "url": f"AllergyIntolerance/{alg_id}"},
                }
            )

    bundle = {
        "resourceType": "Bundle",
        "type": "transaction",
        "entry": entries,
    }
    return bundle, excluded_counts


async def export_fhir_bundle(bundle: dict[str, Any], ocr_items_excluded: dict[str, int]) -> dict[str, Any]:
    """Validate (if supported) and POST transaction Bundle to FHIR_BASE_URL."""
    settings = get_settings()
    base = settings.fhir_base_url.rstrip("/")

    if settings.demo_mode:
        return {
            "ok": True,
            "bundle_id": f"demo-bundle-{uuid.uuid4().hex[:8]}",
            "validated": True,
            "validation_issues": [],
            "ocr_items_excluded": ocr_items_excluded,
            "bundle": bundle,
            "server_response": {"resourceType": "Bundle", "type": "transaction-response", "id": "demo"},
        }

    validation_issues: list[Any] = []
    validated = False
    headers = {"Content-Type": "application/fhir+json", "Accept": "application/fhir+json"}

    async with httpx.AsyncClient(timeout=15.0) as client:
        # Optional $validate
        try:
            val_resp = await client.post(f"{base}/Bundle/$validate", json=bundle, headers=headers)
            if val_resp.status_code in (200, 201):
                validated = True
                val_data = val_resp.json()
                if val_data.get("resourceType") == "OperationOutcome":
                    validation_issues = val_data.get("issue", [])
        except Exception:
            pass

        # POST transaction bundle
        try:
            post_resp = await client.post(base, json=bundle, headers=headers)
        except Exception as exc:
            return {
                "ok": False,
                "status_code": 504,
                "error": f"Could not reach FHIR server: {type(exc).__name__}",
                "validated": validated,
                "validation_issues": validation_issues,
                "ocr_items_excluded": ocr_items_excluded,
                "bundle": bundle,
            }
        try:
            resp_json = post_resp.json()
        except Exception:
            resp_json = {"raw": post_resp.text[:500]}

        if post_resp.status_code >= 400:
            issues = resp_json.get("issue", []) if isinstance(resp_json, dict) else []
            return {
                "ok": False,
                "status_code": post_resp.status_code,
                "error": "FHIR server rejected transaction bundle",
                "operation_outcome": issues or resp_json,
                "validated": validated,
                "validation_issues": validation_issues,
                "ocr_items_excluded": ocr_items_excluded,
                "bundle": bundle,
            }

        bundle_id = resp_json.get("id") or f"tx-{uuid.uuid4().hex[:8]}"
        resource_locations = [
            e.get("response", {}).get("location")
            for e in (resp_json.get("entry") or [])
            if isinstance(e, dict) and e.get("response", {}).get("location")
        ]
        return {
            "ok": True,
            "bundle_id": bundle_id,
            "resource_locations": resource_locations,
            "validated": validated,
            "validation_issues": validation_issues,
            "ocr_items_excluded": ocr_items_excluded,
            "bundle": bundle,
            "server_response": resp_json,
        }
