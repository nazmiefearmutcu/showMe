"""ALRT reports the background evaluator honestly: running only while an
AlertEngine started by the server lifespan is actually looping."""

import asyncio

from showme.engine.core.base_function import FunctionDeps
from showme.engine.functions.misc.alrt import ALRTFunction
from showme.engine.services import alert_engine as ae


def test_status_follows_the_engine(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    fn = ALRTFunction()
    fn.deps = FunctionDeps()

    async def scenario():
        before = (await fn.execute(instrument=None)).data["evaluator_status"]
        eng = ae.AlertEngine(deps=None)
        eng.start(interval_seconds=3600)
        await asyncio.sleep(0)
        during = (await fn.execute(instrument=None)).data
        await eng.stop()
        after = (await fn.execute(instrument=None)).data["evaluator_status"]
        return before, during, after

    before, during, after = asyncio.run(scenario())
    assert before == "not_running"
    assert during["evaluator_status"] == "running"
    assert "every 3600 s" in during["evaluator_note"]
    assert after == "not_running"
    assert ae.engine_status()["running"] is False
