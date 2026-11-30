"""surfac01: GC3D custom start/end date range (FRED keyless) and the 1D look-back.

FRED is replaced by an injected CSV client; nothing touches the network.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.functions._fred_csv import reset_fred_csv_cache
from showme.engine.functions.bond.gc3d import GC3DFunctionLive  # registers GC3D


@pytest.fixture(autouse=True)
def _fresh_fred_cache():
    reset_fred_csv_cache()
    yield
    reset_fred_csv_cache()


class _Resp:
    def __init__(self, text: str) -> None:
        self.text = text

    def raise_for_status(self) -> None:
        return None


class _Client:
    """Every FRED series answers with observations 40, 20, 10, 3, 0 days ago."""

    def __init__(self) -> None:
        self.calls: list[str] = []

    async def get(self, url, timeout=None):
        self.calls.append(url)
        today = datetime.now(timezone.utc).date()
        rows = [(40, 4.00), (20, 4.10), (10, 4.20), (3, 4.30), (0, 4.40)]
        text = "observation_date,value\n" + "\n".join(
            f"{today - timedelta(days=d)},{v}" for d, v in rows
        )
        return _Resp(text)


def _gc3d(client):
    fn = GC3DFunctionLive(FunctionDeps())
    fn._http_client = client
    return fn


def _run(coro):
    return asyncio.run(coro)


def _day(days_ago: int) -> str:
    return (datetime.now(timezone.utc).date() - timedelta(days=days_ago)).isoformat()


def test_gc3d_is_registered() -> None:
    assert FunctionRegistry.get("GC3D") is GC3DFunctionLive


def test_custom_range_keeps_only_observations_inside_start_and_end() -> None:
    out = _run(_gc3d(_Client()).execute(tenors=["3M"], start=_day(25), end=_day(5)))
    dates = out.data["dates"]
    assert dates, out.data
    assert all(_day(25) <= d <= _day(5) for d in dates)
    assert _day(3) not in dates and _day(0) not in dates  # after the end date
    assert _day(40) not in dates  # before the start date
    window = out.data["window"]
    assert window["mode"] == "custom"
    assert window["start"] == _day(25)
    assert window["end"] == _day(5)


def test_custom_range_names_its_length_in_the_summary() -> None:
    out = _run(_gc3d(_Client()).execute(tenors=["3M"], start=_day(25), end=_day(5)))
    assert out.data["summary"]["days"] == 20


def test_end_in_the_future_is_capped_at_today() -> None:
    out = _run(_gc3d(_Client()).execute(tenors=["3M"], start=_day(10), end="2999-01-01"))
    assert out.data["window"]["end"] == _day(0)


def test_inverted_range_falls_back_to_lookback_with_a_warning() -> None:
    out = _run(_gc3d(_Client()).execute(tenors=["3M"], days=90, start=_day(5), end=_day(25)))
    assert out.data["window"]["mode"] == "lookback"
    assert any("start is after end" in w for w in out.warnings)


def test_half_a_custom_range_is_not_used() -> None:
    out = _run(_gc3d(_Client()).execute(tenors=["3M"], days=90, start=_day(25)))
    assert out.data["window"]["mode"] == "lookback"
    assert any("needs both start and end" in w for w in out.warnings)


def test_one_day_lookback_is_served_not_clamped_to_a_week() -> None:
    out = _run(_gc3d(_Client()).execute(tenors=["3M"], days=1))
    assert out.data["summary"]["days"] == 1
    assert out.data["window"]["days"] == 1


def test_gc3d_seed_declares_start_end_and_a_one_day_minimum_lookback() -> None:
    from showme.manifest.seeds.gc3d_seed import gc3d

    names = {s.name: s for s in gc3d.inputs}
    assert {"start", "end", "days"} <= set(names)
    assert names["days"].min == 1
