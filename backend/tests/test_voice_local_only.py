"""Wake listening keeps the microphone on this machine: the OpenAI tier is refused when
``local_only`` is requested, and the voice route has its own body cap.

Every engine is a fake; no test loads a model, touches the network or calls a cloud API."""

from __future__ import annotations

import asyncio
import sys
import threading
import types

import pytest
from fastapi.testclient import TestClient
from showme.app_paths import runtime_path
from showme.engine.services import transcription
from showme.server import build_app
from showme.server_routes import voice
from showme.whisper_analyzer import WhisperAnalyzer


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    return TestClient(build_app(engine_root=None))


def _local_engine(monkeypatch) -> None:
    monkeypatch.setattr(voice, "_module_available", lambda name: name == "whisper")


def _cloud_only(monkeypatch) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-not-real")
    monkeypatch.setattr(voice, "_module_available", lambda name: False)


def _record_transcribe(monkeypatch, result: dict) -> list[dict]:
    calls: list[dict] = []

    async def fake(path, *, language=None, **kwargs):
        calls.append({"language": language, **kwargs})
        return result

    monkeypatch.setattr(voice.transcription_service, "transcribe", fake)
    return calls


def test_local_only_request_refuses_the_cloud_tier(client, monkeypatch):
    _local_engine(monkeypatch)
    calls = _record_transcribe(monkeypatch, {"text": "buy two lots", "model": "whisper:base"})
    res = client.post(
        "/api/voice/transcribe?local_only=1",
        content=b"RIFFdata",
        headers={"content-type": "audio/wav"},
    )
    assert res.status_code == 200
    assert calls[0]["allow_cloud"] is False
    assert res.json()["state"] == "ok"


def test_default_request_keeps_the_disclosed_cloud_tier(client, monkeypatch):
    _local_engine(monkeypatch)
    calls = _record_transcribe(monkeypatch, {"text": "hello", "model": "whisper:base"})
    res = client.post(
        "/api/voice/transcribe", content=b"RIFFdata", headers={"content-type": "audio/wav"}
    )
    assert res.status_code == 200
    assert calls[0]["allow_cloud"] is True


def test_local_only_with_only_the_cloud_engine_is_unavailable_and_sends_nothing(
    client, monkeypatch
):
    _cloud_only(monkeypatch)
    calls = _record_transcribe(monkeypatch, {"text": "should not be sent"})
    res = client.post(
        "/api/voice/transcribe?local_only=1",
        content=b"RIFFdata",
        headers={"content-type": "audio/wav"},
    )
    body = res.json()
    assert body["state"] == "unavailable"
    assert body["text"] is None
    assert "never sends the microphone to a cloud service" in body["error"]
    assert calls == []


def test_chunked_upload_is_refused_by_the_app_guard(client, monkeypatch):
    # The app refuses chunked bodies (no Content-Length) before the route runs, so the
    # size cap cannot be bypassed by streaming.
    _local_engine(monkeypatch)
    calls = _record_transcribe(monkeypatch, {"text": "x"})
    res = client.post(
        "/api/voice/transcribe",
        content=iter([b"RIFF", b"data"]),
        headers={"content-type": "audio/wav"},
    )
    assert res.status_code == 411
    assert calls == []


def test_a_long_dictation_clip_is_not_cut_off_by_the_generic_256_kb_body_cap(client, monkeypatch):
    # A 10-second 16 kHz mono WAV is about 320 KB, above the generic 256 KB limit that
    # applies to every other POST. The voice route must accept it up to its own cap.
    _local_engine(monkeypatch)
    calls = _record_transcribe(monkeypatch, {"text": "a long note", "model": "whisper:base"})
    clip = b"0" * (320 * 1024)
    res = client.post("/api/voice/transcribe", content=clip, headers={"content-type": "audio/wav"})
    assert res.status_code == 200
    assert res.json()["text"] == "a long note"
    assert calls and calls[0]["allow_cloud"] is True


def test_a_clip_over_the_voice_cap_is_refused(client, monkeypatch):
    _local_engine(monkeypatch)
    calls = _record_transcribe(monkeypatch, {"text": "x"})
    clip = b"0" * (voice.MAX_AUDIO_BYTES + 1)
    res = client.post("/api/voice/transcribe", content=clip, headers={"content-type": "audio/wav"})
    assert res.status_code == 413
    assert calls == []


def _fake_openai(monkeypatch, calls: list) -> None:
    class AsyncOpenAI:
        def __init__(self, *args, **kwargs):
            pass

        class audio:  # noqa: N801 - mirrors the SDK attribute path
            class transcriptions:
                @staticmethod
                async def create(**kwargs):
                    calls.append(kwargs)
                    return types.SimpleNamespace(text="from the cloud")

    module = types.ModuleType("openai")
    module.AsyncOpenAI = AsyncOpenAI
    monkeypatch.setitem(sys.modules, "openai", module)


def _no_local_tiers(monkeypatch) -> None:
    monkeypatch.setitem(sys.modules, "whisper", None)
    monkeypatch.setitem(sys.modules, "faster_whisper", None)
    monkeypatch.setattr(WhisperAnalyzer, "instance", classmethod(lambda cls: None))


def _clip(name: str):
    path = runtime_path("voice/.placeholder").parent / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"RIFF0000WAVEfmt ")
    return path


def test_transcription_without_cloud_never_calls_the_openai_tier(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-not-real")
    _no_local_tiers(monkeypatch)
    calls: list = []
    _fake_openai(monkeypatch, calls)
    path = _clip("local-only.wav")
    result = asyncio.run(transcription.transcribe(path, use_singleton=True, allow_cloud=False))
    assert calls == []
    assert result["text"] == ""
    assert result["status"] == "provider_unavailable"
    assert "cloud tier is not used" in result["error"]
    assert voice._normalise_result(result)["state"] == "unavailable"


def test_transcription_with_cloud_allowed_still_uses_the_openai_tier(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-not-real")
    _no_local_tiers(monkeypatch)
    calls: list = []
    _fake_openai(monkeypatch, calls)
    path = _clip("cloud-allowed.wav")
    result = asyncio.run(transcription.transcribe(path, use_singleton=True))
    assert len(calls) == 1
    assert result["model"] == "openai:whisper-1"


def test_singleton_is_built_off_the_event_loop_thread(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    seen: list[bool] = []

    def instance(cls):
        seen.append(threading.current_thread() is not threading.main_thread())
        return None

    monkeypatch.setattr(WhisperAnalyzer, "instance", classmethod(instance))
    monkeypatch.setitem(sys.modules, "whisper", None)
    monkeypatch.setitem(sys.modules, "faster_whisper", None)
    path = _clip("off-loop.wav")
    asyncio.run(transcription.transcribe(path, use_singleton=True))
    assert seen == [True]
