"""quant-topk-dropout-strategy (wave 5): walk-forward windows and the index ranking cap.

The rotation fits nothing, so its walk-forward windows are sequential out-of-sample slices
of its own equity path. These tests pin the window arithmetic (including gaps that stay
gaps), the handler's walk_forward block, and the disclosure of the index ranking cap. Prices
and market caps are replaced through QLAB's RUNTIME hooks, so nothing touches the network.
"""

from __future__ import annotations

import asyncio
import math

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.quant import qlab
from showme.engine.functions.screen import icx
from showme.engine.quantlab import topk


def _rotation(equity, turnover=None, dates=None, ends=None) -> topk.RotationResult:
    n = len(equity)
    return topk.RotationResult(
        dates=dates or [f"2024-01-{i + 1:02d}" for i in range(n)],
        equity=list(equity),
        turnover=list(turnover) if turnover is not None else [0.0] * n,
        holdings=[],
        missing_name_periods=0,
        warnings=[],
        period_ends=list(ends) if ends is not None else [],
    )


# ── window arithmetic ────────────────────────────────────────────────────────


def test_windows_are_contiguous_slices_scored_from_the_prior_rebalance() -> None:
    res = _rotation(
        equity=[1.01, 1.02, 1.03, 1.00, 1.05, 1.06],
        turnover=[1.0, 0.2, 0.2, 0.4, 0.0, 0.2],
    )
    windows = topk.walk_forward_windows(res, n_windows=3, periods_per_year=52)
    assert [w["window"] for w in windows] == [1, 2, 3]
    assert [w["rebalances"] for w in windows] == [2, 2, 2]

    w1, w2, w3 = windows
    # Window 1 starts from 1.0 (the initial capital), so its return is 1.02 - 1.
    assert w1["measured"] is True
    assert w1["oos_return"] == pytest.approx(0.02, abs=1e-5)
    # The initial build (turnover 1.0) is not a rebalance: window 1 averages only j=1.
    assert w1["avg_turnover"] == pytest.approx(0.2)

    # Window 2 starts from the equity left by window 1 (1.02) and drops to 1.00.
    assert w2["oos_return"] == pytest.approx(1.00 / 1.02 - 1.0, abs=1e-5)
    assert w2["max_drawdown"] == pytest.approx(1.00 / 1.03 - 1.0, abs=1e-5)
    assert w2["avg_turnover"] == pytest.approx((0.2 + 0.4) / 2)

    assert w3["oos_return"] == pytest.approx(0.06, abs=1e-5)
    assert w3["avg_turnover"] == pytest.approx(0.1)


def test_window_dates_span_its_own_rebalances() -> None:
    # Entry j is held from rebalance dates[j] to the next rebalance ends[j], so window
    # [a, b) runs from dates[a] to ends[b-1], the date its last holding is marked to.
    res = _rotation(
        equity=[1.01, 1.02, 1.03, 1.04],
        dates=["d1", "d2", "d3", "d4"],
        ends=["d2", "d3", "d4", "d5"],
    )
    first, last = topk.walk_forward_windows(res, n_windows=2, periods_per_year=52)
    assert (first["start"], first["end"]) == ("d1", "d3")
    assert (last["start"], last["end"]) == ("d3", "d5")


def test_window_end_is_unknown_when_no_period_end_was_recorded() -> None:
    res = _rotation(equity=[1.01, 1.02], dates=["d1", "d2"])
    window = topk.walk_forward_windows(res, n_windows=1, periods_per_year=52)[0]
    assert window["start"] == "d1"
    assert window["end"] is None


def test_sharpe_is_withheld_without_an_annualisation_factor() -> None:
    rng = np.random.default_rng(7)
    eq = list(np.cumprod(1.0 + rng.normal(0.002, 0.01, 12)))
    window = topk.walk_forward_windows(_rotation(eq), n_windows=1, periods_per_year=None)[0]
    assert window["measured"] is True
    assert window["sharpe"] is None
    assert window["reason"] == "Sharpe needs an annualisation factor (periods per year)"


def test_topk_records_each_entry_period_end_as_the_next_rebalance() -> None:
    idx = pd.date_range("2024-01-01", periods=12, freq="D")
    prices = pd.DataFrame({"A": np.linspace(10, 12, 12), "B": np.linspace(10, 9, 12),
                           "C": np.linspace(10, 11, 12)}, index=idx)
    scores = prices.copy()
    res = topk.topk_dropout(scores, prices, k=2, n_drop=0, rebalance_every=4, cost_bps=0.0)
    assert res.dates == [str(idx[0]), str(idx[4]), str(idx[8])]
    assert res.period_ends == [str(idx[4]), str(idx[8]), str(idx[11])]


def test_a_gap_stays_a_gap_and_the_window_is_not_zero_filled() -> None:
    res = _rotation(equity=[1.01, None, None, 1.03])
    first, second = topk.walk_forward_windows(res, n_windows=2, periods_per_year=52)
    # Each window ends on or runs through an unpriced rebalance, so neither can be measured
    # end to end. The wrapper reports them as unmeasured instead of stitching over the gap or
    # filling it with a zero return.
    for window in (first, second):
        assert window["measured"] is False
        assert window["oos_return"] is None
        assert window["max_drawdown"] is None
        assert window["sharpe"] is None
        assert "non-finite" in window["reason"]


def test_sharpe_needs_five_periods_with_variance() -> None:
    short = topk.walk_forward_windows(_rotation([1.01, 1.02, 1.03]), n_windows=1, periods_per_year=52)[0]
    assert short["sharpe"] is None
    assert short["reason"] == "Sharpe needs at least five periods with variance"

    rng = np.random.default_rng(7)
    eq = list(np.cumprod(1.0 + rng.normal(0.002, 0.01, 12)))
    long = topk.walk_forward_windows(_rotation(eq), n_windows=1, periods_per_year=52)[0]
    assert long["measured"] is True
    assert math.isfinite(long["sharpe"])
    assert long["reason"] is None


def test_window_count_is_capped_by_the_number_of_rebalances() -> None:
    res = _rotation(equity=[1.01, 1.02, 1.03])
    assert len(topk.walk_forward_windows(res, n_windows=10, periods_per_year=52)) == 3


def test_no_windows_without_rebalances() -> None:
    assert topk.walk_forward_windows(_rotation([1.01]), n_windows=4, periods_per_year=52) == []
    assert topk.walk_forward_windows(_rotation([1.01, 1.02]), n_windows=0, periods_per_year=52) == []


# ── QLAB handler wiring ──────────────────────────────────────────────────────


def _ohlcv(symbol: str, n: int = 160) -> pd.DataFrame:
    rng = np.random.default_rng(sum(ord(c) for c in symbol))
    idx = pd.date_range("2024-01-01", periods=n, freq="D")
    close = 100 * np.exp(np.cumsum(rng.normal(0.0004, 0.012, n)))
    return pd.DataFrame(
        {"open": close, "high": close * 1.01, "low": close * 0.99, "close": close, "volume": 1000.0},
        index=idx,
    )


@pytest.fixture(autouse=True)
def _fake_sources():
    async def _ohlcv_fake(symbol, days, interval):
        return _ohlcv(symbol)

    async def _marketcap_fake(symbols):
        return {
            sym: {"market_cap": float(1_000_000_000 * (i + 1)), "currency": "USD"}
            for i, sym in enumerate(symbols)
        }

    qlab.RUNTIME.ohlcv = _ohlcv_fake
    qlab.RUNTIME.marketcap = _marketcap_fake
    qlab.RUNTIME.depth = None
    yield
    qlab.RUNTIME.ohlcv = None
    qlab.RUNTIME.marketcap = None
    qlab.RUNTIME.depth = None


def _run(**params):
    cls = FunctionRegistry.get("QLAB")
    return asyncio.run(cls().execute(**params)).data


def test_qlab_is_registered_for_the_rotation() -> None:
    assert FunctionRegistry.get("QLAB") is qlab.QLABFunction


def test_topk_payload_carries_a_walk_forward_block_with_no_fitted_parameters() -> None:
    out = _run(mode="topk", universe=["AAA", "BBB", "CCC"], k=2, n_drop=1, rebalance_every=10, wf_windows=3)
    assert out["status"] == "ok"
    wf = out["walk_forward"]
    assert wf["method"] == topk.WALK_FORWARD_METHOD == "sequential_oos_windows"
    assert wf["fitted_parameters"] == []
    assert wf["n_windows"] == 3 == len(wf["windows"])
    assert wf["note"] == topk.WALK_FORWARD_NOTE
    first = wf["windows"][0]
    assert {"window", "start", "end", "rebalances", "measured", "oos_return", "max_drawdown", "sharpe", "avg_turnover"} <= set(first)
    # Windows partition the rebalances, so their counts sum to the rotation's rebalances.
    assert sum(w["rebalances"] for w in wf["windows"]) == len(out["dates"])


def test_wf_windows_outside_the_range_is_refused_not_clamped_silently() -> None:
    out = _run(mode="topk", universe=["AAA", "BBB", "CCC"], k=2, n_drop=1, rebalance_every=10, wf_windows=0)
    assert out["status"] == "invalid_input"
    assert "wf_windows" in out["reason"]


def test_default_walk_forward_uses_four_windows() -> None:
    out = _run(mode="topk", universe=["AAA", "BBB", "CCC"], k=2, n_drop=1, rebalance_every=10)
    assert out["walk_forward"]["n_windows"] == 4


def test_index_universe_discloses_its_ranking_cap() -> None:
    out = _run(mode="topk", index="SPX", universe_size=6, k=2, n_drop=1, rebalance_every=10)
    assert out["status"] == "ok"
    assert out["index_ranking_cap"] == 6
    assert "at most 6 names" in out["index_ranking_cap_reason"]
    assert out["universe_size"] == 6
    assert out["walk_forward"]["n_windows"] >= 1


def test_index_universe_ranks_by_market_cap_not_bundled_order() -> None:
    out = _run(mode="topk", index="SPX", universe_size=6, k=2, n_drop=1, rebalance_every=10)
    chosen = [row["symbol"] for row in out["index_ranking"]]
    caps = [row["market_cap"] for row in out["index_ranking"]]
    assert caps == sorted(caps, reverse=True)
    # Fake caps grow with bundled position, so the largest six are the last six bundled names.
    members = list(dict.fromkeys(sym for sym, _ in icx._index_members("SPX")))
    assert chosen == list(reversed(members))[:6]


def test_rotation_windows_are_scored_by_the_walk_forward_wrapper(monkeypatch) -> None:
    """The windows reuse the walk-forward wrapper's fold type and window scorer."""
    from showme.engine.functions.portfolio import btfw
    from showme.engine.services.backtest_framework import WalkForwardFold

    seen: dict = {}
    real = btfw.oos_window_records

    def spy(eq, folds, ppy):
        seen["folds"] = list(folds)
        seen["curve"] = list(eq)
        return real(eq, folds, ppy)

    monkeypatch.setattr(btfw, "oos_window_records", spy)
    res = _rotation(equity=[1.01, 1.02, 1.03, 1.00, 1.05, 1.06])
    windows = topk.walk_forward_windows(res, n_windows=3, periods_per_year=52)
    assert len(windows) == 3
    assert all(isinstance(f, WalkForwardFold) for f in seen["folds"])
    # The curve starts at the initial capital; each fold covers its rebalances plus its start point.
    assert seen["curve"][0] == 1.0
    assert [f.test_bars for f in seen["folds"]] == [3, 3, 3]
    assert len(seen["curve"]) == 7


def test_rotation_fold_bounds_cover_every_rebalance_once() -> None:
    bounds = topk.rotation_fold_bounds(7, n_windows=3)
    assert bounds[0][0] == 0 and bounds[-1][1] == 7
    assert all(a < b for a, b in bounds)
    assert all(bounds[i][1] == bounds[i + 1][0] for i in range(len(bounds) - 1))
