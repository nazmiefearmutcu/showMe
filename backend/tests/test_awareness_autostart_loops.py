"""Awareness autostart from more than one event loop.

The process-wide client is used from the function worker loop and the server loop. On an installed app's first
open both ask for Awareness before it runs, so both reach the autostart path at once. An ``asyncio.Lock`` shared
across loops then failed with "... is bound to a different event loop" and the first pane showed that as its
reason. Each loop must get its own lock, the service must be launched once, and every caller must get data.
"""

from __future__ import annotations

import asyncio
import sys
import threading
import time
from pathlib import Path
from typing import Any

import httpx
import pytest

from showme.engine.data_sources.awareness import client as aw_client
from showme.engine.data_sources.awareness import freshness


def _touch(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"")
    return path


@pytest.fixture()
def checkout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    home = tmp_path / "awareness"
    _touch(home / ".venv" / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python"))
    monkeypatch.setenv("SHOWME_AWARENESS_HOME", str(home))
    monkeypatch.setenv("SHOWME_AWARENESS_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.delenv("SHOWME_AWARENESS_EXE", raising=False)
    monkeypatch.delattr(sys, "frozen", raising=False)
    return home


def _service(client: aw_client.AwarenessClient, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    """A fake service that is down until it is launched, then answers after a short start-up."""
    state: dict[str, Any] = {"launched": 0, "up": threading.Event()}

    def popen(argv: list[str], **_kwargs: Any) -> None:
        state["launched"] += 1
        threading.Timer(0.6, state["up"].set).start()

    async def request(method: str, path: str, **_kwargs: Any) -> aw_client.AwarenessResponse:
        await asyncio.sleep(0.02)
        if not state["up"].is_set():
            raise httpx.ConnectError("refused")
        return aw_client.AwarenessResponse(data=[{"id": "n1"}], meta={}, url=path)

    state["probes"] = 0

    async def healthz() -> dict[str, Any] | None:
        state["probes"] += 1
        # The first probe runs while its caller holds the autostart lock: hold it long enough that every other caller
        # (the second task on the same loop and the caller on the other loop) is waiting on a lock by then.
        await asyncio.sleep(0.4 if state["probes"] == 1 else 0.05)
        return {"ok": True} if state["up"].is_set() else None

    monkeypatch.setattr(aw_client.subprocess, "Popen", popen)
    monkeypatch.setattr(client, "_request", request)
    monkeypatch.setattr(client, "healthz", healthz)
    monkeypatch.setattr(aw_client, "AUTOSTART_WAIT_S", 5.0)
    return state


def _run_in_thread(target: Any, results: list[Any], barrier: threading.Barrier) -> threading.Thread:
    def body() -> None:
        barrier.wait()
        try:
            results.append(asyncio.run(target()))
        except BaseException as exc:  # noqa: BLE001 - the test inspects whatever escaped
            results.append(exc)

    thread = threading.Thread(target=body)
    thread.start()
    return thread


def test_first_calls_from_two_event_loops_launch_once_and_all_get_data(checkout: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    client = aw_client.AwarenessClient("http://127.0.0.1:59999", autostart=True)
    state = _service(client, monkeypatch)
    results: list[Any] = []
    barrier = threading.Barrier(2)

    async def two_calls_on_one_loop() -> list[Any]:
        return list(await asyncio.gather(client.get("/news"), client.get("/quality/gate")))

    async def one_call_on_another_loop() -> list[Any]:
        return [await client.get("/status")]

    threads = [
        _run_in_thread(two_calls_on_one_loop, results, barrier),
        _run_in_thread(one_call_on_another_loop, results, barrier),
    ]
    for thread in threads:
        thread.join(timeout=30)

    errors = [r for r in results if isinstance(r, BaseException)]
    assert not errors, errors
    responses = [resp for batch in results for resp in batch]
    assert len(responses) == 3
    assert all(isinstance(resp, aw_client.AwarenessResponse) and resp.data == [{"id": "n1"}] for resp in responses)
    assert state["launched"] == 1


def test_a_caller_arriving_while_another_launches_says_starting_not_not_running(
    checkout: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = aw_client.AwarenessClient("http://127.0.0.1:59999", autostart=True)
    state = _service(client, monkeypatch)
    monkeypatch.setattr(aw_client, "AUTOSTART_WAIT_S", 0.2)

    def popen_never_up(argv: list[str], **_kwargs: Any) -> None:  # still loading its models when both give up
        state["launched"] += 1

    monkeypatch.setattr(aw_client.subprocess, "Popen", popen_never_up)
    results: list[Any] = []
    barrier = threading.Barrier(2)

    async def call() -> Any:
        return await client.get("/news")

    threads = [_run_in_thread(call, results, barrier) for _ in range(2)]
    for thread in threads:
        thread.join(timeout=30)

    assert state["launched"] == 1
    reasons = [r.reason for r in results if isinstance(r, aw_client.AwarenessUnavailable)]
    assert len(reasons) == 2
    assert all("starting" in reason for reason in reasons), reasons


def test_not_installed_answers_every_caller_at_once_without_waiting(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SHOWME_AWARENESS_HOME", str(tmp_path / "nothing-here"))
    monkeypatch.delenv("SHOWME_AWARENESS_EXE", raising=False)
    monkeypatch.delattr(sys, "frozen", raising=False)
    client = aw_client.AwarenessClient("http://127.0.0.1:59999", autostart=True)
    state = _service(client, monkeypatch)
    results: list[Any] = []
    barrier = threading.Barrier(2)

    async def call() -> Any:
        started = time.monotonic()
        try:
            await client.get("/news")
        except aw_client.AwarenessUnavailable as exc:
            return exc.reason, time.monotonic() - started
        return "got data", 0.0

    threads = [_run_in_thread(call, results, barrier) for _ in range(2)]
    for thread in threads:
        thread.join(timeout=30)

    assert state["launched"] == 0
    assert len(results) == 2
    for reason, elapsed in results:
        assert "not installed" in reason
        assert elapsed < 2.0  # no start-up wait for a launch that never happened (AUTOSTART_WAIT_S is 5 s here)


def test_the_first_autostart_is_not_blocked_shortly_after_boot(checkout: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # On Windows time.monotonic() counts from boot: an app started 30 s after boot must still launch Awareness.
    client = aw_client.AwarenessClient("http://127.0.0.1:59999", autostart=True)
    state = _service(client, monkeypatch)
    clock = {"now": 30.0}

    def fake_monotonic() -> float:
        clock["now"] += 0.1
        return clock["now"]

    monkeypatch.setattr(aw_client.time, "monotonic", fake_monotonic)
    monkeypatch.setattr(aw_client, "AUTOSTART_WAIT_S", 0.0)
    with pytest.raises(aw_client.AwarenessUnavailable) as exc:
        asyncio.run(client.get("/news"))
    assert state["launched"] == 1
    assert "starting" in exc.value.reason


@pytest.mark.real_awareness_status  # the real /status path, not the offline stub
def test_status_refresh_from_two_event_loops_shares_one_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    hits: list[int] = []

    async def handler(request: httpx.Request) -> httpx.Response:
        hits.append(1)
        await asyncio.sleep(0.3)  # the refresh holds its lock: the other tasks and the other loop contend for it
        return httpx.Response(200, json={"data": [{"dataset": "news", "status": "fresh"}], "meta": {}})

    client = aw_client.AwarenessClient("http://aw.test", transport=httpx.MockTransport(handler), autostart=False)
    results: list[Any] = []
    barrier = threading.Barrier(2)

    async def load_twice() -> list[Any]:
        return list(await asyncio.gather(freshness.load_status(client), freshness.load_status(client)))

    threads = [_run_in_thread(load_twice, results, barrier) for _ in range(2)]
    for thread in threads:
        thread.join(timeout=30)

    errors = [r for r in results if isinstance(r, BaseException)]
    assert not errors, errors
    snapshots = [snap for batch in results for snap in batch]
    assert len(snapshots) == 4 and all(snap.rows == [{"dataset": "news", "status": "fresh"}] for snap in snapshots)
    assert 1 <= len(hits) <= 2  # at most one refresh per loop; the cache is shared
