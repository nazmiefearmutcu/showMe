"""Sidecar process memory on /api/health: a real figure or an explicit reason, never a zero."""

from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.server_routes import health as health_mod

MIB = 1024 * 1024


def test_windows_value_is_reported_in_mb(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(health_mod, "_windows_working_set_bytes", lambda: 512 * MIB)
    out = health_mod.process_memory("win32")
    assert out == {"memory_mb": 512.0, "memory_kind": "working_set", "memory_reason": None}


def test_windows_failure_is_null_with_reason(monkeypatch: pytest.MonkeyPatch) -> None:
    def boom() -> int:
        raise OSError(5, "GetProcessMemoryInfo failed")

    monkeypatch.setattr(health_mod, "_windows_working_set_bytes", boom)
    out = health_mod.process_memory("win32")
    assert out["memory_mb"] is None
    assert out["memory_kind"] is None
    assert out["memory_reason"] == "unavailable: OSError"


def test_posix_value_reports_kind(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(health_mod, "_posix_memory_bytes", lambda: (3 * MIB + MIB // 2, "rss"))
    out = health_mod.process_memory("linux")
    assert out == {"memory_mb": 3.5, "memory_kind": "rss", "memory_reason": None}


def test_posix_failure_is_null_with_reason(monkeypatch: pytest.MonkeyPatch) -> None:
    def boom() -> tuple[int, str]:
        raise ImportError("resource")

    monkeypatch.setattr(health_mod, "_posix_memory_bytes", boom)
    out = health_mod.process_memory("linux")
    assert out["memory_mb"] is None
    assert out["memory_reason"] == "unavailable: ImportError"


def test_real_probe_never_returns_a_zero_placeholder() -> None:
    # Whatever this host supports, the answer is a positive figure or a reason.
    out = health_mod.process_memory()
    if out["memory_mb"] is None:
        assert out["memory_reason"]
    else:
        assert out["memory_mb"] > 0
        assert out["memory_kind"] in {"working_set", "rss", "peak_rss"}


class _Deps:
    boot_state: dict[str, object] = {}


def test_health_route_carries_memory_fields(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        health_mod,
        "process_memory",
        lambda: {"memory_mb": 99.9, "memory_kind": "rss", "memory_reason": None},
    )
    app = FastAPI()
    health_mod.register(app, _Deps())  # type: ignore[arg-type]
    body = TestClient(app).get("/api/health").json()
    assert body["ok"] is True
    assert body["memory_mb"] == 99.9
    assert body["memory_kind"] == "rss"
    assert body["memory_reason"] is None


def test_health_route_null_memory_is_explicit(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        health_mod,
        "process_memory",
        lambda: {"memory_mb": None, "memory_kind": None, "memory_reason": "unavailable: OSError"},
    )
    app = FastAPI()
    health_mod.register(app, _Deps())  # type: ignore[arg-type]
    body = TestClient(app).get("/api/health").json()
    assert body["memory_mb"] is None
    assert body["memory_reason"] == "unavailable: OSError"
