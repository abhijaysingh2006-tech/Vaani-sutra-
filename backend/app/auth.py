import base64
import hashlib
import hmac
import json
import re
import time
from collections import defaultdict, deque
from typing import Optional

from fastapi import Cookie, HTTPException, Request, status

from app.config import get_settings

COOKIE_NAME = "vs_doctor_session"
_HPR_RE = re.compile(r"^[A-Za-z0-9\-/ ]{0,40}$")


def validate_hpr_id(hpr_id: Optional[str]) -> Optional[str]:
    if hpr_id is None:
        return None
    cleaned = hpr_id.strip()
    if not cleaned:
        return None
    if len(cleaned) > 40 or not _HPR_RE.match(cleaned):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="HPR ID must be at most 40 characters (letters, digits, '-', '/', spaces).",
        )
    return cleaned


def create_signed_cookie_value(
    doctor_name: Optional[str] = None,
    hpr_id: Optional[str] = None,
    role: str = "doctor",
    ttl_seconds: int = 86400,
) -> str:
    settings = get_settings()
    payload = {
        "role": role,
        "doctor_name": (doctor_name or "").strip(),
        "hpr_id": (hpr_id or "").strip(),
        "exp": int(time.time()) + ttl_seconds,
    }
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    b64 = base64.urlsafe_b64encode(raw).decode("ascii")
    sig = hmac.new(settings.cookie_secret.encode("utf-8"), b64.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{b64}.{sig}"


def parse_signed_cookie_value(token: Optional[str]) -> Optional[dict[str, str]]:
    if not token or "." not in token:
        return None
    settings = get_settings()
    try:
        b64, sig = token.split(".", 1)
        expected = hmac.new(settings.cookie_secret.encode("utf-8"), b64.encode("ascii"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, expected):
            return None
        raw = base64.urlsafe_b64decode(b64.encode("ascii"))
        payload = json.loads(raw.decode("utf-8"))
        if int(payload.get("exp", 0)) < int(time.time()):
            return None
        if payload.get("role") != "doctor":
            return None
        name = str(payload.get("doctor_name") or "").strip()
        hpr = str(payload.get("hpr_id") or "").strip()
        return {"role": "doctor", "doctor_name": name, "hpr_id": hpr}
    except Exception:
        return None


def verify_signed_cookie_value(token: Optional[str]) -> bool:
    return parse_signed_cookie_value(token) is not None


def require_doctor_claims(vs_doctor_session: Optional[str] = Cookie(default=None)) -> dict[str, str]:
    parsed = parse_signed_cookie_value(vs_doctor_session)
    if not parsed:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Doctor authentication required",
        )
    return parsed


def require_doctor_auth(vs_doctor_session: Optional[str] = Cookie(default=None)) -> str:
    parsed = require_doctor_claims(vs_doctor_session)
    return parsed["doctor_name"] or "Doctor"


class SlidingWindowRateLimiter:
    def __init__(self, max_requests: int = 40, window_seconds: int = 60) -> None:
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self._hits: dict[str, deque[float]] = defaultdict(deque)

    def check(self, request: Request, bucket: str) -> None:
        client_ip = request.client.host if request.client else "unknown"
        key = f"{bucket}:{client_ip}"
        now = time.monotonic()
        q = self._hits[key]
        while q and now - q[0] > self.window_seconds:
            q.popleft()
        if len(q) >= self.max_requests:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Rate limit exceeded. Please wait a moment.",
            )
        q.append(now)

    def reset(self) -> None:
        self._hits.clear()


class LoginRateLimiter:
    """Brute-force protection for /api/auth/login with injectable clock & reset()."""

    def __init__(self, max_failures: int = 5, window_seconds: int = 60) -> None:
        self.max_failures = max_failures
        self.window_seconds = window_seconds
        self._failures: dict[str, deque[float]] = defaultdict(deque)
        self._clock = time.monotonic

    def set_clock(self, clock_fn) -> None:
        self._clock = clock_fn

    def reset(self) -> None:
        self._failures.clear()
        self._clock = time.monotonic

    def _prune(self, client_ip: str, now: float) -> deque[float]:
        q = self._failures[client_ip]
        while q and now - q[0] >= self.window_seconds:
            q.popleft()
        return q

    def check_allowed(self, client_ip: str) -> None:
        now = self._clock()
        q = self._prune(client_ip, now)
        if len(q) >= self.max_failures:
            retry_after = max(1, int(self.window_seconds - (now - q[0]) + 0.999))
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=f"Too many failed login attempts. Try again in {retry_after} s.",
                headers={"Retry-After": str(retry_after)},
            )

    def record_failure(self, client_ip: str) -> None:
        now = self._clock()
        q = self._prune(client_ip, now)
        q.append(now)

    def record_success(self, client_ip: str) -> None:
        self._failures.pop(client_ip, None)


rate_limiter = SlidingWindowRateLimiter(max_requests=60, window_seconds=60)
login_rate_limiter = LoginRateLimiter(max_failures=5, window_seconds=60)
