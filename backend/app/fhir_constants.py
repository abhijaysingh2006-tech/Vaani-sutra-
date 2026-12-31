"""Centralized FHIR R4 and ABDM / NRCeS reference URIs.

Verified URIs come from the NRCeS FHIR IG for ABDM (6.5.0, package ndhm.in)
and HL7 Terminology (THO). Unverified URIs are read from environment settings
with documented placeholder defaults.
"""

from app.config import get_settings

# Verified clinical terminology & identifier systems
ICD11_MMS_SYSTEM = "http://id.who.int/icd/release/11/mms"
SNOMED_SCT_SYSTEM = "http://snomed.info/sct"
SNOMED_CLINICAL_CONSULTATION_REPORT_CODE = "371530004"
SNOMED_CLINICAL_CONSULTATION_REPORT_DISPLAY = "Clinical consultation report"
LOINC_SYSTEM = "http://loinc.org"
UCUM_SYSTEM = "http://unitsofmeasure.org"

# Verified NRCeS ABDM IG (v6.5.0, ndhm.in) base & profiles
NRCES_BASE = "https://nrces.in/ndhm/fhir/r4"
NRCES_PROFILE_PATIENT = f"{NRCES_BASE}/StructureDefinition/Patient"
NRCES_PROFILE_PRACTITIONER = f"{NRCES_BASE}/StructureDefinition/Practitioner"
NRCES_PROFILE_ORGANIZATION = f"{NRCES_BASE}/StructureDefinition/Organization"
NRCES_PROFILE_CONDITION = f"{NRCES_BASE}/StructureDefinition/Condition"
NRCES_PROFILE_OBSERVATION_VITAL_SIGNS = f"{NRCES_BASE}/StructureDefinition/ObservationVitalSigns"
NRCES_PROFILE_OP_CONSULT_RECORD = f"{NRCES_BASE}/StructureDefinition/OPConsultRecord"
NRCES_PROFILE_DOCUMENT_BUNDLE = f"{NRCES_BASE}/StructureDefinition/DocumentBundle"

# Verified ABHA & HPR identifier systems
ABHA_IDENTIFIER_SYSTEM = "https://healthid.ndhm.gov.in"
ABHA_IDENTIFIER_TYPE_SYSTEM = f"{NRCES_BASE}/CodeSystem/ndhm-identifier-type-code"
ABHA_IDENTIFIER_TYPE_CODE = "ABHA"

HPR_IDENTIFIER_SYSTEM = "https://doctor.ndhm.gov.in"
HPR_IDENTIFIER_TYPE_SYSTEM = "http://terminology.hl7.org/CodeSystem/v2-0203"
HPR_IDENTIFIER_TYPE_CODE = "MD"

# Condition & Observation category systems
CONDITION_CLINICAL_STATUS_SYSTEM = "http://terminology.hl7.org/CodeSystem/condition-clinical"
CONDITION_VERIFICATION_STATUS_SYSTEM = "http://terminology.hl7.org/CodeSystem/condition-ver-status"
CONDITION_CATEGORY_SYSTEM = "http://terminology.hl7.org/CodeSystem/condition-category"
OBSERVATION_CATEGORY_SYSTEM = "http://terminology.hl7.org/CodeSystem/observation-category"

CONDITION_VERIFICATION = "provisional"


def get_namaste_codesystem_uri() -> str:
    """Return configured NAMASTE CodeSystem URI (unverified placeholder default)."""
    return get_settings().namaste_codesystem_uri
