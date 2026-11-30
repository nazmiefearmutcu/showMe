"""POST /api/voice/transcribe and GET /api/voice/status: honest states, no network.

The speech engine is replaced by a fake; no test loads a model or calls a cloud API.
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from showme.server import build_app
from showme.server_routes import voice


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    return TestClient(build_app(engine_root=None))


def _engine(monkeypatch, *, local: bool) -> None:
    monkeypatch.setattr(voice, "_module_available", lambda name: local and name == "whisper")


def _fake_transcribe(monkeypatch, result: dict, calls: list | None = None):
    async def fake(path, *, language=None, **_kwargs):
        if calls is not None:
            calls.append((path, language))
        return result

    monkeypatch.setattr(voice.transcription_service, "transcribe", fake)


def test_status_reports_missing_engine_with_reason(client, monkeypatch):
    _engine(monkeypatch, local=False)
    body = client.get("/api/voice/status").json()
    assert body["available"] is False
    assert body["engines"] == []
    assert "No local speech engine" in body["detail"]
    assert body["checked_at"]


def test_status_lists_installed_local_engine(client, monkeypatch):
    _engine(monkeypatch, local=True)
    body = client.get("/api/voice/status").json()
    assert body["available"] is True
    assert body["engines"] == ["openai-whisper"]


def test_unavailable_engine_returns_state_without_transcribing(client, monkeypatch, tmp_path):
    _engine(monkeypatch, local=False)
    calls: list = []
    _fake_transcribe(monkeypatch, {"text": "should not appear"}, calls)
    res = client.post(
        "/api/voice/transcribe", content=b"\x1a\x45\xdf\xa3", headers={"content-type": "audio/webm"}
    )
    assert res.status_code == 200
    body = res.json()
    assert body["state"] == "unavailable"
    assert body["text"] is None
    assert "No local speech engine" in body["error"]
    assert calls == []


def test_transcribes_clip_and_removes_the_temporary_file(client, monkeypatch):
    _engine(monkeypatch, local=True)
    calls: list = []
    _fake_transcribe(monkeypatch, {"text": "  buy two lots  ", "model": "whisper:base"}, calls)
    res = client.post(
        "/api/voice/transcribe?language=en-US",
        content=b"RIFFdata",
        headers={"content-type": "audio/webm;codecs=opus"},
    )
    body = res.json()
    assert body["state"] == "ok"
    assert body["text"] == "buy two lots"
    assert body["model"] == "whisper:base"
    assert len(calls) == 1
    path, language = calls[0]
    assert language == "en-US"
    assert str(path).endswith(".webm")
    assert not path.exists()


def test_silent_clip_is_no_speech_not_text(client, monkeypatch):
    _engine(monkeypatch, local=True)
    _fake_transcribe(monkeypatch, {"text": "   ", "model": "whisper:base"})
    body = client.post(
        "/api/voice/transcribe", content=b"x", headers={"content-type": "audio/wav"}
    ).json()
    assert body["state"] == "no_speech"
    assert body["text"] is None


def test_engine_error_becomes_error_state(client, monkeypatch):
    _engine(monkeypatch, local=True)
    _fake_transcribe(monkeypatch, {"error": "ffmpeg not found"})
    body = client.post(
        "/api/voice/transcribe", content=b"x", headers={"content-type": "audio/ogg"}
    ).json()
    assert body["state"] == "error"
    assert body["error"] == "ffmpeg not found"
    assert body["text"] is None


def test_engine_exception_becomes_error_state(client, monkeypatch):
    _engine(monkeypatch, local=True)

    async def boom(path, **_kwargs):
        raise RuntimeError("model load failed")

    monkeypatch.setattr(voice.transcription_service, "transcribe", boom)
    body = client.post(
        "/api/voice/transcribe", content=b"x", headers={"content-type": "audio/wav"}
    ).json()
    assert body["state"] == "error"
    assert "model load failed" in body["error"]


def test_rejects_unsupported_media_type(client, monkeypatch):
    _engine(monkeypatch, local=True)
    res = client.post("/api/voice/transcribe", content=b"x", headers={"content-type": "text/plain"})
    assert res.status_code == 415


def test_rejects_empty_clip(client, monkeypatch):
    _engine(monkeypatch, local=True)
    res = client.post("/api/voice/transcribe", content=b"", headers={"content-type": "audio/wav"})
    assert res.status_code == 422


def test_rejects_oversized_clip(client, monkeypatch):
    _engine(monkeypatch, local=True)
    big = b"0" * (voice.MAX_AUDIO_BYTES + 1)
    res = client.post("/api/voice/transcribe", content=big, headers={"content-type": "audio/wav"})
    assert res.status_code == 413


def test_rejects_malformed_language_tag(client, monkeypatch):
    _engine(monkeypatch, local=True)
    res = client.post(
        "/api/voice/transcribe?language=../../etc",
        content=b"x",
        headers={"content-type": "audio/wav"},
    )
    assert res.status_code == 422


def test_openai_tier_discloses_that_the_clip_leaves_the_machine(monkeypatch):
    from showme.server_routes import voice

    monkeypatch.setattr(voice, "_module_available", lambda name: False)
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    status = voice.engine_status()
    assert status["available"] is True
    assert status["engines"] == ["openai-whisper-api"]
    assert "sends the recorded clip to OpenAI" in status["detail"]


def test_local_engine_status_has_no_cloud_disclosure(monkeypatch):
    from showme.server_routes import voice

    monkeypatch.setattr(voice, "_module_available", lambda name: name == "whisper")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    status = voice.engine_status()
    assert status["engines"] == ["openai-whisper"]
    assert "OpenAI" not in status["detail"]
