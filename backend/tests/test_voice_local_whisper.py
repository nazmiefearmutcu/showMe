"""Local Whisper tier for gained-microphone dictation: WAV input without ffmpeg, and the
transformers engine detected from the Hugging Face cache. No model is loaded and no
network is used: the pipeline is a fake and the cache is a temporary folder."""

from __future__ import annotations

import asyncio
import struct
import wave
from pathlib import Path

import numpy as np
import pytest

from showme import whisper_analyzer as wa
from showme.server_routes import voice


def _write_wav(path: Path, samples: list[int], rate: int = 16000, channels: int = 1,
               width: int = 2) -> Path:
    with wave.open(str(path), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(width)
        w.setframerate(rate)
        if width == 2:
            payload = b"".join(struct.pack("<h", s) for s in samples)
        else:
            payload = bytes((s + 128) & 0xFF for s in samples)
        w.writeframes(payload)
    return path


def test_read_pcm_wav_returns_mono_float_samples_at_16k(tmp_path):
    path = _write_wav(tmp_path / "a.wav", [0, 16384, -16384, 32767])
    out = wa.read_pcm_wav(path)
    assert out["sampling_rate"] == 16000
    raw = out["raw"]
    assert raw.dtype == np.float32
    assert raw.shape == (4,)
    assert raw[1] == pytest.approx(0.5, abs=1e-4)
    assert raw[2] == pytest.approx(-0.5, abs=1e-4)


def test_read_pcm_wav_resamples_8k_to_16k(tmp_path):
    path = _write_wav(tmp_path / "b.wav", [0, 1000, 2000, 3000], rate=8000)
    out = wa.read_pcm_wav(path)
    assert out["raw"].shape == (8,)
    assert out["sampling_rate"] == 16000


def test_read_pcm_wav_averages_stereo_to_mono(tmp_path):
    path = _write_wav(tmp_path / "c.wav", [16384, 0, 16384, 0], channels=2)
    out = wa.read_pcm_wav(path)
    assert out["raw"].shape == (2,)
    assert out["raw"][0] == pytest.approx(0.25, abs=1e-4)


def test_read_pcm_wav_reads_8_bit_samples(tmp_path):
    path = _write_wav(tmp_path / "d.wav", [0, 64], width=1)
    out = wa.read_pcm_wav(path)
    assert out["raw"].shape == (2,)
    assert out["raw"][0] == pytest.approx(0.0, abs=1e-6)
    assert out["raw"][1] == pytest.approx(0.5, abs=1e-6)


def test_read_pcm_wav_rejects_float_wav_instead_of_guessing(tmp_path):
    # a float WAV (format tag 3) is not PCM: the wave module refuses it, so does the reader
    path = tmp_path / "float.wav"
    data = struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", 36 + 8, b"WAVE", b"fmt ", 16, 3, 1,
                       16000, 64000, 4, 32, b"data", 8) + struct.pack("<2f", 0.1, -0.1)
    path.write_bytes(data)
    with pytest.raises(wave.Error):
        wa.read_pcm_wav(path)


class _FakePipe:
    def __init__(self) -> None:
        self.calls: list[object] = []

    def __call__(self, audio, **kwargs):
        self.calls.append(audio)
        return {"text": " hello there ", "chunks": [{"text": " hello there ", "timestamp": (0.0, 1.0)}]}


def _analyzer_with_fake_pipe() -> tuple[wa.WhisperAnalyzer, _FakePipe]:
    analyzer = wa.WhisperAnalyzer.__new__(wa.WhisperAnalyzer)
    pipe = _FakePipe()
    analyzer._pipe = pipe
    import threading

    analyzer._infer_lock = threading.Lock()
    return analyzer, pipe


def test_wav_clip_reaches_the_pipeline_as_samples_not_a_path(tmp_path):
    analyzer, pipe = _analyzer_with_fake_pipe()
    path = _write_wav(tmp_path / "clip.wav", [0, 1000, -1000])
    out = analyzer._transcribe_sync(path, "en")
    assert out["text"].strip() == "hello there"
    assert len(pipe.calls) == 1
    audio = pipe.calls[0]
    assert isinstance(audio, dict)
    assert audio["sampling_rate"] == 16000
    assert isinstance(audio["raw"], np.ndarray)


def test_non_wav_path_is_still_passed_as_a_path(tmp_path):
    analyzer, pipe = _analyzer_with_fake_pipe()
    analyzer._transcribe_sync(str(tmp_path / "clip.webm"), None)
    assert pipe.calls == [str(tmp_path / "clip.webm")]


def test_transcribe_async_wrapper_uses_the_same_path(tmp_path):
    analyzer, pipe = _analyzer_with_fake_pipe()
    path = _write_wav(tmp_path / "clip.wav", [0, 0, 0, 0])
    out = asyncio.run(analyzer.transcribe(path))
    assert out["model"] == "whisper-large-v3"
    assert isinstance(pipe.calls[0], dict)


# ----------------------------------------------------------------- engine detection


def _snapshot(cache: Path, files: tuple[str, ...]) -> None:
    snap = cache / "models--openai--whisper-large-v3" / "snapshots" / "abc123"
    snap.mkdir(parents=True)
    for name in files:
        (snap / name).write_bytes(b"x")


def test_weights_cached_when_a_snapshot_has_safetensors(tmp_path, monkeypatch):
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
    _snapshot(tmp_path, ("model.safetensors",))
    assert voice._whisper_weights_cached() is True


def test_weights_missing_when_the_snapshot_has_no_weight_file(tmp_path, monkeypatch):
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
    _snapshot(tmp_path, ("config.json",))
    assert voice._whisper_weights_cached() is False


def test_weights_missing_when_the_cache_folder_does_not_exist(tmp_path, monkeypatch):
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path / "nowhere"))
    assert voice._whisper_weights_cached() is False


def test_hf_home_is_used_when_no_hub_cache_is_set(tmp_path, monkeypatch):
    monkeypatch.delenv("HF_HUB_CACHE", raising=False)
    monkeypatch.setenv("HF_HOME", str(tmp_path))
    assert voice._hf_hub_root() == tmp_path / "hub"


def test_status_lists_the_transformers_engine_when_weights_are_cached(tmp_path, monkeypatch):
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    _snapshot(tmp_path, ("model.safetensors",))
    monkeypatch.setattr(voice, "_module_available", lambda name: name == "transformers")
    status = voice.engine_status()
    assert status["available"] is True
    assert status["engines"] == [voice.TRANSFORMERS_ENGINE]
    assert "OpenAI" not in status["detail"]


def test_status_stays_unavailable_when_transformers_has_no_cached_weights(tmp_path, monkeypatch):
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.setattr(voice, "_module_available", lambda name: name == "transformers")
    status = voice.engine_status()
    assert status["available"] is False
    assert status["engines"] == []
    assert "No local speech engine" in status["detail"]
    assert "whisper-large-v3" in status["detail"]


def test_not_installed_status_names_the_model_the_cache_and_the_fetch_command(tmp_path, monkeypatch):
    # Honest not-installed state: the panel must name the model, where its weights go,
    # and the one-time command that fetches them. No download happens in the test.
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.setattr(voice, "_module_available", lambda name: name == "transformers")
    status = voice.engine_status()
    assert status["available"] is False
    assert "openai/whisper-large-v3" in status["detail"]
    assert "huggingface-cli download openai/whisper-large-v3" in status["detail"]
    assert str(tmp_path) in status["detail"]
    assert "transformers package is not installed" not in status["detail"]


def test_not_installed_status_says_transformers_is_missing_when_it_is(tmp_path, monkeypatch):
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.setattr(voice, "_module_available", lambda name: False)
    status = voice.engine_status()
    assert status["available"] is False
    assert "transformers package is not installed" in status["detail"]
    assert "openai/whisper-large-v3" in status["detail"]


def test_status_with_an_engine_does_not_show_the_fetch_instructions(tmp_path, monkeypatch):
    monkeypatch.setenv("HF_HUB_CACHE", str(tmp_path))
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    _snapshot(tmp_path, ("model.safetensors",))
    monkeypatch.setattr(voice, "_module_available", lambda name: name == "transformers")
    status = voice.engine_status()
    assert status["available"] is True
    assert "huggingface-cli" not in status["detail"]
