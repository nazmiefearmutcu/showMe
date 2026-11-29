"""Awareness autostart from more than one event loop.

The process-wide client is used from the function worker loop and the server loop. On an installed app's first
open both ask for Awareness before it runs, so both reach the autostart path at once. An ``asyncio.Lock`` shared
across loops then failed with "... is bound to a different event loop" and the first pane showed that as its
reason. With a lock per loop, callers on one loop then queued behind the launcher's start-up wait and the panes hit
the function timeout ("function timed out after 14s") on a fresh install. Now no asyncio lock guards autostart: the
service is launched once, and every other caller, on any loop, waits for it concurrently.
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
    state["probe_times"] = []

    async def healthz(*_a: Any, **_k: Any) -> dict[str, Any] | None:
        state["probes"] += 1
        state["probe_times"].append(time.monotonic())
        # A slow first probe makes every caller (the second task on the same loop and the caller on the other loop)
        # reach the autostart path while the first is still in it.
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


def test_a_caller_arriving_while_another_launches_waits_for_it_and_says_starting(
    checkout: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = aw_client.AwarenessClient("http://127.0.0.1:59999", autostart=True)
    state = _service(client, monkeypatch)
    monkeypatch.setattr(aw_client, "AUTOSTART_WAIT_S", 1.0)

    def popen_never_up(argv: list[str], **_kwargs: Any) -> None:  # still loading its models when both give up
        state["launched"] += 1

    monkeypatch.setattr(aw_client.subprocess, "Popen", popen_never_up)
    results: list[Any] = []
    barrier = threading.Barrier(2)

    async def call() -> Any:
        started = time.monotonic()
        try:
            await client.get("/news")
        except aw_client.AwarenessUnavailable as exc:
            return exc.reason, time.monotonic() - started
        return "got data", time.monotonic() - started

    threads = [_run_in_thread(call, results, barrier) for _ in range(2)]
    for thread in threads:
        thread.join(timeout=30)

    assert state["launched"] == 1
    assert len(results) == 2 and all(isinstance(r, tuple) for r in results), results
    assert all("starting" in reason for reason, _ in results), results
    # Both callers sit through the launch's start-up wait (1 s): the one that did not launch waited for it too
    # instead of giving up at once with "not running".
    assert all(elapsed >= 0.8 for _, elapsed in results), results


def test_callers_on_one_loop_wait_together_not_one_after_another(checkout: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Fresh install: Awareness takes longer than the start-up wait. Six panes ask at once on the function loop. Each
    # must answer "starting" after about one start-up wait, not after six of them (which ran past the 14 s timeout).
    client = aw_client.AwarenessClient("http://127.0.0.1:59999", autostart=True)
    state = _service(client, monkeypatch)
    monkeypatch.setattr(aw_client, "AUTOSTART_WAIT_S", 1.0)

    def popen_never_up(argv: list[str], **_kwargs: Any) -> None:
        state["launched"] += 1

    monkeypatch.setattr(aw_client.subprocess, "Popen", popen_never_up)

    async def one(path: str) -> tuple[str, float]:
        started = time.monotonic()
        try:
            await client.get(path)
        except aw_client.AwarenessUnavailable as exc:
            return exc.reason, time.monotonic() - started
        return "got data", time.monotonic() - started

    async def six() -> list[tuple[str, float]]:
        return list(await asyncio.gather(*(one(f"/p{i}") for i in range(6))))

    t0 = time.monotonic()
    results = asyncio.run(six())

    assert state["launched"] == 1
    assert all("starting" in reason for reason, _ in results), results
    assert max(elapsed for _, elapsed in results) < 3.0, results  # every pane answers within its time budget
    # Every caller probes right away (the first probe takes 0.4 s). Queued behind a lock, the other five could not
    # probe until the launcher had finished its whole start-up wait (about 1.4 s in).
    early = [t - t0 for t in state["probe_times"] if t - t0 < 0.6]
    assert len(early) >= 6, state["probe_times"]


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

    monkeypatch.setattr(aw_client, "_monotonic", fake_monotonic)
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


def test_the_retry_after_autostart_gets_only_what_is_left_of_the_budget(
    checkout: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Awareness answers /healthz near the end of the start-up wait, but its first data request is slow (models
    # loading). The retry must not take a fresh 6 s on top: the whole call stays inside CALL_BUDGET_S.
    client = aw_client.AwarenessClient("http://127.0.0.1:59999", autostart=True)
    state = _service(client, monkeypatch)
    monkeypatch.setattr(aw_client, "CALL_BUDGET_S", 3.0)
    monkeypatch.setattr(aw_client, "AUTOSTART_WAIT_S", 5.0)
    timeouts: list[float | None] = []

    def popen(argv: list[str], **_kwargs: Any) -> None:
        state["launched"] += 1
        threading.Timer(0.3, state["up"].set).start()

    async def slow_request(method: str, path: str, *, timeout: float | None = None, **_kwargs: Any) -> Any:
        if not state["up"].is_set():
            raise httpx.ConnectError("refused")
        timeouts.append(timeout)
        await asyncio.sleep(min(10.0, timeout if timeout is not None else 10.0))
        raise httpx.ReadTimeout("still loading")

    monkeypatch.setattr(aw_client.subprocess, "Popen", popen)
    monkeypatch.setattr(client, "_request", slow_request)
    started = time.monotonic()
    with pytest.raises(aw_client.AwarenessUnavailable) as exc:
        asyncio.run(client.get("/news"))
    elapsed = time.monotonic() - started

    assert state["launched"] == 1
    assert timeouts and timeouts[0] is not None and timeouts[0] <= 3.0 < aw_client.REQUEST_TIMEOUT, timeouts
    assert elapsed < 3.6, elapsed  # inside the 3 s budget plus scheduling slack, not 3 s + 6 s
    assert "did not answer after autostart" in exc.value.reason or "retry shortly" in exc.value.reason


def test_a_launched_process_that_exits_is_reported_as_failed_not_starting(
    checkout: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = aw_client.AwarenessClient("http://127.0.0.1:59999", autostart=True)
    state = _service(client, monkeypatch)

    class DeadChild:
        def poll(self) -> int:
            return 3

    def popen_dies(argv: list[str], **_kwargs: Any) -> DeadChild:
        state["launched"] += 1
        return DeadChild()

    monkeypatch.setattr(aw_client.subprocess, "Popen", popen_dies)
    started = time.monotonic()
    with pytest.raises(aw_client.AwarenessUnavailable) as first:
        asyncio.run(client.get("/news"))
    assert time.monotonic() - started < 2.0  # no 5 s start-up wait for a process that is already gone
    assert "failed to start" in first.value.reason and "code 3" in first.value.reason, first.value.reason
    # Inside the cooldown, a later call still names the failure instead of a stale "starting".
    with pytest.raises(aw_client.AwarenessUnavailable) as later:
        asyncio.run(client.get("/news"))
    assert "failed to start" in later.value.reason, later.value.reason
    assert state["launched"] == 1


def test_installing_awareness_after_not_installed_takes_effect_on_the_next_call(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "awareness"
    monkeypatch.setenv("SHOWME_AWARENESS_HOME", str(home))
    monkeypatch.setenv("SHOWME_AWARENESS_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.delenv("SHOWME_AWARENESS_EXE", raising=False)
    monkeypatch.delattr(sys, "frozen", raising=False)
    client = aw_client.AwarenessClient("http://127.0.0.1:59999", autostart=True)
    state = _service(client, monkeypatch)
    monkeypatch.setattr(aw_client, "AUTOSTART_WAIT_S", 0.0)

    with pytest.raises(aw_client.AwarenessUnavailable) as before:
        asyncio.run(client.get("/news"))
    assert "not installed" in before.value.reason
    _touch(home / ".venv" / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python"))
    with pytest.raises(aw_client.AwarenessUnavailable) as after:
        asyncio.run(client.get("/news"))
    assert state["launched"] == 1  # no two-minute cooldown after a launch that never happened
    assert "starting" in after.value.reason


def test_two_threads_asking_for_the_client_at_once_share_one(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(aw_client, "_CLIENT", None)
    original_init = aw_client.AwarenessClient.__init__

    def slow_init(self: Any, *args: Any, **kwargs: Any) -> None:
        time.sleep(0.2)  # widen the window in which a second thread could build its own client
        original_init(self, *args, **kwargs)

    monkeypatch.setattr(aw_client.AwarenessClient, "__init__", slow_init)
    got: list[Any] = []
    barrier = threading.Barrier(2)

    def ask() -> None:
        barrier.wait()
        got.append(aw_client.get_awareness_client())

    threads = [threading.Thread(target=ask) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=10)
    assert len(got) == 2 and got[0] is got[1]


def test_a_dead_child_from_an_earlier_attempt_does_not_hide_a_later_reason(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "awareness"
    python = _touch(home / ".venv" / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python"))
    monkeypatch.setenv("SHOWME_AWARENESS_HOME", str(home))
    monkeypatch.setenv("SHOWME_AWARENESS_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.delenv("SHOWME_AWARENESS_EXE", raising=False)
    monkeypatch.delattr(sys, "frozen", raising=False)
    client = aw_client.AwarenessClient("http://127.0.0.1:59999", autostart=True)
    state = _service(client, monkeypatch)
    clock = {"now": 1000.0}
    monkeypatch.setattr(aw_client, "_monotonic", lambda: clock["now"])

    class DeadChild:
        def poll(self) -> int:
            return 3

    def popen_dies(argv: list[str], **_kwargs: Any) -> DeadChild:
        state["launched"] += 1
        return DeadChild()

    monkeypatch.setattr(aw_client.subprocess, "Popen", popen_dies)
    with pytest.raises(aw_client.AwarenessUnavailable) as first:
        asyncio.run(client.get("/news"))
    assert "code 3" in first.value.reason

    python.unlink()  # the checkout is gone by the next attempt, after the cooldown
    clock["now"] += aw_client.AUTOSTART_COOLDOWN_S + 1
    with pytest.raises(aw_client.AwarenessUnavailable) as later:
        asyncio.run(client.get("/news"))
    assert "not installed" in later.value.reason, later.value.reason
