"""ALRT#2 follow-up: the seed may only advertise direction options the handler stores.

When this test was written, ``cross_up`` / ``cross_down`` had no crossing evaluator,
so the seed had to drop them. The alert engine now evaluates ``cross_above`` /
``cross_below`` statefully (it keeps the previous observation per rule), and the
seed offers the crossings again. The contract stays the same: every option the
seed lists maps to an operator the engine evaluates, and ``add`` accepts it.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
BACKEND = Path(__file__).resolve().parents[1]
for p in (str(BACKEND), str(ROOT)):
    if p not in sys.path:
        sys.path.insert(0, p)

from showme.engine.functions.misc.alrt import ALRTFunction  # noqa: E402
from showme.manifest.seeds.alrt_seed import alrt  # noqa: E402


@pytest.fixture
def alrt_home(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    yield tmp_path


def _direction_options() -> list[str]:
    spec = next(i for i in alrt.inputs if i.name == "direction")
    return list(spec.options or [])


def test_every_seed_direction_maps_to_an_operator_the_engine_evaluates() -> None:
    from showme.engine.functions.misc.alrt import _SEED_DIRECTION_OPS
    from showme.engine.services import alert_engine

    options = _direction_options()
    assert options, "direction must declare options"
    for option in options:
        op = _SEED_DIRECTION_OPS.get(option)
        assert op is not None, f"seed advertises a direction the handler does not map: {option}"
        # The engine evaluates the stored operator; a crossing needs the previous value.
        if op.startswith("cross"):
            up = op == "cross_above"
            assert alert_engine._compare(201.0 if up else 199.0, op, 200.0, prev=199.0 if up else 201.0)
            assert not alert_engine._compare(201.0 if up else 199.0, op, 200.0, prev=None)
        else:
            assert alert_engine._compare(201.0 if op == ">" else 199.0, op, 200.0)


@pytest.mark.asyncio
async def test_every_seed_direction_option_is_accepted(alrt_home: Path) -> None:
    for option in _direction_options():
        res = await ALRTFunction().execute(
            action="add", symbol="AAPL", field="price", direction=option, threshold=200
        )
        assert res.data.get("status") != "input_error", (option, res.data)
        assert res.data.get("armed") is False, (option, res.data)
