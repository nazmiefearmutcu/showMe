"""BQUANT notebook: kernel sessions, cell limits, interrupts and the example library.

The kernel tests start a real child Python process running kernel_runner.py (no
network is involved; cells only compute locally). Every async scenario runs in one
asyncio.run because asyncio subprocesses belong to the loop that created them.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.api import bquant as bquant_mod
from showme.engine.functions.api.bquant import BQuantFunction
from showme.engine.notebook import kernel as kernel_mod
from showme.engine.notebook import service as service_mod


def _run(action: str, **params: Any) -> dict[str, Any]:
    out = asyncio.run(BQuantFunction().execute(action=action, **params))
    return out.data


def _texts(outputs: list[dict[str, Any]]) -> str:
    return "\n".join(str(o.get("text") or o.get("evalue") or "") for o in outputs)


def test_bquant_is_registered_for_dispatch() -> None:
    """A handler class without @FunctionRegistry.register answers 'unknown function' in the app."""
    assert FunctionRegistry.get("BQUANT") is not None


def test_default_action_is_still_the_readiness_status() -> None:
    out = asyncio.run(BQuantFunction().execute())
    assert out.data["status"] in {"ok", "not_configured"}
    assert "rows" in out.data


def test_examples_action_lists_tiers_and_titles() -> None:
    data = _run("examples")
    assert data["request"] == "ok"
    names = {row["name"]: row for row in data["examples"]}
    assert {"01_quickstart.ipynb", "02_backtest.ipynb", "03_company_snapshot.ipynb"} <= set(names)
    assert names["01_quickstart.ipynb"]["tier"] == "Beginner"
    assert names["02_backtest.ipynb"]["tier"] == "Intermediate"
    assert names["05_read_a_payload_honestly.ipynb"]["tier"] == "Hard"
    assert all(row["tier"] in {"Beginner", "Intermediate", "Hard", "Untagged"} for row in data["examples"])


def test_example_action_returns_a_notebook_and_refuses_traversal() -> None:
    ok = _run("example", name="03_company_snapshot.ipynb")
    assert ok["request"] == "ok"
    assert ok["notebook"]["nbformat"] == 4
    assert any("sm.fn" in "".join(c["source"]) for c in ok["notebook"]["cells"] if c["cell_type"] == "code")

    refused = _run("example", name="../../config/data_sources.yaml")
    assert refused["request"] == "error"
    missing = _run("example", name="99_missing.ipynb")
    assert missing["request"] == "error"


def test_list_examples_marks_untagged_and_bad_tier(tmp_path: Path) -> None:
    (tmp_path / "a.ipynb").write_text(
        json.dumps({"nbformat": 4, "cells": [{"cell_type": "markdown", "source": "# Alpha\n"}], "metadata": {}}),
        encoding="utf-8",
    )
    (tmp_path / "b.ipynb").write_text(
        json.dumps(
            {
                "nbformat": 4,
                "cells": [],
                "metadata": {"showme": {"tier": "Expert", "title": "Beta"}},
            }
        ),
        encoding="utf-8",
    )
    (tmp_path / "c.ipynb").write_text("not json", encoding="utf-8")
    rows = {row["name"]: row for row in service_mod.list_examples(tmp_path)}
    assert rows["a.ipynb"]["tier"] == "Untagged"
    assert rows["a.ipynb"]["title"] == "Alpha"
    assert rows["b.ipynb"]["tier"] == "Untagged"
    assert rows["b.ipynb"]["title"] == "Beta"
    assert rows["c.ipynb"]["readable"] is False


def test_clamp_timeout_bounds_and_rejects_nan() -> None:
    assert kernel_mod.clamp_timeout(0) == kernel_mod.MIN_TIMEOUT_S
    assert kernel_mod.clamp_timeout(10_000) == kernel_mod.MAX_TIMEOUT_S
    assert kernel_mod.clamp_timeout("abc") == kernel_mod.DEFAULT_TIMEOUT_S
    assert kernel_mod.clamp_timeout(float("nan")) == kernel_mod.DEFAULT_TIMEOUT_S
    assert kernel_mod.clamp_timeout(30) == 30.0


def test_run_without_a_started_kernel_is_an_honest_error() -> None:
    data = _run("kernel_run", session_id="does-not-exist", code="1 + 1")
    assert data["request"] == "error"
    assert "Start the kernel" in data["reason"]


def test_kernel_status_without_session_reports_not_started() -> None:
    data = _run("kernel_status")
    assert data["request"] == "ok"
    assert data["kernel"]["kernel_state"] == "not_started"


async def _wait_run(session: kernel_mod.NotebookKernel, run_id: str, limit_s: float = 60.0) -> dict[str, Any]:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + limit_s
    while loop.time() < deadline:
        record = session.poll(run_id)
        if record is not None and record.get("status") != "running":
            return record
        await asyncio.sleep(0.05)
    raise AssertionError("cell did not finish in time")


def test_kernel_scenarios_run_real_cells_with_limits_and_interrupts() -> None:
    async def scenario() -> None:
        session = kernel_mod.create_session()
        try:
            await session.start()
            assert session.state == "idle"
            assert session.info["python"]
            assert "packages" in session.describe()

            # Variables persist across cells in the same process.
            first = session.submit("x = 3\n")
            done = await _wait_run(session, first["run_id"])
            assert done["status"] == "ok"

            second = session.submit("x * 2")
            done = await _wait_run(session, second["run_id"])
            assert done["status"] == "ok"
            assert "6" in _texts(done["outputs"])
            assert done["python"] == session.info["python"]
            assert done["duration_ms"] is not None

            # stdout is captured per cell and does not leak into the protocol.
            printed = session.submit("print('hello from cell')")
            done = await _wait_run(session, printed["run_id"])
            assert done["status"] == "ok"
            assert any(o["type"] == "stdout" and "hello from cell" in o["text"] for o in done["outputs"])

            # An exception is reported as an error output with its name.
            failing = session.submit("1 / 0")
            done = await _wait_run(session, failing["run_id"])
            assert done["status"] == "error"
            assert any(o.get("ename") == "ZeroDivisionError" for o in done["outputs"])

            # A cell over its limit is stopped; the kernel restarts and says variables are gone.
            slow = session.submit("import time\ntime.sleep(30)", timeout_s=1)
            done = await _wait_run(session, slow["run_id"])
            assert done["status"] == "timeout"
            assert done["kernel_state"] == "dead"
            assert "time limit" in (done["reset_note"] or "")

            after = session.submit("'x' in globals()")
            done = await _wait_run(session, after["run_id"])
            assert done["status"] == "ok"
            assert "False" in _texts(done["outputs"])
            assert "restarted" in (done["reset_note"] or "")

            # Interrupt kills the running cell's process.
            hanging = session.submit("import time\ntime.sleep(30)", timeout_s=120)
            await asyncio.sleep(0.5)
            assert session.busy()
            assert await session.interrupt() is True
            done = await _wait_run(session, hanging["run_id"])
            assert done["status"] == "interrupted"
            assert done["kernel_state"] == "dead"
        finally:
            await session.stop()
            kernel_mod.drop_session(session.session_id)

    asyncio.run(scenario())


def test_session_action_round_trip_through_the_function() -> None:
    async def scenario() -> None:
        started = await BQuantFunction().execute(action="kernel_start")
        data = started.data
        assert data["request"] == "ok", data
        session_id = data["session_id"]
        try:
            run = await BQuantFunction().execute(action="kernel_run", session_id=session_id, code="2 + 3", cell_id="c1", timeout_s=20)
            run_id = run.data["run"]["run_id"]
            assert run.data["run"]["status"] == "running"
            for _ in range(400):
                polled = await BQuantFunction().execute(action="kernel_poll", session_id=session_id, run_id=run_id)
                if polled.data["run"]["status"] != "running":
                    break
                await asyncio.sleep(0.05)
            assert polled.data["run"]["status"] == "ok"
            assert "5" in _texts(polled.data["run"]["outputs"])
            assert polled.data["run"]["cell_id"] == "c1"
            assert run.sources == ["local_python_kernel"]
        finally:
            await BQuantFunction().execute(action="kernel_stop", session_id=session_id)

    asyncio.run(scenario())
    assert kernel_mod.get_session("unknown") is None


def test_unknown_action_is_rejected_with_the_known_list() -> None:
    data = _run("teleport")
    assert data["request"] == "error"
    assert "kernel_run" in data["reason"]


def test_interpreter_for_source_checkout_is_the_running_python(monkeypatch: pytest.MonkeyPatch) -> None:
    import sys

    monkeypatch.delattr(sys, "frozen", raising=False)
    assert kernel_mod.interpreter() == sys.executable


def test_frozen_sidecar_without_python_on_path_reports_clearly(monkeypatch: pytest.MonkeyPatch) -> None:
    import sys

    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(kernel_mod.shutil, "which", lambda name: None)
    with pytest.raises(kernel_mod.KernelError, match="No Python interpreter"):
        kernel_mod.interpreter()


def test_examples_dir_default_is_backend_examples() -> None:
    assert bquant_mod._examples_dir(None) == bquant_mod._backend_root() / "examples"


EXAMPLES_DIR = Path(__file__).resolve().parents[1] / "examples"
# GP and HP are price-history aliases served by the /api/fn route, not FunctionRegistry classes.
_ROUTE_ALIAS_CODES = {"GP", "HP"}


def _example_code_cells(name: str) -> list[str]:
    nb = json.loads((EXAMPLES_DIR / name).read_text(encoding="utf-8"))
    return ["".join(c["source"]) for c in nb["cells"] if c["cell_type"] == "code"]


def test_every_bundled_example_is_valid_nbformat_45_with_cell_ids() -> None:
    """Cell ids are required from nbformat 4.5; the pane preserves them on save."""
    names = sorted(p.name for p in EXAMPLES_DIR.glob("*.ipynb"))
    assert len(names) == 5
    for name in names:
        nb = json.loads((EXAMPLES_DIR / name).read_text(encoding="utf-8"))
        assert nb["nbformat"] == 4 and nb["nbformat_minor"] >= 5, name
        ids = [c.get("id") for c in nb["cells"]]
        assert all(isinstance(i, str) and i for i in ids), name
        assert len(set(ids)) == len(ids), name
        assert nb["metadata"]["showme"]["tier"] in {"Beginner", "Intermediate", "Hard"}, name


def test_example_notebooks_use_sm_and_never_a_http_route_without_a_token() -> None:
    """The HTTP form of the examples answered 401 whenever SHOWME_AUTH_TOKEN was set."""
    for path in sorted(EXAMPLES_DIR.glob("*.ipynb")):
        for source in _example_code_cells(path.name):
            assert "requests." not in source, path.name
            assert "http://" not in source and "https://" not in source, path.name


def test_example_notebooks_call_only_registered_showme_functions() -> None:
    import re

    from showme.engine.services.function_factory import _ensure_functions_registered

    _ensure_functions_registered()
    called: set[str] = set()
    for path in sorted(EXAMPLES_DIR.glob("*.ipynb")):
        for source in _example_code_cells(path.name):
            called.update(re.findall(r'sm\.fn\("([A-Z0-9_]+)"', source))
    assert called, "the examples should call at least one showMe function"
    for code in called - _ROUTE_ALIAS_CODES:
        assert FunctionRegistry.get(code) is not None, code
