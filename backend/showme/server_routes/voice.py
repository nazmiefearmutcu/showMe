"""Gained-microphone transcription: GET /api/voice/status and POST /api/voice/transcribe.

The browser speech recogniser opens the microphone itself, so it can never hear
the gained signal. When the user sets a microphone gain other than 1, the UI
records the gained stream and posts the clip here. The clip is transcribed by
the local Whisper tiers in ``showme.engine.services.transcription``.

Honesty: when no local speech engine is installed, ``state`` is ``unavailable``
and ``error`` names what is missing; no text is invented. A clip with no
recognised speech is ``no_speech`` with null text. The uploaded clip is written
under the app runtime folder for the duration of one call and then deleted.
"""

from __future__ import annotations

import importlib.util
import os
import re
import time
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException, Query, Request

from showme.app_paths import runtime_path
from showme.engine.services import transcription as transcription_service
from showme.whisper_analyzer import WHISPER_MODEL

from . import AppDeps

MAX_AUDIO_BYTES = 8 * 1024 * 1024
_LANG_RE = re.compile(r"^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$")
_EXTENSIONS: dict[str, str] = {
    "audio/webm": ".webm",
    "audio/ogg": ".ogg",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/mp4": ".m4a",
    "audio/mpeg": ".mp3",
}
# Local engines first. The OpenAI tier is listed last because it sends the
# clip to a cloud service; it counts only when the user has set OPENAI_API_KEY.
_LOCAL_ENGINES: tuple[tuple[str, str], ...] = (
    ("openai-whisper", "whisper"),
    ("faster-whisper", "faster_whisper"),
)


def _module_available(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


# The in-process Whisper tier runs on transformers, and needs the large-v3 weights in the
# Hugging Face hub cache. Both are checked on disk: no download happens here.
TRANSFORMERS_ENGINE = "transformers-whisper-large-v3"
_WHISPER_REPO_DIR = "models--openai--whisper-large-v3"
_WEIGHT_FILES = ("model.safetensors", "pytorch_model.bin")


def _hf_hub_root() -> Path:
    explicit = os.environ.get("HF_HUB_CACHE", "").strip()
    if explicit:
        return Path(explicit)
    home = os.environ.get("HF_HOME", "").strip()
    if home:
        return Path(home) / "hub"
    return Path.home() / ".cache" / "huggingface" / "hub"


def _whisper_weights_cached() -> bool:
    """True when a whisper-large-v3 snapshot with weights sits in the local hub cache."""
    snapshots = _hf_hub_root() / _WHISPER_REPO_DIR / "snapshots"
    try:
        for snap in snapshots.iterdir():
            if any((snap / name).is_file() for name in _WEIGHT_FILES):
                return True
    except OSError:
        return False
    return False


def _now_iso() -> str:
    return datetime.now(UTC).isoformat()


def engine_status() -> dict[str, Any]:
    """Which speech engines this install can use, with the reason when none can."""
    engines = [label for label, module in _LOCAL_ENGINES if _module_available(module)]
    transformers_ready = _module_available("transformers")
    weights_cached = _whisper_weights_cached()
    if transformers_ready and weights_cached:
        engines.append(TRANSFORMERS_ENGINE)
    if os.environ.get("OPENAI_API_KEY", "").strip():
        engines.append("openai-whisper-api")
    if engines:
        detail = "Transcription runs on " + ", ".join(engines) + "."
        if "openai-whisper-api" in engines:
            # Disclosed here so the panel can state where the clip goes.
            detail += " The OpenAI tier sends the recorded clip to OpenAI."
    else:
        # Names the model, the cache folder and the one-time command that fetches the
        # weights, so the panel states exactly what is missing and how to obtain it.
        missing: list[str] = []
        if not transformers_ready:
            missing.append("the transformers package is not installed")
        if not weights_cached:
            missing.append(
                f"the {WHISPER_MODEL} weights are not in the Hugging Face cache "
                f"({_hf_hub_root() / _WHISPER_REPO_DIR})"
            )
        detail = (
            "No local speech engine is ready: " + "; ".join(missing) + ". "
            f"To fetch the weights once (about 3 GB), run: huggingface-cli download {WHISPER_MODEL}. "
            "Until then the browser recogniser reads the microphone directly."
        )
    return {
        "available": bool(engines),
        "engines": engines,
        "detail": detail,
        "checked_at": _now_iso(),
    }


def _normalise_result(result: dict[str, Any]) -> dict[str, Any]:
    if result.get("status") == "provider_unavailable" or (
        result.get("model") == "stub" and not result.get("text")
    ):
        return {
            "state": "unavailable",
            "text": None,
            "model": None,
            "error": str(result.get("error") or "no transcription backend is installed"),
            "as_of": _now_iso(),
        }
    if result.get("error"):
        return {
            "state": "error",
            "text": None,
            "model": result.get("model"),
            "error": str(result["error"]),
            "as_of": _now_iso(),
        }
    text = str(result.get("text") or "").strip()
    return {
        "state": "ok" if text else "no_speech",
        "text": text or None,
        "model": result.get("model"),
        "error": None,
        "as_of": _now_iso(),
    }


async def transcribe_clip(
    body: bytes, content_type: str, language: str | None, local_only: bool = False
) -> dict[str, Any]:
    """Transcribes one clip. ``local_only`` keeps the clip on this machine: the OpenAI tier is refused."""
    status = engine_status()
    local_ready = any(engine != "openai-whisper-api" for engine in status["engines"])
    if local_only and not local_ready:
        error = (
            "No local speech engine is ready. Wake listening never sends the microphone to a "
            "cloud service. " + status["detail"]
        )
    elif not status["available"]:
        error = status["detail"]
    else:
        error = None
    if error is not None:
        return {
            "state": "unavailable",
            "text": None,
            "model": None,
            "error": error,
            "as_of": _now_iso(),
        }
    folder = runtime_path("voice/.placeholder").parent
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{uuid.uuid4().hex}{_EXTENSIONS[content_type]}"
    path.write_bytes(body)
    started = time.perf_counter()
    try:
        result = await transcription_service.transcribe(
            path, language=language, allow_cloud=not local_only
        )
    except Exception as exc:  # noqa: BLE001 - the engine error becomes a state
        result = {"error": str(exc) or type(exc).__name__}
    finally:
        path.unlink(missing_ok=True)
    elapsed_ms = round((time.perf_counter() - started) * 1000)
    normalised = _normalise_result(result)
    # Measured per call, so the cost of local transcription is recorded, not guessed.
    normalised["elapsed_ms"] = elapsed_ms
    normalised["clip_bytes"] = len(body)
    return normalised


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    @router.get("/api/voice/status")
    async def get_voice_status() -> dict[str, Any]:
        return engine_status()

    @router.post("/api/voice/transcribe")
    async def post_voice_transcribe(
        request: Request,
        language: str | None = Query(default=None, max_length=16),
        local_only: bool = Query(default=False),
    ) -> dict[str, Any]:
        content_type = (request.headers.get("content-type") or "").split(";")[0].strip().lower()
        if content_type not in _EXTENSIONS:
            raise HTTPException(status_code=415, detail="unsupported audio type")
        declared = request.headers.get("content-length")
        if declared and declared.isdigit() and int(declared) > MAX_AUDIO_BYTES:
            raise HTTPException(status_code=413, detail="audio clip is too large")
        if language and not _LANG_RE.match(language):
            raise HTTPException(status_code=422, detail="language must be a BCP 47 tag")
        body = await request.body()
        if not body:
            raise HTTPException(status_code=422, detail="audio clip is empty")
        if len(body) > MAX_AUDIO_BYTES:
            raise HTTPException(status_code=413, detail="audio clip is too large")
        return await transcribe_clip(body, content_type, language, local_only=local_only)

    app.include_router(router)
