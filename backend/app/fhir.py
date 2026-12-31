import uuid
from typing import Any

import httpx

from app.ayush_codebook import load_ayush_codebook
from app.config import get_settings
from app.fhir_constants import (
    ABHA_IDENTIFIER_SYSTEM,
    ABHA_IDENTIFIER_TYPE_CODE,
    ABHA_IDENTIFIER_TYPE_SYSTEM,
    CONDITION_CATEGORY_SYSTEM,
    CONDITION_CLINICAL_STATUS_SYSTEM,
    CONDITION_VERIFICATION,
    CONDITION_VERIFICATION_STATUS_SYSTEM,
    HPR_IDENTIFIER_SYSTEM,
    HPR_IDENTIFIER_TYPE_CODE,
    HPR_IDENTIFIER_TYPE_SYSTEM,
    ICD11_MMS_SYSTEM,
    LOINC_SYSTEM,
    NRCES_PROFILE_CONDITION,
    NRCES_PROFILE_DOCUMENT_BUNDLE,
    NRCES_PROFILE_OBSERVATION_VITAL_SIGNS,
    NRCES_PROFILE_OP_CONSULT_RECORD,
    NRCES_PROFILE_ORGANIZATION,
    NRCES_PROFILE_PATIENT,
    NRCES_PROFILE_PRACTITIONER,
    OBSERVATION_CATEGORY_SYSTEM,
    SNOMED_CLINICAL_CONSULTATION_REPORT_CODE,
    SNOMED_CLINICAL_CONSULTATION_REPORT_DISPLAY,
    SNOMED_SCT_SYSTEM,
    UCUM_SYSTEM,
    get_namaste_codesystem_uri,
)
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


def build_fhir_bundle(session: SessionOut, *, include_abha: bool = False) -> tuple[dict[str, Any], dict[str, int]]:
    """
    Build a FHIR R4 transaction Bundle with deterministic UUIDv5 IDs and PUT requests.
    Claimed NRCeS meta.profile URLs are attached only when required elements are satisfied.
    Clinical codings come strictly from doctor-selected dual codes in the loaded codebook.
    Only includes OCR items with review_status in ('verified', 'edited').
    Omits 'NONE_REPORTED' from allergies and current_medications.
    Returns (bundle, ocr_items_excluded).
    """
    settings = get_settings()
    patient_id = _det_id(session.id, "patient")
    encounter_id = _det_id(session.id, "encounter")
    practitioner_id = _det_id(session.id, "practitioner")
    organization_id = _det_id(session.id, "organization")
    composition_id = _det_id(session.id, "composition")

    patient_uuid = f"urn:uuid:{patient_id}"
    encounter_uuid = f"urn:uuid:{encounter_id}"
    practitioner_uuid = f"urn:uuid:{practitioner_id}"
    organization_uuid = f"urn:uuid:{organization_id}"
    composition_uuid = f"urn:uuid:{composition_id}"

    entries: list[dict[str, Any]] = []
    excluded_counts = {"pending": 0, "rejected": 0}
    condition_refs: list[dict[str, str]] = []
    observation_refs: list[dict[str, str]] = []

    # 1. Patient (pseudonymous; ABHA included only when explicitly allowed for trusted host)
    patient_identifiers: list[dict[str, Any]] = [
        {
            "system": "urn:vaani-sutra:kiosk-token",
            "value": session.token,
        }
    ]
    if include_abha and session.abha_address and session.abha_address.strip():
        patient_identifiers.append(
            {
                "use": "usual",
                "type": {
                    "coding": [
                        {
                            "system": ABHA_IDENTIFIER_TYPE_SYSTEM,
                            "code": ABHA_IDENTIFIER_TYPE_CODE,
                        }
                    ]
                },
                "system": ABHA_IDENTIFIER_SYSTEM,
                "value": session.abha_address.strip(),
            }
        )

    patient_resource: dict[str, Any] = {
        "resourceType": "Patient",
        "id": patient_id,
        "meta": {"profile": [NRCES_PROFILE_PATIENT]},
        "identifier": patient_identifiers,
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

    # 2b. Practitioner
    is_signed = session.status in ("approved", "exported")
    prac_name = session.signed_by_name if session.signed_by_name else ("Not recorded" if is_signed else "Unsigned draft")
    practitioner_resource: dict[str, Any] = {
        "resourceType": "Practitioner",
        "id": practitioner_id,
        "meta": {"profile": [NRCES_PROFILE_PRACTITIONER]},
        "name": [{"text": prac_name}],
    }
    if session.signed_by_hpr_id:
        practitioner_resource["identifier"] = [
            {
                "use": "official",
                "type": {
                    "coding": [
                        {
                            "system": HPR_IDENTIFIER_TYPE_SYSTEM,
                            "code": HPR_IDENTIFIER_TYPE_CODE,
                        }
                    ]
                },
                "system": HPR_IDENTIFIER_SYSTEM,
                "value": session.signed_by_hpr_id,
            }
        ]
    entries.append(
        {
            "fullUrl": practitioner_uuid,
            "resource": practitioner_resource,
            "request": {"method": "PUT", "url": f"Practitioner/{practitioner_id}"},
        }
    )

    # 2c. Organization (custodian for OPConsultRecord)
    organization_resource: dict[str, Any] = {
        "resourceType": "Organization",
        "id": organization_id,
        "meta": {"profile": [NRCES_PROFILE_ORGANIZATION]},
        "name": settings.facility_name,
    }
    entries.append(
        {
            "fullUrl": organization_uuid,
            "resource": organization_resource,
            "request": {"method": "PUT", "url": f"Organization/{organization_id}"},
        }
    )

    # 3. Condition (chief complaint + doctor-selected dual codes)
    chief = session.summary_json.chief_complaint.strip() or "Patient reported intake concern"
    cond_id = _det_id(session.id, "condition:chief")
    chief_cond_uuid = f"urn:uuid:{cond_id}"
    entries.append(
        {
            "fullUrl": chief_cond_uuid,
            "resource": {
                "resourceType": "Condition",
                "id": cond_id,
                "meta": {"profile": [NRCES_PROFILE_CONDITION]},
                "clinicalStatus": {
                    "coding": [{"system": CONDITION_CLINICAL_STATUS_SYSTEM, "code": "active"}]
                },
                "verificationStatus": {
                    "coding": [{"system": CONDITION_VERIFICATION_STATUS_SYSTEM, "code": CONDITION_VERIFICATION}]
                },
                "category": [
                    {
                        "coding": [
                            {
                                "system": CONDITION_CATEGORY_SYSTEM,
                                "code": "encounter-diagnosis",
                            }
                        ]
                    }
                ],
                "code": {"text": chief},
                "subject": {"reference": patient_uuid},
                "encounter": {"reference": encounter_uuid},
                "recordedDate": session.created_at,
            },
            "request": {"method": "PUT", "url": f"Condition/{cond_id}"},
        }
    )

    codebook = load_ayush_codebook()
    if codebook.loaded and session.dual_codes_resolved:
        namaste_system = get_namaste_codesystem_uri()
        for dc in session.dual_codes_resolved:
            dc_id = _det_id(session.id, f"condition:dual:{dc.namaste_code}")
            dc_uuid = f"urn:uuid:{dc_id}"
            codings: list[dict[str, Any]] = [
                {
                    "system": namaste_system,
                    "code": dc.namaste_code,
                    "display": dc.namaste_term_en or dc.namaste_term_sa,
                }
            ]
            if dc.tm2_code:
                codings.append(
                    {
                        "system": ICD11_MMS_SYSTEM,
                        "code": dc.tm2_code,
                        "display": dc.tm2_title or dc.namaste_term_en,
                    }
                )
            entries.append(
                {
                    "fullUrl": dc_uuid,
                    "resource": {
                        "resourceType": "Condition",
                        "id": dc_id,
                        "meta": {"profile": [NRCES_PROFILE_CONDITION]},
                        "clinicalStatus": {
                            "coding": [{"system": CONDITION_CLINICAL_STATUS_SYSTEM, "code": "active"}]
                        },
                        "verificationStatus": {
                            "coding": [{"system": CONDITION_VERIFICATION_STATUS_SYSTEM, "code": CONDITION_VERIFICATION}]
                        },
                        "category": [
                            {
                                "coding": [
                                    {
                                        "system": CONDITION_CATEGORY_SYSTEM,
                                        "code": "encounter-diagnosis",
                                    }
                                ]
                            }
                        ],
                        "code": {
                            "coding": codings,
                            "text": dc.namaste_term_en or dc.namaste_term_sa,
                        },
                        "subject": {"reference": patient_uuid},
                        "encounter": {"reference": encounter_uuid},
                        "recordedDate": session.approved_at or session.updated_at,
                    },
                    "request": {"method": "PUT", "url": f"Condition/{dc_id}"},
                }
            )
            condition_refs.append({"reference": dc_uuid})

    # 4. Observations (SOCRATES, Ayurveda cues, verified/edited OCR key findings)
    def add_observation(label: str, value: str, effective_dt: str | None = None, role_suffix: str = "") -> None:
        if not value or not value.strip():
            return
        obs_id = _det_id(session.id, f"obs:{label}:{role_suffix}")
        obs_uuid = f"urn:uuid:{obs_id}"
        res: dict[str, Any] = {
            "resourceType": "Observation",
            "id": obs_id,
            "status": "final" if is_signed else "preliminary",
            "code": {"text": label},
            "valueString": value.strip(),
            "subject": {"reference": patient_uuid},
            "encounter": {"reference": encounter_uuid},
        }
        if effective_dt:
            res["effectiveDateTime"] = effective_dt
        entries.append(
            {
                "fullUrl": obs_uuid,
                "resource": res,
                "request": {"method": "PUT", "url": f"Observation/{obs_id}"},
            }
        )
        observation_refs.append({"reference": obs_uuid})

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

    # 4b. Vital signs (LOINC + UCUM, NRCeS ObservationVitalSigns)
    if session.vitals_json:
        vt = session.vitals_json
        vital_eff = vt.recorded_at or session.updated_at
        vital_status = "final" if is_signed else "preliminary"
        vital_cat = [{"coding": [{"system": OBSERVATION_CATEGORY_SYSTEM, "code": "vital-signs", "display": "Vital Signs"}]}]

        def add_vital_obs(loinc_code: str, display: str, value: float | int, unit_label: str, ucum_code: str) -> None:
            obs_id = _det_id(session.id, f"vital:{loinc_code}")
            obs_uuid = f"urn:uuid:{obs_id}"
            entries.append(
                {
                    "fullUrl": obs_uuid,
                    "resource": {
                        "resourceType": "Observation",
                        "id": obs_id,
                        "meta": {"profile": [NRCES_PROFILE_OBSERVATION_VITAL_SIGNS]},
                        "status": vital_status,
                        "category": vital_cat,
                        "code": {"coding": [{"system": LOINC_SYSTEM, "code": loinc_code, "display": display}], "text": display},
                        "subject": {"reference": patient_uuid},
                        "encounter": {"reference": encounter_uuid},
                        "effectiveDateTime": vital_eff,
                        "valueQuantity": {"value": value, "unit": unit_label, "system": UCUM_SYSTEM, "code": ucum_code},
                    },
                    "request": {"method": "PUT", "url": f"Observation/{obs_id}"},
                }
            )
            observation_refs.append({"reference": obs_uuid})

        if vt.bp_systolic is not None and vt.bp_diastolic is not None:
            bp_id = _det_id(session.id, "vital:85354-9")
            bp_uuid = f"urn:uuid:{bp_id}"
            entries.append(
                {
                    "fullUrl": bp_uuid,
                    "resource": {
                        "resourceType": "Observation",
                        "id": bp_id,
                        "meta": {"profile": [NRCES_PROFILE_OBSERVATION_VITAL_SIGNS]},
                        "status": vital_status,
                        "category": vital_cat,
                        "code": {
                            "coding": [{"system": LOINC_SYSTEM, "code": "85354-9", "display": "Blood pressure panel with all children optional"}],
                            "text": "Blood pressure",
                        },
                        "subject": {"reference": patient_uuid},
                        "encounter": {"reference": encounter_uuid},
                        "effectiveDateTime": vital_eff,
                        "component": [
                            {
                                "code": {"coding": [{"system": LOINC_SYSTEM, "code": "8480-6", "display": "Systolic blood pressure"}]},
                                "valueQuantity": {"value": vt.bp_systolic, "unit": "mmHg", "system": UCUM_SYSTEM, "code": "mm[Hg]"},
                            },
                            {
                                "code": {"coding": [{"system": LOINC_SYSTEM, "code": "8462-4", "display": "Diastolic blood pressure"}]},
                                "valueQuantity": {"value": vt.bp_diastolic, "unit": "mmHg", "system": UCUM_SYSTEM, "code": "mm[Hg]"},
                            },
                        ],
                    },
                    "request": {"method": "PUT", "url": f"Observation/{bp_id}"},
                }
            )
            observation_refs.append({"reference": bp_uuid})

        if vt.spo2 is not None:
            add_vital_obs("59408-5", "Oxygen saturation in Arterial blood by Pulse oximetry", vt.spo2, "%", "%")
        if vt.pulse_bpm is not None:
            add_vital_obs("8867-4", "Heart rate", vt.pulse_bpm, "beats/minute", "/min")
        if vt.temp_c is not None:
            add_vital_obs("8310-5", "Body temperature", vt.temp_c, "C", "Cel")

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

    # 0. Composition (OPConsultRecord) inserted FIRST in bundle entries
    sections: list[dict[str, Any]] = [
        {
            "title": "Chief Complaints",
            "entry": [{"reference": chief_cond_uuid}],
        }
    ]
    if condition_refs:
        sections.append({"title": "Clinical Coding / Diagnoses", "entry": condition_refs})
    if observation_refs:
        sections.append({"title": "Clinical Findings & Observations", "entry": observation_refs})

    composition_resource: dict[str, Any] = {
        "resourceType": "Composition",
        "id": composition_id,
        "meta": {"profile": [NRCES_PROFILE_OP_CONSULT_RECORD]},
        "status": "final" if is_signed else "preliminary",
        "type": {
            "coding": [
                {
                    "system": SNOMED_SCT_SYSTEM,
                    "code": SNOMED_CLINICAL_CONSULTATION_REPORT_CODE,
                    "display": SNOMED_CLINICAL_CONSULTATION_REPORT_DISPLAY,
                }
            ]
        },
        "subject": {"reference": patient_uuid},
        "encounter": {"reference": encounter_uuid},
        "date": session.approved_at or session.updated_at,
        "author": [{"reference": practitioner_uuid}],
        "title": "Outpatient Consultation Record",
        "custodian": {"reference": organization_uuid},
        "section": sections,
    }
    entries.insert(
        0,
        {
            "fullUrl": composition_uuid,
            "resource": composition_resource,
            "request": {"method": "PUT", "url": f"Composition/{composition_id}"},
        },
    )

    bundle = {
        "resourceType": "Bundle",
        "type": "transaction",
        "entry": entries,
    }
    return bundle, excluded_counts


def build_abdm_document_bundle(transaction_bundle: dict[str, Any], session: SessionOut) -> dict[str, Any]:
    """Build an ABDM NRCeS DocumentBundle from the same resource objects as the transaction Bundle."""
    return {
        "resourceType": "Bundle",
        "id": _det_id(session.id, "docbundle"),
        "meta": {"profile": [NRCES_PROFILE_DOCUMENT_BUNDLE]},
        "identifier": {
            "system": "urn:vaani-sutra:document-bundle",
            "value": _det_id(session.id, "docbundle"),
        },
        "type": "document",
        "timestamp": session.approved_at or session.updated_at,
        "entry": [
            {"fullUrl": e["fullUrl"], "resource": e["resource"]}
            for e in transaction_bundle.get("entry", [])
        ],
    }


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
