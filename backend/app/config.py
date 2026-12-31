import logging
import os
from functools import lru_cache
from pathlib import Path
from dotenv import load_dotenv

# Load .env from project root or backend directory
_ROOT_ENV = Path(__file__).resolve().parents[2] / ".env"
_LOCAL_ENV = Path(__file__).resolve().parents[1] / ".env"
if _ROOT_ENV.exists():
    load_dotenv(_ROOT_ENV)
elif _LOCAL_ENV.exists():
    load_dotenv(_LOCAL_ENV)

logger = logging.getLogger("vaani_sutra")


class Settings:
    def __init__(self) -> None:
        self.gemini_api_key: str = os.getenv("GEMINI_API_KEY", "").strip()
        self.gemini_model: str = os.getenv("GEMINI_MODEL", "gemini-2.5-flash").strip() or "gemini-2.5-flash"
        self.sarvam_api_key: str = os.getenv("SARVAM_API_KEY", "").strip()
        self.supabase_url: str = os.getenv("SUPABASE_URL", "").strip()
        self.supabase_publishable_key: str = os.getenv("SUPABASE_PUBLISHABLE_KEY", "").strip()
        self.supabase_secret_key: str = os.getenv("SUPABASE_SECRET_KEY", "").strip()
        self.fhir_base_URL_raw: str = os.getenv("FHIR_BASE_URL", "https://hapi.fhir.org/baseR4").strip()
        self.fhir_base_url: str = self.fhir_base_URL_raw or "https://hapi.fhir.org/baseR4"

        raw_code = os.getenv("DOCTOR_ACCESS_CODE", "").strip()
        if not raw_code:
            self.doctor_access_code = "demo1234"
            self.doctor_access_code_is_default = True
        else:
            self.doctor_access_code = raw_code
            self.doctor_access_code_is_default = False

        cors_raw = os.getenv("CORS_ORIGINS", "http://localhost:5173").strip()
        self.cors_origins: list[str] = [o.strip() for o in cors_raw.split(",") if o.strip()] or ["http://localhost:5173"]

        try:
            self.retention_hours: int = max(1, int(os.getenv("RETENTION_HOURS", "24").strip() or "24"))
        except ValueError:
            self.retention_hours = 24

        self.demo_mode: bool = os.getenv("DEMO_MODE", "false").strip().lower() in ("1", "true", "yes")
        allow_raw = os.getenv("ALLOW_SAMPLE_DATA", "").strip()
        if allow_raw:
            self.allow_sample_data: bool = allow_raw.lower() in ("1", "true", "yes")
        else:
            enable_raw = os.getenv("ENABLE_SAMPLE_DATA", "").strip()
            if enable_raw:
                logger.warning(
                    "ENABLE_SAMPLE_DATA is deprecated; use ALLOW_SAMPLE_DATA instead."
                )
            self.allow_sample_data = (
                enable_raw.lower() in ("1", "true", "yes") if enable_raw else self.demo_mode
            )
        self.enable_sample_data: bool = self.allow_sample_data
        self.require_signer_name: bool = (
            os.getenv("REQUIRE_SIGNER_NAME", "false").strip().lower() in ("1", "true", "yes")
        )
        trusted_raw = os.getenv("FHIR_TRUSTED_HOSTS", "").strip()
        self.fhir_trusted_hosts: list[str] = [
            h.strip().lower() for h in trusted_raw.split(",") if h.strip()
        ]
        self.namaste_codesystem_uri: str = (
            os.getenv("NAMASTE_CODESYSTEM_URI", "https://ayush.gov.in/fhir/CodeSystem/namaste").strip()
            or "https://ayush.gov.in/fhir/CodeSystem/namaste"
        )
        self.facility_name: str = (
            os.getenv("FACILITY_NAME", "Vaani Sutra OPD Clinic").strip() or "Vaani Sutra OPD Clinic"
        )
        try:
            self.token_pause_max_sec: int = max(5, int(os.getenv("TOKEN_PAUSE_MAX_SEC", "30").strip() or "30"))
        except ValueError:
            self.token_pause_max_sec = 30
        self.ayush_codebook_path: str = os.getenv(
            "AYUSH_CODEBOOK_PATH",
            str(Path(__file__).resolve().parent / "data" / "ayush_dual_codes.json"),
        ).strip()
        try:
            self.sse_heartbeat_sec: float = max(0.05, float(os.getenv("SSE_HEARTBEAT_SEC", "15").strip() or "15"))
        except ValueError:
            self.sse_heartbeat_sec = 15.0
        try:
            self.doctor_idle_lock_minutes: int = max(1, int(os.getenv("DOCTOR_IDLE_LOCK_MINUTES", "10").strip() or "10"))
        except ValueError:
            self.doctor_idle_lock_minutes = 10
        self.cookie_secret: str = os.getenv("COOKIE_SECRET", "") or f"vs-secret-{self.doctor_access_code}-local"
        self.sqlite_path: str = os.getenv(
            "SQLITE_DB_PATH",
            str(Path(__file__).resolve().parents[1] / "sessions.db"),
        )

    @property
    def use_supabase(self) -> bool:
        return bool(self.supabase_url and self.supabase_secret_key)

    @property
    def is_public_fhir(self) -> bool:
        return not self.is_trusted_fhir_host

    @property
    def is_trusted_fhir_host(self) -> bool:
        from urllib.parse import urlparse

        host = (urlparse(self.fhir_base_url).hostname or "").lower()
        if not host or host == "hapi.fhir.org" or host.endswith(".hapi.fhir.org"):
            return False
        return host in self.fhir_trusted_hosts


@lru_cache
def get_settings() -> Settings:
    return Settings()
