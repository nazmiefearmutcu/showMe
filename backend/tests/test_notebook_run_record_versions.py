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


def test_run_record_carries_package_versions(monkeypatch) -> None:
    kernel = NotebookKernel("test-session")
    kernel._proc = _FakeProc()
    kernel.state = "idle"
    kernel.info = {"python": "3.12.1", "pid": 1, "packages": {"numpy": "2.1.0", "pandas": None}}

    async def _reply():
        return {"op": "result", "status": "ok", "outputs": [], "duration_ms": 12.5}

    monkeypatch.setattr(kernel, "_read_result", _reply)

    async def _go() -> dict:
        run = kernel.submit("1 + 1", timeout_s=5)
        for _ in range(200):
            await asyncio.sleep(0.01)
            record = kernel.poll(run["run_id"])
            if record and record.get("status"):
                return record
        raise AssertionError("run did not finish")

    record = asyncio.run(_go())
    assert record["status"] == "ok"
    assert record["python"] == "3.12.1"
    assert record["packages"] == {"numpy": "2.1.0", "pandas": None}
    assert record["duration_ms"] == 12.5
