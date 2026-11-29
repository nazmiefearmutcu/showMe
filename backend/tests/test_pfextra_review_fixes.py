"""Adversarial-review fixes for CIDX and GOAL (w3-pfextra).

No network: the yfinance adapter is an in-test stand-in that returns frames
shaped like the adapter's OHLCV output (close, plus splits when the feed sends them).
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any

import numpy as np
import pandas as pd
import pytest

from showme.analytical import custom_index as ci
from showme.analytical import goal_planning as gp
from showme.engine.core.base_data_source import DataKind
from showme.engine.core.base_function import FunctionDeps
from showme.engine.functions.portfolio import cidx as cidx_fn
from showme.engine.functions.portfolio import goal as goal_fn


class _FrameYF:
    """Adapter stand-in: OHLCV frames per symbol; REFDATA returns nothing (no market cap)."""

    def __init__(self, frames: dict[str, pd.DataFrame]) -> None:
        self.frames = frames

    async def fetch(self, request: Any) -> Any:
        if request.kind == DataKind.REFDATA:
            return None
        return self.frames[request.instrument.symbol]


def _run_cidx(frames: dict[str, pd.DataFrame], **params: Any) -> Any:
    fn = cidx_fn.CIDXFunction()
    fn.deps = FunctionDeps(yfinance=_FrameYF(frames))
    return asyncio.run(fn.execute(**params))


# ----------------------------------------------------------- index valuation


def test_rebalance_day_keeps_the_day_return() -> None:
    """Holdings are marked to the rebalance-day close before trading (was: prior-day value)."""
    idx = pd.DatetimeIndex(["2024-01-30", "2024-01-31", "2024-02-01"])
    px = pd.DataFrame({"A": [100.0, 100.0, 110.0], "B": [100.0, 100.0, 100.0]}, index=idx)
    build = ci.build_index(px, method="equal", frequency="monthly")
    assert build.status == "ok"
    assert build.level.iloc[0] == pytest.approx(100.0)
    # Half the index rose 10% on the rebalance day: the level is 105, not 100.
    assert build.level.loc[idx[2]] == pytest.approx(105.0)


def test_split_adjust_divides_earlier_closes_by_later_ratio() -> None:
    days = pd.bdate_range("2024-01-01", periods=4)
    close = pd.Series([100.0, 100.0, 10.0, 10.0], index=days)
    splits = pd.Series([0.0, 0.0, 10.0, 0.0], index=days)
    adj = ci.split_adjust_closes(close, splits)
    assert adj.tolist() == pytest.approx([10.0, 10.0, 10.0, 10.0])


def test_split_adjust_without_splits_is_identity() -> None:
    days = pd.bdate_range("2024-01-01", periods=2)
    close = pd.Series([1.0, 2.0], index=days)
    assert ci.split_adjust_closes(close, None).tolist() == [1.0, 2.0]
    assert ci.split_adjust_closes(close, pd.Series([0.0, 0.0], index=days)).tolist() == [1.0, 2.0]


def test_naive_day_index_keeps_the_local_session_date() -> None:
    # Midnight in Tokyo on 2024-03-04 is 15:00 UTC on 2024-03-03: the session date must stay 03-04.
    aware = pd.DatetimeIndex(["2024-03-04 00:00"]).tz_localize("Asia/Tokyo")
    assert ci.naive_day_index(aware)[0].date().isoformat() == "2024-03-04"


# ------------------------------------------------------------ CIDX handler


def _flat_frames(days: pd.DatetimeIndex, names: tuple[str, ...]) -> dict[str, pd.DataFrame]:
    """Flat closes with a splits column of zeros (the feed reported no splits)."""
    return {
        n: pd.DataFrame({"close": np.full(len(days), 100.0), "splits": np.zeros(len(days))}, index=days)
        for n in names
    }


def test_cidx_split_is_not_read_as_a_fall() -> None:
    days = pd.bdate_range("2024-01-01", periods=40)
    close_a = np.full(40, 100.0)
    close_a[20:] = 10.0  # 10-for-1 split on day 20: the real price move is zero
    split_a = np.zeros(40)
    split_a[20] = 10.0
    frames = _flat_frames(days, ("BBB", "SPY"))
    frames["AAA"] = pd.DataFrame({"close": close_a, "splits": split_a}, index=days)
    res = _run_cidx(frames, symbols="AAA, BBB", method="equal", rebalance="none", benchmark="SPY")
    assert res.data["status"] == "ok"
    assert res.data["metrics"]["total_return"] == pytest.approx(0.0, abs=1e-12)
    assert not any("not split-adjusted" in w for w in res.data["warnings"])


def test_cidx_without_split_data_says_closes_are_unadjusted() -> None:
    days = pd.bdate_range("2024-01-01", periods=30)
    # No splits column at all: the feed sent no split actions, so the closes cannot be adjusted.
    frames = {n: pd.DataFrame({"close": np.full(len(days), 100.0)}, index=days) for n in ("AAA", "BBB", "SPY")}
    res = _run_cidx(frames, symbols="AAA, BBB", method="equal", rebalance="none", benchmark="SPY")
    assert res.data["status"] == "ok"
    assert any("not split-adjusted" in w and "AAA" in w for w in res.data["warnings"])


def test_cidx_as_of_is_the_last_close_not_the_run_date() -> None:
    days = pd.bdate_range("2024-01-01", periods=30)
    frames = _flat_frames(days, ("AAA", "BBB", "SPY"))
    res = _run_cidx(frames, symbols="AAA, BBB", method="equal", rebalance="none", benchmark="SPY")
    last = days[-1].date().isoformat()
    assert res.data["as_of"] == last
    assert res.data["index_end"] == last
    assert res.metadata["as_of"] == last
    assert res.data["computed_on"] == datetime.now(timezone.utc).date().isoformat()


def test_cidx_benchmark_starts_at_the_index_level_on_its_first_shared_date() -> None:
    days = pd.bdate_range("2024-01-01", periods=30)
    growth = 1.01 ** np.arange(30)
    frames = {
        "AAA": pd.DataFrame({"close": 100.0 * growth}, index=days),
        "BBB": pd.DataFrame({"close": 100.0 * growth}, index=days),
    }
    # SPY has no close on the first two days; its first shared date is days[2].
    frames["SPY"] = pd.DataFrame({"close": 300.0 * growth[2:]}, index=days[2:])
    res = _run_cidx(frames, symbols="AAA, BBB", method="equal", rebalance="none", benchmark="SPY")
    assert res.data["status"] == "ok"
    bench = res.data["benchmark_level"]
    assert bench[0]["date"] == days[2].date().isoformat()
    # The index is 100 * 1.01**2 on that date, so the benchmark must start there too.
    assert bench[0]["value"] == pytest.approx(100.0 * 1.01 ** 2, rel=1e-9)


def test_cidx_always_states_the_price_return_basis() -> None:
    days = pd.bdate_range("2024-01-01", periods=30)
    frames = _flat_frames(days, ("AAA", "BBB", "SPY"))
    res = _run_cidx(frames, symbols="AAA, BBB", method="equal", rebalance="none", benchmark="SPY")
    assert any("dividends are not reinvested" in w for w in res.data["warnings"])


# ----------------------------------------------------------- GOAL maths


def test_calendar_returns_drop_the_open_current_year() -> None:
    days = pd.bdate_range("2015-01-01", "2025-06-30")
    close = pd.Series(np.arange(1, len(days) + 1, dtype=float), index=days)
    # Years 2015..2024 are complete: ten year-ends, nine returns. 2025 is still open.
    assert len(goal_fn._calendar_returns(close, current_year=2025)) == 9
    assert len(goal_fn._calendar_returns(close)) == 10


def test_monte_carlo_zero_volatility_matches_deterministic_path_with_contributions() -> None:
    res = gp.monte_carlo(
        seed=3, trials=20, current_savings=50000.0, annual_contribution=12000.0, contribution_growth=0.03,
        years_to_retire=15, years_in_retirement=0, withdrawal_rate=0.0, mean_return=0.07,
        volatility=0.0, inflation=0.0,
    )
    det = gp.accumulation_path(50000.0, 12000.0, 15, 0.07, 0.03)
    for band, expected in zip(res["bands"], det):
        assert band["p50"] == pytest.approx(expected, rel=1e-9)


def test_monte_carlo_median_grows_at_the_compound_return() -> None:
    res = gp.monte_carlo(
        seed=11, trials=4000, current_savings=100000.0, annual_contribution=0.0, contribution_growth=0.0,
        years_to_retire=10, years_in_retirement=0, withdrawal_rate=0.0, mean_return=0.05,
        volatility=0.2, inflation=0.0,
    )
    assert res["bands"][10]["p50"] == pytest.approx(100000.0 * 1.05 ** 10, rel=0.05)


def test_goal_historical_history_is_split_adjusted_and_skips_the_open_year() -> None:
    """A 2-for-1 split must not read as a -50% year, and the open year must not count."""
    cur = datetime.now(timezone.utc).year
    days = pd.bdate_range(f"{cur - 6}-01-01", f"{cur}-12-31")
    year_price = {y: 100.0 * 1.1 ** (y - (cur - 6)) for y in range(cur - 6, cur)}
    close = np.array([year_price.get(d.year, year_price[cur - 1] * 3.0) for d in days], dtype=float)
    splits = np.zeros(len(days))
    split_pos = int(np.flatnonzero((days.year == cur - 3) & (days.month == 7))[0])
    close[split_pos:] = close[split_pos:] / 2.0  # the feed reports unadjusted closes after the split
    splits[split_pos] = 2.0
    frame = pd.DataFrame({"close": close, "splits": splits}, index=days)

    fn = goal_fn.GOALFunction()
    fn.deps = FunctionDeps(yfinance=_FrameYF({"SPY": frame}))
    hist, err = asyncio.run(fn._historical("SPY"))
    assert err is None
    assert hist is not None
    assert hist["years"] == 5
    assert hist["cagr"] == pytest.approx(0.10, rel=1e-9)
    assert hist["volatility"] == pytest.approx(0.0, abs=1e-9)
