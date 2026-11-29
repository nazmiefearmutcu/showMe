"""Awareness autostart: bundled sidecar vs. development checkout, and honest 'why no data' reasons."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import httpx
import pytest

from showme.engine.data_sources.awareness import client as aw_client


def _touch(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"")
    return path


@pytest.fixture()
def layout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Path]:
    """An installed layout: <res>/binaries/showme-backend/showme-backend.exe + awareness-markets beside it."""
    res = tmp_path / "res" / "binaries"
    sidecar = _touch(res / "showme-backend" / "showme-backend.exe")
    name = "awareness-markets.exe" if sys.platform == "win32" else "awareness-markets"
    bundled = _touch(res / "awareness-markets" / name)
    home = tmp_path / "awareness"
    monkeypatch.setenv("SHOWME_AWARENESS_HOME", str(home))
    monkeypatch.setenv("SHOWME_AWARENESS_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.delenv("SHOWME_AWARENESS_EXE", raising=False)
    return {"sidecar": sidecar, "bundled": bundled, "home": home, "data": tmp_path / "data"}


def _checkout_python(home: Path) -> Path:
    return _touch(home / ".venv" / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python"))


def test_installed_app_starts_the_bundled_sidecar_with_a_per_user_data_dir(layout, monkeypatch) -> None:
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "executable", str(layout["sidecar"]))
    _checkout_python(layout["home"])  # even with a checkout present, the installed app uses its own bundle
    plan = aw_client._launch_plan("8086")
    assert not isinstance(plan, str)
    assert plan.argv == [str(layout["bundled"]), "--port", "8086"]
    assert plan.env["AW_MARKETS_DATA_DIR"] == str(layout["data"])
    assert plan.env["HF_HOME"] == str(layout["data"] / "hf")


def test_development_setup_prefers_the_checkout(layout, monkeypatch) -> None:
    monkeypatch.delattr(sys, "frozen", raising=False)
    python = _checkout_python(layout["home"])
    plan = aw_client._launch_plan("8086")
    assert not isinstance(plan, str)
    assert plan.argv[:3] == [str(python), "-m", "awareness.markets.app"]


def test_exe_override_is_used_when_there_is_no_checkout(layout, monkeypatch) -> None:
    monkeypatch.delattr(sys, "frozen", raising=False)
    monkeypatch.setenv("SHOWME_AWARENESS_EXE", str(layout["bundled"]))
    plan = aw_client._launch_plan("8086")
    assert not isinstance(plan, str) and plan.argv[0] == str(layout["bundled"])


def test_nothing_installed_gives_a_reason_that_names_both_options(layout, monkeypatch) -> None:
    monkeypatch.delattr(sys, "frozen", raising=False)
    reason = aw_client._launch_plan("8086")
    assert isinstance(reason, str)
    assert "not installed" in reason and "SHOWME_AWARENESS_HOME" in reason and "SHOWME_AWARENESS_EXE" in reason


def test_unavailable_reason_says_not_installed_instead_of_a_generic_error(layout, monkeypatch) -> None:
    monkeypatch.delattr(sys, "frozen", raising=False)
    client = aw_client.AwarenessClient("http://127.0.0.1:59999", autostart=True)

    async def refuse(*_a, **_k):
        raise httpx.ConnectError("refused")

    async def no_health(*_a, **_k):
        return None

    monkeypatch.setattr(client, "_request", refuse)
    monkeypatch.setattr(client, "healthz", no_health)
    with pytest.raises(aw_client.AwarenessUnavailable) as exc:
        asyncio.run(client.get("/news"))
    assert "not installed" in exc.value.reason


def test_a_slow_first_start_is_reported_as_starting(layout, monkeypatch) -> None:
    monkeypatch.delattr(sys, "frozen", raising=False)
    _checkout_python(layout["home"])
    monkeypatch.setattr(aw_client, "AUTOSTART_WAIT_S", 0.0)
    started: list[list[str]] = []
    monkeypatch.setattr(aw_client.subprocess, "Popen", lambda argv, **_k: started.append(argv))
    client = aw_client.AwarenessClient("http://127.0.0.1:59999", autostart=True)

    async def refuse(*_a, **_k):
        raise httpx.ConnectError("refused")

    async def no_health(*_a, **_k):
        return None

    monkeypatch.setattr(client, "_request", refuse)
    monkeypatch.setattr(client, "healthz", no_health)
    with pytest.raises(aw_client.AwarenessUnavailable) as exc:
        asyncio.run(client.get("/news"))
    assert started and "awareness.markets.app" in started[0]
    assert "starting" in exc.value.reason
