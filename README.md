# Vaani Sutra — Patient Case-Taking Software (Ministry of Ayush)

Voice-first multilingual patient intake kiosk (`/`) paired with a clinical triage and review workstation (`/doctor`), supporting **Allopathy** (SOCRATES), **Ayurveda** (Dashavidha Pariksha + Agni/Kostha/Nidra/Ahara), and **Integrated** clinical modes across 6 Indian languages (`English`, `हिन्दी`, `ಕನ್ನಡ`, `தமிழ்`, `తెలుగు`, `मराठी`).

---

## Core Clinical & Privacy Rules

- **Non-diagnostic AI:** The assistant only asks structured intake questions and summarizes patient responses. It never diagnoses, names causes, advises on medication, or assigns NAMASTE / ICD-11 codes. Clinical codes are doctor-selected only.
- **Server-side red-flag detection:** Deterministic rule-based red-flag checks run on every turn across all 6 languages and on OPD vital signs (`RF_VITAL_HYPOXIA`, `RF_VITAL_HIGH_FEVER`, adult-only `RF_VITAL_HYPERTENSIVE_CRISIS` & `RF_VITAL_TACHYCARDIA`), pushing alerts to `/doctor` immediately. Self-harm statements show Tele-MANAS (`14416`).
- **Doctor-in-the-loop verification:** All AI summaries and OCR extractions remain drafts until a doctor acknowledges any red flags, verifies/rejects OCR items, and clicks **Approve & Sign**.
- **Privacy & DPDP compliance:** No PHI in logs, URLs, or browser storage; client-side state, audio, and WebGL resources are wiped after confirmed submission, on "Start over", on `pagehide`, or after 90 seconds of inactivity.

---

## Key Capabilities

### Patient Kiosk (`/`)
- **Full-bleed `100dvh` zero-scroll UI** with landscape split (`>= 5:4`) and stacked mobile layouts, plus `visualViewport` compact mode for on-screen keyboards.
- **3D Virtual Human Avatar (`<AIFaceAvatar />`):** Vanilla Three.js GLB renderer (`frontend/public/avatars/assistant.glb`) with real-time audio-driven lip-sync (`lipSyncController.ts`), natural arm/hand/posture gestures (`gestureController.ts`), and automatic fallback to poster stills (`frontend/public/avatars/posters/<state>.webp`).
- **Low-latency Indic voice & noisy-room mic:** Server-pinned Sarvam TTS caching + client prefetch (`ttsPrefetch.ts`) with Web Speech fallback. Voice input starts only on explicit tap, stops on one-tap stop, after 1.5 s of silence, or at 30 s max, and never auto-reopens after TTS.
- **Network drop recovery & idempotency:** Client-generated `client_request_id` UUIDs on chat turns, OCR uploads, and final submit allow safe manual **Retry** without duplicate LLM/OCR calls.
- **Queue Token Handoff Card:** Shown only after server-confirmed submit, displaying the `P-XXXX` token, neutral doctor-preference notice, zero PHI, and a countdown pause toggle capped at `TOKEN_PAUSE_MAX_SEC` (30 s).

### Doctor Workstation (`/doctor`)
- **Doctor identity & auth:** Sign in with `DOCTOR_ACCESS_CODE` plus optional `doctor_name` and optional `hpr_id` (signed cookie, `hmac.compare_digest`, 5-attempt/60s IP rate limit, configurable idle lock via `DOCTOR_IDLE_LOCK_MINUTES`, optional `REQUIRE_SIGNER_NAME`).
- **Real-time queue:** SSE stream (`/api/sessions/stream`) with JSON heartbeats (`SSE_HEARTBEAT_SEC`) and automatic fallback to 3-second polling.
- **Ayush dual coding (NAMASTE · ICD-11 TM2):** Curated codebook built from an official NAMASTE export via `scripts/build_ayush_codebook.py`, diacritic-folding search (`GET /api/ayush-codes`), doctor-only combobox selection (up to 10 codes), locked and hashed at sign time.
- **OPD vitals & lab trends:** Compact BP/SpO2/Pulse/Temp (°C/°F toggle) strip with deterministic vital red flags and adult-only threshold gating; `computeLabTrends` for verified multi-date numeric lab findings.
- **Clinical safety & concurrency:** Server-enforced sign gate (`409 sign_blocked`), optimistic concurrency (`version`) with serialized per-session mutations, 3-way conflict resolution, IME protection, inline `401` re-login, utterance provenance popovers, and server-sorted OCR timeline (`parse_ocr_date`).
- **FHIR R4 & ABDM export:** Deterministic `transaction` Bundle (`PUT` with UUIDv5 IDs) plus optional ABDM `document` Bundle download (`DocumentBundle` + `OPConsultRecord`), with `ABHA` identifier gated to `FHIR_TRUSTED_HOSTS`.

---

## Quick Start

1. Copy `.env.example` to `.env` and configure `GEMINI_API_KEY` (or `DEMO_MODE=true`):
   ```bash
   cp .env.example .env
   ```
   *(If `DOCTOR_ACCESS_CODE` is unset, local dev defaults to `demo1234` with a startup warning.)*

2. Optional: place an official NAMASTE CSV/XLSX export in `backend/app/data/source/` and build the curated codebook:
   ```bash
   python scripts/build_ayush_codebook.py
   ```

3. Start the FastAPI backend:
   ```bash
   cd backend
   pip install -r requirements.txt
   uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
   ```

4. Start the React + Vite frontend:
   ```bash
   cd frontend
   npm install
   npm run dev -- --host 127.0.0.1 --port 5173
   ```

---

## Standards and Limitations

- **ABDM / NRCeS FHIR IG (v6.5.0, `ndhm.in`):**
  - **Claimed `meta.profile`s:** `Patient`, `Practitioner`, `Organization`, `Condition`, `ObservationVitalSigns` (LOINC + UCUM vitals), `OPConsultRecord` (`Composition` first in Bundle with SNOMED `371530004`), and `DocumentBundle` (optional download).
  - **Omitted profiles:** Narrative `Observation`s (SOCRATES, Ayurveda cues, OCR text), `MedicationStatement`, and `AllergyIntolerance` omit `meta.profile` because AI does not infer SNOMED/LOINC drug or allergy codes.
  - **Not claimed:** Vaani Sutra is not registered as an ABDM HIP/HIU and does not integrate with the ABDM Gateway or Consent Manager; ABHA addresses and HPR IDs are self-declared/recorded and **not verified against ABDM**.
- **Ayush NAMASTE & WHO ICD-11 TM2:**
  - NAMASTE-to-TM2 coverage is partial in the official release; `tm2_code` is optional per entry.
  - ICD-11 TM2 titles are used verbatim under **WHO ICD-11 CC BY-ND 3.0 IGO** attribution.
  - `NAMASTE_CODESYSTEM_URI` (default `https://ayush.gov.in/fhir/CodeSystem/namaste`) is an **unverified** placeholder configurable via `.env`.
- **Vital signs & public FHIR sandbox:**
  - Vital red-flag and amber warning thresholds are named constants awaiting clinician review; BP and pulse thresholds are adult-only (`>= 18`).
  - Public `hapi.fhir.org` is for synthetic demo data only; `ABHA` identifiers are automatically omitted for public or unlisted FHIR hosts (`FHIR_TRUSTED_HOSTS`).
- **SQLite WAL & DPDP retention:**
  - SQLite WAL mode requires a local filesystem (not a network share) and creates `-wal`/`-shm` side files.
  - Retention wipes run with `PRAGMA foreign_keys=ON`, `PRAGMA secure_delete=ON`, request-ledger purge (15-minute TTL), and `PRAGMA wal_checkpoint(TRUNCATE)` so deleted PHI does not linger in WAL or free pages.
- **Voice & OCR:**
  - Browser `SpeechRecognition` / `speechSynthesis` support for Indic locales varies by OS/browser; chips, keyboard, and optional `SARVAM_API_KEY` provide fallbacks. OCR image upload accepts JPEG/PNG/WEBP drafts requiring doctor verification.

---

## Demo Preflight Checklist

- [ ] Official NAMASTE export placed in `backend/app/data/source/` and `python scripts/build_ayush_codebook.py` run (verify via `GET /api/ayush-codes/status`).
- [ ] `ALLOW_SAMPLE_DATA=true` in `.env` (deprecated alias `ENABLE_SAMPLE_DATA` is still read with a warning).
- [ ] `REQUIRE_SIGNER_NAME=true` in `.env` so the signed banner displays the clinician's name.
- [ ] `FHIR_BASE_URL` and `FHIR_TRUSTED_HOSTS` configured as intended.
- [ ] Sample patients loaded via **Load Sample Patient** on `/doctor`.

---

## Verification & Tests

```bash
cd backend && python -m pytest -v
cd frontend && npm run build && node scripts/test-doctor.mjs && node scripts/test-gestures.mjs && node scripts/test-lipsync.mjs
```
