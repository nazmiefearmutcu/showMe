"""PORT_OPT optimizer breadth (Fincept parity, package w3-pfopt).

Known-answer checks on textbook-sized cases: HRP single-linkage clustering and
recursive bisection, min-CVaR on fixed scenarios, whole-share allocation with
leftover cash, buy-and-hold equity and drawdown, and Ledoit-Wolf shrinkage.
Everything is offline; PORT_OPT itself is registered and reports the
covariance estimator it used.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.functions.portfolio.rpar import estimate_covariance
from showme.engine.services import optimizer_methods as om


def test_port_opt_is_registered_for_the_new_methods():
    import showme.engine.functions.portfolio.port_opt  # noqa: F401

    assert FunctionRegistry.get("PORT_OPT") is not None


# ------------------------------------------------------------------ HRP ---


def _vols_corr_cov(vols: list[float], corr: list[list[float]]) -> np.ndarray:
    v = np.asarray(vols, dtype=float)
    return np.outer(v, v) * np.asarray(corr, dtype=float)


# Two tight pairs (0,1) and (2,3) with cross correlation 0.1; pair 2-3 is twice as
# volatile. Single linkage merges (0,1) and (2,3) first, so quasi-diagonalisation
# keeps the pairs adjacent. Bisection gives the pair (0,1) inverse-variance weight
# 0.95 / (0.95 + 3.8) = 0.8 of the capital, and each leaf an equal share of its pair.
_CORR_4 = [
    [1.0, 0.9, 0.1, 0.1],
    [0.9, 1.0, 0.1, 0.1],
    [0.1, 0.1, 1.0, 0.9],
    [0.1, 0.1, 0.9, 1.0],
]


def test_hrp_textbook_two_pair_example_gives_0_4_0_4_0_1_0_1():
    cov = _vols_corr_cov([1.0, 1.0, 2.0, 2.0], _CORR_4)
    weights = om.hrp_weights(cov)
    assert weights.sum() == pytest.approx(1.0)
    assert weights == pytest.approx([0.4, 0.4, 0.1, 0.1], abs=1e-12)


def test_hrp_single_linkage_merges_the_closest_pair_first():
    dist = np.array([
        [0.0, 0.5, 0.9, 0.7],
        [0.5, 0.0, 0.8, 0.6],
        [0.9, 0.8, 0.0, 0.2],
        [0.7, 0.6, 0.2, 0.0],
    ])
    merges = om._single_linkage(dist)
    assert merges[0] == (2, 3)  # closest pair at distance 0.2 (cluster id 4)
    assert len(merges) == 3
    # Next smallest single-linkage distance is leaf 0 to leaf 1 (0.5); cluster id 5 follows.
    assert merges[1] == (0, 1)
    assert merges[2] == (4, 5)


def test_hrp_leaf_order_keeps_each_correlated_pair_adjacent():
    dist = np.sqrt(np.clip(0.5 * (1.0 - np.asarray(_CORR_4)), 0.0, None))
    np.fill_diagonal(dist, 0.0)
    order = om._leaf_order(om._single_linkage(dist), 4)
    position = {asset: idx for idx, asset in enumerate(order)}
    assert abs(position[0] - position[1]) == 1
    assert abs(position[2] - position[3]) == 1
    assert sorted(order) == [0, 1, 2, 3]


def test_hrp_allocation_reports_ex_ante_stats_for_the_textbook_case():
    rng = np.random.default_rng(11)
    cov = _vols_corr_cov([1.0, 1.0, 2.0, 2.0], _CORR_4)
    returns = pd.DataFrame(rng.normal(size=(300, 4)) @ np.linalg.cholesky(cov).T, columns=list("ABCD"))
    alloc = om.hrp_allocation(returns, cov, 0.0)
    assert alloc.weights == pytest.approx([0.4, 0.4, 0.1, 0.1], abs=1e-12)
    assert alloc.volatility == pytest.approx(float(np.sqrt(alloc.weights @ cov @ alloc.weights)))


# ------------------------------------------------- min CVaR on fixed scenarios ---


def test_min_cvar_moves_all_capital_to_the_loss_free_asset():
    # Asset A never loses; asset B loses in 10% of scenarios. The minimum-CVaR
    # long-only portfolio is therefore all in A with CVaR 0.
    scenarios = np.zeros((100, 2))
    scenarios[:10, 1] = -0.05
    scenarios[10:, 1] = 0.01
    returns = pd.DataFrame(scenarios, columns=["A", "B"])
    cov = returns.cov().to_numpy() * 252.0
    alloc = om.cvar_allocation(returns, cov, 0.0, alpha=0.05, iterations=3000)
    assert alloc.weights[0] > 0.95
    assert alloc.extra["cvar_1d"] <= alloc.extra["equal_weight_cvar_1d"] + 1e-12
    assert alloc.extra["cvar_1d"] == pytest.approx(0.0, abs=1e-3)


def test_min_cvar_on_constant_scenarios_picks_the_better_asset():
    # Loss per unit of A is +0.01 every day; B gains 0.01 every day, so the
    # minimum-CVaR portfolio is all in B with CVaR -0.01.
    days = 60
    returns = pd.DataFrame({"A": np.full(days, -0.01), "B": np.full(days, 0.01)})
    cov = returns.cov().to_numpy() * 252.0
    alloc = om.cvar_allocation(returns, cov, 0.0, alpha=0.1, iterations=3000)
    assert alloc.weights[1] > 0.95
    assert alloc.extra["cvar_1d"] == pytest.approx(-0.01, abs=1e-3)


# ------------------------------------------------- whole-share allocation ---


def test_discrete_allocation_largest_remainder_buys_the_extra_share():
    # Targets 500/500 at prices 30 and 70: floor gives 16 and 7 shares (cash 30 left);
    # the largest share remainder (A, 0.67 shares) takes the 30 and A ends at 17.
    result = om.discrete_allocation({"A": 0.5, "B": 0.5}, {"A": 30.0, "B": 70.0}, 1000.0)
    assert result["shares"] == {"A": 17, "B": 7}
    assert result["leftover_cash"] == pytest.approx(0.0)
    assert result["allocated"] == pytest.approx(1000.0)


def test_discrete_allocation_reports_leftover_cash_when_no_share_fits():
    result = om.discrete_allocation({"A": 1.0}, {"A": 400.0}, 1000.0)
    assert result["shares"] == {"A": 2}
    assert result["leftover_cash"] == pytest.approx(200.0)
    row = result["rows"][0]
    assert row["allocated_value"] == pytest.approx(800.0)
    assert row["rounding_error"] == pytest.approx(800.0 - 1000.0)


def test_discrete_allocation_never_spends_more_than_capital():
    rng = np.random.default_rng(3)
    names = [f"S{i}" for i in range(6)]
    weights = dict(zip(names, rng.dirichlet(np.ones(6))))
    prices = dict(zip(names, rng.uniform(15.0, 400.0, size=6)))
    result = om.discrete_allocation(weights, prices, 12_345.0)
    assert result["allocated"] <= 12_345.0 + 1e-9
    assert result["leftover_cash"] >= -1e-9
    assert result["allocated"] + result["leftover_cash"] == pytest.approx(12_345.0)


def test_discrete_allocation_buys_one_share_when_the_budget_is_exact():
    result = om.discrete_allocation({"A": 1.0}, {"A": 1000.0}, 1000.0)
    assert result["shares"] == {"A": 1}
    assert result["leftover_cash"] == pytest.approx(0.0)


def test_discrete_allocation_does_not_overweight_a_symbol_with_leftover_cash():
    # Target 500/500. A lands exactly on target (50 x 10). B's 1000 price never
    # fits its 500 target, so the 500 leftover must stay as cash instead of
    # buying more A and turning the 50/50 request into 100% A.
    result = om.discrete_allocation({"A": 0.5, "B": 0.5}, {"A": 10.0, "B": 1000.0}, 1000.0)
    assert result["shares"] == {"A": 50, "B": 0}
    assert result["leftover_cash"] == pytest.approx(500.0)
    assert result["allocated"] == pytest.approx(500.0)


# ------------------------------------------------- buy-and-hold backtest ---


def test_buy_and_hold_constant_returns_match_the_closed_form():
    days = 252
    index = pd.bdate_range("2025-01-01", periods=days)
    returns = pd.DataFrame({"A": np.full(days, 0.001), "B": np.full(days, 0.002)}, index=index)
    run = om.buy_and_hold_backtest(returns, {"A": 0.5, "B": 0.5})
    run = om.buy_and_hold_backtest(returns, {"A": 0.5, "B": 0.5})
    expected_final = 0.5 * 1.001**days + 0.5 * 1.002**days
    assert run["status"] == "ok"
    assert run["stats"]["total_return"] == pytest.approx(expected_final - 1.0, rel=1e-9)


def test_buy_and_hold_max_drawdown_on_a_known_path():
    index = pd.bdate_range("2025-01-01", periods=3)
    returns = pd.DataFrame({"A": [0.1, -0.5, 0.2]}, index=index)
    run = om.buy_and_hold_backtest(returns, {"A": 1.0})
    # Equity 1 -> 1.1 -> 0.55 -> 0.66; the worst fall is from the 1.1 peak to 0.55.
    assert run["stats"]["max_drawdown"] == pytest.approx(-0.5, abs=1e-12)
    assert run["stats"]["total_return"] == pytest.approx(-0.34, abs=1e-12)


def test_buy_and_hold_series_labels_each_value_with_its_own_close_date():
    index = pd.bdate_range("2025-01-01", periods=3)
    returns = pd.DataFrame({"A": [0.1, -0.5, 0.2]}, index=index)
    run = om.buy_and_hold_backtest(returns, {"A": 1.0})
    dates = [point["date"] for point in run["series"]]
    values = [round(point["value"], 6) for point in run["series"]]
    # Base 100 on the first common date, then each close on its own date.
    assert dates == ["2025-01-01", "2025-01-01", "2025-01-02", "2025-01-03"]
    assert values == [100.0, 110.0, 55.0, 66.0]


def test_buy_and_hold_no_overlap_when_no_common_dates():
    index = pd.bdate_range("2025-01-01", periods=2)
    run = om.buy_and_hold_backtest(pd.DataFrame({"A": [np.nan, np.nan]}, index=index), {"A": 1.0})
    assert run["status"] == "no_overlap"


def test_buy_and_hold_reports_turnover_from_the_current_book():
    index = pd.bdate_range("2025-01-01", periods=5)
    returns = pd.DataFrame({"A": [0.0] * 5, "B": [0.0] * 5}, index=index)
    run = om.buy_and_hold_backtest(
        returns, {"A": 0.8, "B": 0.2}, current_weights={"A": 0.5, "B": 0.5},
    )
    assert run["stats"]["initial_turnover"] == pytest.approx(0.3)


def test_backtest_section_keeps_the_current_book_for_a_lowercase_universe():
    from showme.engine.functions.portfolio.port_opt import _backtest_section

    index = pd.bdate_range("2025-01-01", periods=4)
    rets = pd.DataFrame({"spy": [0.01, -0.02, 0.01], "qqq": [0.0, 0.01, 0.02]},
                        index=index[1:])
    out = {"hrp": {"weights": {"spy": 0.4, "qqq": 0.6}}}
    section = _backtest_section(
        rets, out, {"current_weights": {"SPY": 0.5, "QQQ": 0.5}}, 0.0,
    )
    labels = [c["id"] for c in section["curves"]]
    assert labels == ["current", "hrp"]
    assert section["current_source"] == "current_weights input"
    assert section["stats"][0]["initial_turnover"] is None


def test_backtest_section_falls_back_to_equal_weight_when_no_key_matches():
    from showme.engine.functions.portfolio.port_opt import _backtest_section

    index = pd.bdate_range("2025-01-01", periods=4)
    rets = pd.DataFrame({"spy": [0.01, -0.02, 0.01], "qqq": [0.0, 0.01, 0.02]}, index=index[1:])
    section = _backtest_section(rets, {}, {"current_weights": {"ZZZ": 1.0}}, 0.0)
    assert section["current_source"].startswith("equal-weight default")
    assert section["curves"][0]["id"] == "current"


# ------------------------------------------------- Ledoit-Wolf shrinkage ---


def test_ledoit_wolf_shrinks_the_sample_covariance_toward_identity():
    rng = np.random.default_rng(8)
    raw = rng.normal(size=(120, 6)) * np.array([0.01, 0.02, 0.01, 0.03, 0.015, 0.02])
    raw[:, 1] = raw[:, 0] * 0.9 + raw[:, 1] * 0.3  # strong correlation to stress the sample
    returns = pd.DataFrame(raw, columns=list("ABCDEF"))
    sample, model_s, notes_s = estimate_covariance(returns, "sample_cov")
    shrunk, model_l, notes_l = estimate_covariance(returns, "ledoit_wolf")
    assert model_s == "sample_cov" and model_l == "ledoit_wolf"
    assert notes_s == [] and notes_l == []
    assert np.linalg.cond(shrunk) <= np.linalg.cond(sample) + 1e-9
    # Shrinkage keeps the diagonal scale and pulls off-diagonals toward zero.
    assert np.all(np.abs(shrunk[~np.eye(6, dtype=bool)]) <= np.abs(sample[~np.eye(6, dtype=bool)]) + 1e-12)


def test_ledoit_wolf_on_too_few_rows_falls_back_to_sample_with_a_note():
    returns = pd.DataFrame(np.random.default_rng(1).normal(size=(5, 3)), columns=list("ABC"))
    _, model, notes = estimate_covariance(returns, "ledoit_wolf")
    assert model == "sample_cov"
    assert notes and "sample_cov" in notes[0]


# ------------------------------------------------- PORT_OPT end to end ---


class _FakeYFinance:
    def __init__(self, names, n_days=600):
        rng = np.random.default_rng(21)
        dates = pd.bdate_range(end=datetime(2026, 10, 30, tzinfo=timezone.utc).date(), periods=n_days)
        self._closes = {}
        for i, name in enumerate(names):
            rets = 0.0003 + (0.006 + 0.002 * i) * rng.normal(size=n_days)
            self._closes[name] = pd.Series(100.0 * np.exp(np.cumsum(rets)), index=dates)

    async def fetch(self, request):
        close = self._closes[request.instrument.symbol]
        return pd.DataFrame({"close": close.to_numpy()}, index=close.index)


_NAMES = ["SPY", "QQQ", "IWM", "TLT", "GLD"]


def _port(**params):
    from showme.engine.functions.portfolio.port_opt import PortOptFunction

    fn = PortOptFunction(deps=FunctionDeps(yfinance=_FakeYFinance(_NAMES)))
    return asyncio.run(fn.execute(symbols=_NAMES, live=True, days=756, **params))


def test_summary_reports_the_covariance_estimator_used_by_methods():
    lw = _port(mode="methods", risk_model="ledoit_wolf", risk_free=0.0).data
    sample = _port(mode="methods", risk_model="sample_cov", risk_free=0.0).data
    assert lw["summary"]["covariance_model"] == "ledoit_wolf"
    assert sample["summary"]["covariance_model"] == "sample_cov"
    assert lw["hrp"]["weights"] != sample["hrp"]["weights"]


def test_summary_covariance_model_is_none_when_no_covariance_method_ran():
    data = _port(mode="max_sharpe", risk_free=0.0).data
    assert data["summary"]["covariance_model"] is None
