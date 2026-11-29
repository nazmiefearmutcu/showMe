"""Each notebook run record carries the interpreter's package versions, not only the kernel."""

from __future__ import annotations

import asyncio

from showme.engine.notebook.kernel import NotebookKernel


class _FakeStdin:
    def write(self, data: bytes) -> None:  # noqa: D401 - accepted and ignored
        return None

    async def drain(self) -> None:
        return None


class _FakeProc:
    def __init__(self) -> None:
        self.stdin = _FakeStdin()
        self.returncode = None


def _kernel_with(monkeypatch, info: dict, on_reply=None) -> NotebookKernel:
    kernel = NotebookKernel("test-session")
    kernel._proc = _FakeProc()
    kernel.state = "idle"
    kernel.info = info

    async def _reply():
        if on_reply is not None:
            on_reply(kernel)
        return {"op": "result", "status": "ok", "outputs": [], "duration_ms": 12.5}

    monkeypatch.setattr(kernel, "_read_result", _reply)
    return kernel


def _finished_record(kernel: NotebookKernel) -> dict:
    async def _go() -> dict:
        run = kernel.submit("1 + 1", timeout_s=5)
        for _ in range(500):
            await asyncio.sleep(0.01)
            record = kernel.poll(run["run_id"])
            # The submit receipt is already "running"; only a terminal status counts as finished.
            if record and record.get("status") not in (None, "running"):
                return record
        raise AssertionError("run did not finish")

    return asyncio.run(_go())


def test_run_record_carries_package_versions(monkeypatch) -> None:
    kernel = _kernel_with(monkeypatch, {"python": "3.12.1", "pid": 1, "packages": {"numpy": "2.1.0", "pandas": None}})
    record = _finished_record(kernel)
    assert record["status"] == "ok"
    assert record["python"] == "3.12.1"
    assert record["packages"] == {"numpy": "2.1.0", "pandas": None}
    assert record["duration_ms"] == 12.5


def test_run_record_reports_unknown_versions_as_null_not_empty(monkeypatch) -> None:
    kernel = _kernel_with(monkeypatch, {"python": "3.12.1", "pid": 1})
    record = _finished_record(kernel)
    assert record["status"] == "ok"
    assert record["packages"] is None


def test_run_record_keeps_the_interpreter_it_ran_under(monkeypatch) -> None:
    def _swap_interpreter(kernel: NotebookKernel) -> None:
        # Simulates the kernel being restarted on another interpreter while the cell is still running.
        kernel.info = {"python": "3.13.0", "pid": 2, "packages": {"numpy": "1.26.4"}}

    kernel = _kernel_with(monkeypatch, {"python": "3.12.1", "pid": 1, "packages": {"numpy": "2.1.0"}}, _swap_interpreter)
    record = _finished_record(kernel)
    assert record["python"] == "3.12.1"
    assert record["packages"] == {"numpy": "2.1.0"}
