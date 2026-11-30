"""CRVF dated US view: a failed FRED history is unavailable, never an empty date.

Offline: the keyed FRED adapter is a fake; no network is reached.
"""

from __future__ import annotations

import asyncio
import sys
from datetime import date, timedelta
from pathlib import Path

import pandas as pd
import pytest

_HERE = Path(__file__).resolve()
_BACKEND_DIR = _HERE.parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from showme.engine.core.base_function import FunctionDeps  # noqa: E402
from showme.engine.functions.bond.crvf import CRVFFunction  # noqa: E402

_FIRST = date(2024, 1, 1)
_LAST = date(2026, 11, 5)


def _value(series_id: str, day: date) -> float:
    base = 3.5 if series_id == "DGS10" else 3.0
    return base + 0.001 * (day - _FIRST).days


def _days(first: date, last: date) -> list[date]:
    out: list[date] = []
    day = first
    while day <= last:
        out.append(day)
        day += timedelta(days=1)
    return out


class _KeyedFred:
    """Keyed adapter stand-in: a latest curve, and full daily history unless history_fails."""

    api_key = "test-key"

    def __init__(self, history_fails: bool = False) -> None:
        self.history_fails = history_fails

    async def yield_curve_observations(self):
        return {
            sid: (_value(sid, _LAST), pd.Timestamp(_LAST))
            for sid in ("DGS10", "DGS2", "DGS3MO", "DGS30")
        }

    async def series(self, series_id, start=None):
        if self.history_fails:
            raise RuntimeError("history down")
        idx = pd.DatetimeIndex([pd.Timestamp(d) for d in _days(_FIRST, _LAST)])
        return pd.DataFrame({"value": [_value(series_id, d.date()) for d in idx]}, index=idx)


def _run(coro):
    return asyncio.run(coro)


def test_failed_keyed_history_on_an_end_date_is_unavailable_not_an_empty_date():
    fn = CRVFFunction(FunctionDeps(fred=_KeyedFred(history_fails=True)))
    res = _run(fn.execute(country="US", end_date="2026-06-10"))
    assert res.data["status"] == "provider_unavailable"
    assert res.data["rows"] == []
    assert "2026-06-10" in res.data["reason"]
    # The failure is named as unavailable, never as a missing observation.
    assert "no fred treasury observation" not in res.data["reason"].lower()
    assert "substituted" in res.data["reason"]


def test_working_keyed_history_on_an_end_date_still_draws_that_day():
    fn = CRVFFunction(FunctionDeps(fred=_KeyedFred()))
    res = _run(fn.execute(country="US", end_date="2026-06-10"))
    assert res.data.get("status") in (None, "ok")
    rows = {r["tenor"]: r for r in res.data["rows"]}
    assert rows["10Y"]["as_of"] == "2026-06-10"
    assert rows["10Y"]["yield"] == pytest.approx(_value("DGS10", date(2026, 6, 10)), abs=1e-5)
