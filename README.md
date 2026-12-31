# Vaani Sutra — Patient Case-Taking Software (Ministry of Ayush)

Voice-first multilingual patient intake kiosk (`/`) paired with a clinical triage and review workstation (`/doctor`), supporting **Allopathy** (SOCRATES), **Ayurveda** (Dashavidha Pariksha + Agni/Kostha/Nidra/Ahara), and **Integrated** clinical modes across 6 Indian languages (`English`, `हिन्दी`, `ಕನ್ನಡ`, `தமிழ்`, `తెలుగు`, `मराठी`).

---

## Core Clinical & Privacy Rules

- **Non-diagnostic AI:** The assistant only asks structured intake questions and summarizes patient responses. It never diagnoses, names causes, or advises on medication.
- **Server-side red-flag detection:** Deterministic rule-based red-flag checks run on every turn across all 6 languages (e.g., chest pain with breathlessness/sweating, stroke signs, heavy bleeding, airway swelling, self-harm with Tele-MANAS `14416` support) and push alerts to `/doctor` immediately.
- **Doctor-in-the-loop verification:** All AI summaries and OCR extractions remain drafts until a doctor acknowledges any red flags, verifies/rejects OCR items, and clicks **Approve & Sign**.
- **Privacy & DPDP compliance:** No PHI in logs, URLs, or browser storage; client-side state, audio, and WebGL resources are wiped after submission, on "Start over", on `pagehide`, or after 90 seconds of inactivity.

---

## Key Capabilities

### Patient Kiosk (`/`)
- **Full-bleed `100dvh` zero-scroll UI** with landscape split (`>= 5:4`) and stacked mobile layouts, plus `visualViewport` compact mode for on-screen keyboards.
- **3D Virtual Human Avatar (`<AIFaceAvatar />`):** Vanilla Three.js GLB renderer (`frontend/public/avatars/assistant.glb`) with real-time audio-driven lip-sync (`lipSyncController.ts`), natural arm/hand/posture gestures (`gestureController.ts`), and automatic fallback to poster stills (`frontend/public/avatars/posters/<state>.webp`).
- **Low-latency Indic voice:** Server-pinned Sarvam TTS caching + client prefetch (`ttsPrefetch.ts`) with Web Speech API (`SpeechRecognition` / `speechSynthesis`) and localized quick-reply chip/keyboard fallbacks.
- **Structured intake flow:**
  1. Language selection + DPDP consent (`1a` / `1b`)
  2. Deterministic Age/Gender & Doctor Preference intake (`demographics`, `doctor_preference`) with multilingual voice parsing
  3. Clinical interview (`CHIEF_COMPLAINT` → `CLINICAL_PROBING` → `HISTORY_ALLERGIES` → `READY_FOR_SUMMARY`), including `<InteractiveBodyMap />` for `socrates.site` and a patient confirmation + 1-turn correction card
  4. Optional prescription/lab photo upload with client-side resize/EXIF strip and server OCR extraction
  5. 5-second countdown & full client wipe

### Doctor Workstation (`/doctor`)
- **Cookie-authenticated triage workstation:** Sign in with doctor name + `DOCTOR_ACCESS_CODE` (constant-time `hmac.compare_digest`, 5-attempt/60s IP rate limit, configurable idle lock via `DOCTOR_IDLE_LOCK_MINUTES`).
- **Real-time queue:** SSE stream (`/api/sessions/stream`) with JSON heartbeats and automatic fallback to 3-second polling; unacknowledged red flags pin to the top with `RED FLAG` badges and wait timers.
- **Clinical safety & concurrency:**
  - Server-enforced sign gate (`409 sign_blocked`) until all red flags are acknowledged and all OCR items are verified/rejected.
  - Optimistic concurrency (`version`) with serialized per-session mutations, 3-way per-field conflict resolution, dirty-field tracking, `beforeunload` / switch-patient guards, IME composition protection, and inline `401` re-login.
  - Utterance provenance popovers (`[u_XX]` exact quotes, language, timestamp), "Ask During Consult" unresolved checklist, and server-sorted OCR timeline (`parse_ocr_date` with `Date unknown` grouping).
- **FHIR R4 export:** Deterministic `transaction` Bundle (`PUT` with UUIDv5 IDs) containing verified/edited OCR items only, downloadable as JSON or pushed to `FHIR_BASE_URL`.

---

## Quick Start

1. Copy `.env.example` to `.env` and configure at least `GEMINI_API_KEY` (or `DEMO_MODE=true` for offline scripted mode):
   ```bash
   cp .env.example .env
   ```
   *(If `DOCTOR_ACCESS_CODE` is unset, local dev defaults to `demo1234` with a startup warning.)*

2. Start the FastAPI backend:
   ```bash
   cd backend
   pip install -r requirements.txt
   uvicorn app.main:app --reload --host 127.0.0.1 --port 8000
   ```

3. Start the React + Vite frontend:
   ```bash
   cd frontend
   npm install
   npm run dev -- --host 127.0.0.1 --port 5173
   ```

### Environment Variables (`.env.example`)
| Variable | Purpose | Default / Notes |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | Google Gemini API key for interview & OCR | Required unless `DEMO_MODE=true` |
| `GEMINI_MODEL` | Override default Gemini model | Optional |
| `SARVAM_API_KEY` | Optional Sarvam AI TTS/STT for Indic voices | Falls back to Web Speech API |
| `DOCTOR_ACCESS_CODE` | Passphrase for `/doctor` sign-in | Defaults to `demo1234` in dev |
| `DOCTOR_IDLE_LOCK_MINUTES` | Minutes of inactivity before `/doctor` locks | `10` |
| `ENABLE_SAMPLE_DATA` | Enables **Load Sample Patient** on `/doctor` | `true` (or `DEMO_MODE` if unset) |
| `DEMO_MODE` | Run offline with scripted clinical & OCR responses | `false` |
| `FHIR_BASE_URL` | Target FHIR R4 server | `https://hapi.fhir.org/baseR4` |
| `RETENTION_HOURS` | Server-side SQLite session retention window | `24` |
| `VITE_BRAND_NAME` | Brand name in kiosk & doctor top bar | `Vaani Sutra` |
| `VITE_ENABLE_DEBUG` | Enables `?demo=1` and `?debug=1` kiosk controls | `true` in dev; omit/`false` in prod |

---

## 5-Line Demo Script

1. Open `http://localhost:5173/doctor`, sign in with your doctor name and `DOCTOR_ACCESS_CODE`, and click **Load Sample Patient** (when `ENABLE_SAMPLE_DATA=true`) to populate Hindi (red flag), English, and Kannada (with prescription OCR) cases.
2. Open `http://localhost:5173/` (or `/?demo=1&mode=Integrated`), choose **हिन्दी**, accept the DPDP consent, complete the quick age/gender & doctor-preference prompts, and speak or type `"मुझे सीने में दर्द और पसीना आ रहा है"`.
3. Observe the kiosk avatar enter the calm **alert** state (amber halo) while `/doctor` pins the new **RED FLAG** session to the top of the queue via SSE.
4. On `/doctor`, click **Acknowledge Alert**, review/edit any draft fields, verify or reject low-confidence OCR items, and click **Approve & Sign**.
5. Click **Export FHIR R4**, confirm the public HAPI sandbox notice if applicable, and inspect or download the generated FHIR R4 `transaction` Bundle.

---

## Verification & Tests

Run backend tests:
```bash
cd backend
python -m pytest -v
```

Run frontend unit tests and production build:
```bash
cd frontend
node scripts/test-doctor.mjs
node scripts/test-gestures.mjs
node scripts/test-lipsync.mjs
npm run build
```

---

## 3D Avatar Asset

- The kiosk loads `frontend/public/avatars/assistant.glb` (e.g. Rocketbox `Bip01` or compatible rigged bust with jaw/mouth/eyelid/arm/hand bones).
- If the GLB fails to load or WebGL is unavailable, `<AIFaceAvatar />` automatically falls back to state poster stills in `frontend/public/avatars/posters/<state>.webp` (`idle`, `listening`, `thinking`, `speaking`, `alert`).

---

## Known Limitations

- **Web Speech API varies by browser:** `SpeechRecognition` and `speechSynthesis` voice quality/support for Indic locales (`hi-IN`, `kn-IN`, `ta-IN`, `te-IN`, `mr-IN`) depends on the host browser/OS; quick-reply chips, keyboard input, and optional `SARVAM_API_KEY` provide full fallbacks.
- **Browser `speechSynthesis` lip-sync:** Browser TTS audio cannot be routed through `AudioContext`, so jaw/lip motion uses `onboundary` events plus a smoothed cadence when Sarvam TTS is not active.
- **Handwriting OCR requires doctor verification:** Prescription and lab extraction is a draft only; low-confidence items (`< 0.80`) are flagged and all OCR items must be verified or rejected before signing.
- **HAPI FHIR (`hapi.fhir.org`) is demo-only:** Public sandbox servers are unauthenticated, shared, and subject to rate limits/timeouts; use only non-PHI demo data unless `FHIR_BASE_URL` points to a private institutional FHIR R4 server.
