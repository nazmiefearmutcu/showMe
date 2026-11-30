"""Measured clip timing and the configurable fallback Whisper model. No engine runs; the engine is faked."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from showme.engine.services import transcription
from showme.server import build_app
from showme.server_routes import voice


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.setattr(voice, "_module_available", lambda name: name == "whisper")
    return TestClient(build_app(engine_root=None))


def _fake(monkeypatch, result: dict, delay_s: float = 0.0):
    import time

    async def fake(path, *, language=None, **_kwargs):
        if delay_s:
            time.sleep(delay_s)
        return result

    monkeypatch.setattr(voice.transcription_service, "transcribe", fake)


def test_clip_response_reports_measured_elapsed_time_and_size(client, monkeypatch):
    _fake(monkeypatch, {"text": "buy two lots", "model": "whisper:base"}, delay_s=0.05)
    res = client.post("/api/voice/transcribe", content=b"RIFFdata", headers={"content-type": "audio/wav"})
    body = res.json()
    assert body["state"] == "ok"
    assert isinstance(body["elapsed_ms"], int)
    assert body["elapsed_ms"] >= 40
    assert body["clip_bytes"] == len(b"RIFFdata")


def test_timing_is_present_on_error_states_too(client, monkeypatch):
    _fake(monkeypatch, {"error": "ffmpeg not found"})
    body = client.post("/api/voice/transcribe", content=b"x", headers={"content-type": "audio/wav"}).json()
    assert body["state"] == "error"
    assert isinstance(body["elapsed_ms"], int)


def test_fallback_model_defaults_to_base(monkeypatch):
    monkeypatch.delenv(transcription.FALLBACK_MODEL_ENV, raising=False)
    assert transcription.fallback_model_name() == "base"


def test_fallback_model_follows_the_environment(monkeypatch):
    monkeypatch.setenv(transcription.FALLBACK_MODEL_ENV, " small ")
    assert transcription.fallback_model_name() == "small"


def test_blank_fallback_model_falls_back_to_base(monkeypatch):
    monkeypatch.setenv(transcription.FALLBACK_MODEL_ENV, "   ")
    assert transcription.fallback_model_name() == "base"


def test_transcribe_resolves_the_configured_fallback_model(monkeypatch, tmp_path):
    import asyncio

    monkeypatch.setenv(transcription.FALLBACK_MODEL_ENV, "small")
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_WHISPER_SINGLETON", "0")
    audio = tmp_path / "clip.wav"
    audio.write_bytes(b"RIFFfake-audio-for-cache-key")
    seen: list[str] = []

    class FakeWhisper:
        @staticmethod
        def load_model(name: str):
            seen.append(name)

            class Model:
                def transcribe(self, path, language=None):
                    return {"text": "hello", "language": "en", "segments": []}

            return Model()

    import sys
    import types

    fake_module = types.ModuleType("whisper")
    fake_module.load_model = FakeWhisper.load_model  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "whisper", fake_module)
    monkeypatch.setattr(transcription, "_resolve_contained_audio_path", lambda p: audio)
    monkeypatch.setattr(transcription, "_cache_dir", lambda: tmp_path / "cache")
    result = asyncio.run(transcription.transcribe(audio, use_singleton=False))
    assert seen == ["small"]
    assert result["model"] == "whisper:small"
