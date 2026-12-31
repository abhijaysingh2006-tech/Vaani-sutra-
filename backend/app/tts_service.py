import asyncio
import base64
import hashlib
import logging
import unicodedata
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, Optional

import httpx

from app.config import get_settings

logger = logging.getLogger("vaani_sutra")

ALLOWED_PROMPT_IDS: frozenset[str] = frozenset(
    {
        "consent",
        "demographics",
        "doctor_preference",
        "chief_complaint_open",
    }
)

SARVAM_LANG_MAP: dict[str, str] = {
    "en": "en-IN",
    "hi": "hi-IN",
    "kn": "kn-IN",
    "ta": "ta-IN",
    "te": "te-IN",
    "mr": "mr-IN",
}

DEFAULT_MODEL = "bulbul:v3"
DEFAULT_SPEAKER = "priya"
DEFAULT_PACE = 1.0
DEFAULT_CODEC = "mp3"
DEFAULT_SAMPLE_RATE = 16000


def normalize_tts_text(text: str) -> str:
    """NFC-normalize and collapse whitespace for stable cache keys."""
    return " ".join(unicodedata.normalize("NFC", text).split())


def sniff_audio_content_type(audio_bytes: bytes) -> str:
    """Detect actual audio container/codec from magic bytes; never trust requested codec."""
    if len(audio_bytes) >= 4 and audio_bytes[:4] == b"RIFF":
        return "audio/wav"
    if len(audio_bytes) >= 3 and audio_bytes[:3] == b"ID3":
        return "audio/mpeg"
    if len(audio_bytes) >= 2 and audio_bytes[0] == 0xFF and (audio_bytes[1] & 0xE0) == 0xE0:
        return "audio/mpeg"
    return "audio/wav"


@dataclass(frozen=True)
class TtsCacheKey:
    lang: str
    model: str
    speaker: str
    pace: float
    codec: str
    sample_rate: int
    text_sha256: str


@dataclass
class TtsCacheEntry:
    audio_bytes: bytes
    content_type: str


class TtsCacheService:
    """In-memory fixed-prompt TTS cache with pinned entries, LRU, and single-flight."""

    def __init__(self, lru_maxsize: int = 256) -> None:
        self.lru_maxsize = lru_maxsize
        self._lru: OrderedDict[TtsCacheKey, TtsCacheEntry] = OrderedDict()
        self._pinned: dict[TtsCacheKey, TtsCacheEntry] = {}
        self._inflight: dict[TtsCacheKey, asyncio.Future[Optional[TtsCacheEntry]]] = {}
        self.omit_codec_params: bool = False

    def make_key(
        self,
        lang: str,
        text: str,
        *,
        model: str = DEFAULT_MODEL,
        speaker: str = DEFAULT_SPEAKER,
        pace: float = DEFAULT_PACE,
        codec: str = DEFAULT_CODEC,
        sample_rate: int = DEFAULT_SAMPLE_RATE,
    ) -> TtsCacheKey:
        norm = normalize_tts_text(text)
        digest = hashlib.sha256(norm.encode("utf-8")).hexdigest()
        return TtsCacheKey(
            lang=lang,
            model=model,
            speaker=speaker,
            pace=pace,
            codec=codec,
            sample_rate=sample_rate,
            text_sha256=digest,
        )

    def get(self, key: TtsCacheKey) -> Optional[TtsCacheEntry]:
        if key in self._pinned:
            return self._pinned[key]
        entry = self._lru.get(key)
        if entry is not None:
            self._lru.move_to_end(key)
        return entry

    def put_lru(self, key: TtsCacheKey, entry: TtsCacheEntry) -> None:
        if key in self._pinned:
            return
        self._lru[key] = entry
        self._lru.move_to_end(key)
        while len(self._lru) > self.lru_maxsize:
            self._lru.popitem(last=False)

    def put_pinned(self, key: TtsCacheKey, entry: TtsCacheEntry) -> None:
        self._pinned[key] = entry
        self._lru.pop(key, None)

    def clear(self) -> None:
        self._lru.clear()
        self._pinned.clear()
        self._inflight.clear()
        self.omit_codec_params = False

    async def _fetch_sarvam(
        self,
        client: httpx.AsyncClient,
        text: str,
        lang: str,
        model: str = DEFAULT_MODEL,
        speaker: str = DEFAULT_SPEAKER,
        pace: float = DEFAULT_PACE,
        codec: str = DEFAULT_CODEC,
        sample_rate: int = DEFAULT_SAMPLE_RATE,
    ) -> Optional[TtsCacheEntry]:
        s = get_settings()
        if not s.sarvam_api_key:
            return None

        lang_code = SARVAM_LANG_MAP.get(lang, "en-IN")
        headers = {
            "api-subscription-key": s.sarvam_api_key,
            "Content-Type": "application/json",
        }
        base_payload: dict[str, Any] = {
            "inputs": [text[:500]],
            "target_language_code": lang_code,
            "speaker": speaker,
            "model": model,
        }

        if not self.omit_codec_params:
            payload = {
                **base_payload,
                "pace": pace,
                "output_audio_codec": codec,
                "speech_sample_rate": sample_rate,
            }
        else:
            payload = base_payload

        resp = await client.post(
            "https://api.sarvam.ai/text-to-speech",
            headers=headers,
            json=payload,
        )

        # If Sarvam rejects codec/sample-rate params with 400, retry once with defaults (wav) and remember
        if resp.status_code == 400 and not self.omit_codec_params:
            self.omit_codec_params = True
            resp = await client.post(
                "https://api.sarvam.ai/text-to-speech",
                headers=headers,
                json=base_payload,
            )

        if resp.status_code != 200:
            return None

        data = resp.json()
        audios = data.get("audios", [])
        if not audios:
            return None

        audio_bytes = base64.b64decode(audios[0])
        content_type = sniff_audio_content_type(audio_bytes)
        return TtsCacheEntry(audio_bytes=audio_bytes, content_type=content_type)

    async def synthesize(
        self,
        client: httpx.AsyncClient,
        text: str,
        lang: str,
        prompt_id: Optional[str] = None,
        *,
        pin: bool = False,
    ) -> tuple[Optional[TtsCacheEntry], str]:
        """
        Return (entry, cache_status) where cache_status is 'hit' or 'miss'.
        Only allowlisted prompt_ids are cached; uncached requests bypass cache.
        """
        is_cacheable = bool(prompt_id and prompt_id in ALLOWED_PROMPT_IDS)
        if not is_cacheable:
            try:
                entry = await self._fetch_sarvam(client, text, lang)
                return entry, "miss"
            except Exception:
                return None, "miss"

        key = self.make_key(lang, text)
        cached = self.get(key)
        if cached is not None:
            return cached, "hit"

        # Single-flight deduplication
        existing_fut = self._inflight.get(key)
        if existing_fut is not None:
            entry = await existing_fut
            return entry, "miss"

        loop = asyncio.get_running_loop()
        fut: asyncio.Future[Optional[TtsCacheEntry]] = loop.create_future()
        self._inflight[key] = fut
        try:
            entry = await self._fetch_sarvam(client, text, lang)
            if entry is not None:
                if pin:
                    self.put_pinned(key, entry)
                else:
                    self.put_lru(key, entry)
            if not fut.done():
                fut.set_result(entry)
            return entry, "miss"
        except Exception:
            if not fut.done():
                fut.set_result(None)
            return None, "miss"
        finally:
            self._inflight.pop(key, None)

    async def warm_prompts(
        self,
        client: httpx.AsyncClient,
        items: list[dict[str, str]],
    ) -> dict[str, int]:
        """Warm pinned cache with concurrency 2; ignore failures and skip existing keys."""
        sem = asyncio.Semaphore(2)
        warmed = 0
        skipped = 0

        async def _warm_one(item: dict[str, str]) -> None:
            nonlocal warmed, skipped
            pid = item.get("prompt_id", "")
            lang = item.get("lang", "en")
            text = str(item.get("text", "")).strip()
            if pid not in ALLOWED_PROMPT_IDS or not text:
                return
            key = self.make_key(lang, text)
            if self.get(key) is not None:
                skipped += 1
                return
            async with sem:
                if self.get(key) is not None:
                    skipped += 1
                    return
                entry, _ = await self.synthesize(client, text, lang, prompt_id=pid, pin=True)
                if entry is not None:
                    warmed += 1

        await asyncio.gather(*(_warm_one(it) for it in items), return_exceptions=True)
        return {"warmed": warmed, "skipped": skipped}


tts_cache = TtsCacheService()
