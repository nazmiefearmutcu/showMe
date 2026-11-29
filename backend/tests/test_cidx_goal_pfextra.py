"""CIDX (custom index) and GOAL (goal planning) pins.

No network: the yfinance adapter is an in-test stand-in. Covers registration,
every weighting method's honesty rules, the rebalance and history logic, the
goal and retirement maths, the seeded Monte Carlo, and the handler states.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any

import numpy as np
import pandas as pd
import pytest

from showme.analytical import custom_index as ci
from showme.analytical import goal_planning as gp
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.functions.portfolio import cidx as cidx_fn
from showme.engine.functions.portfolio import goal as goal_fn


# ------------------------------------------------------------------ registration


def test_cidx_and_goal_are_registered() -> None:
    assert FunctionRegistry.get("CIDX") is not None
    assert FunctionRegistry.get("GOAL") is not None


# ------------------------------------------------------------------ index maths


def _prices(n: int = 320, seed: int = 3, names: tuple[str, ...] = ("A", "B", "C")) -> pd.DataFrame:
    idx = pd.bdate_range("2023-01-02", periods=n)
    rng = np.random.default_rng(seed)
    data = np.exp(np.cumsum(rng.normal(0.0004, 0.01, (n, len(names))), axis=0)) * 100
    return pd.DataFrame(data, index=idx, columns=list(names))


def test_equal_weights_sum_to_one_and_are_equal() -> None:
    res = ci.target_weights("equal", _prices(), as_of=_prices().index[-1])
    assert res.weights is not None
    assert sum(res.weights.values()) == pytest.approx(1.0)
    assert all(w == pytest.approx(1 / 3) for w in res.weights.values())


def test_price_weights_are_proportional_to_price() -> None:
    px = _prices()
    res = ci.target_weights("price", px, as_of=px.index[-1])
    last = px.iloc[-1]
    for k, w in res.weights.items():
        assert w == pytest.approx(last[k] / last.sum())


def test_market_cap_without_caps_is_unavailable_not_equal() -> None:
    px = _prices()
    res = ci.target_weights("market_cap", px, as_of=px.index[-1])
    assert res.weights is None
    assert "not available" in res.reason


def test_market_cap_with_missing_name_names_it() -> None:
    px = _prices()
    res = ci.target_weights("market_cap", px, as_of=px.index[-1], market_caps={"A": 1e9, "B": 2e9, "C": None})
    assert res.weights is None
    assert "C" in res.reason


def test_zero_market_cap_is_reported_not_dropped() -> None:
    px = _prices()
    res = ci.target_weights("market_cap", px, as_of=px.index[-1], market_caps={"A": 1e9, "B": 2e9, "C": 0.0})
    assert res.weights is None
    assert "C" in res.reason


def test_market_cap_weights_follow_the_snapshot() -> None:
    px = _prices()
    res = ci.target_weights("market_cap", px, as_of=px.index[-1], market_caps={"A": 1e9, "B": 3e9, "C": 1e9})
    assert res.weights == pytest.approx({"A": 0.2, "B": 0.6, "C": 0.2})


def test_float_adjusted_uses_float_times_price() -> None:
    px = _prices()
    last = px.iloc[-1]
    res = ci.target_weights("float_adjusted", px, as_of=px.index[-1], float_shares={"A": 1.0, "B": 1.0, "C": 1.0})
    expected_raw = last / last.sum()
    assert res.weights["A"] == pytest.approx(expected_raw["A"])


def test_cap_weights_respects_cap_and_redistributes() -> None:
    capped = ci.cap_weights({"A": 0.7, "B": 0.2, "C": 0.1}, 0.4)
    assert capped is not None
    assert max(capped.values()) <= 0.4 + 1e-12
    assert sum(capped.values()) == pytest.approx(1.0)


def test_cap_weights_infeasible_returns_none() -> None:
    assert ci.cap_weights({"A": 1.0, "B": 1.0}, 0.3) is None


def test_capped_market_cap_infeasible_names_the_cap() -> None:
    px = _prices()
    res = ci.target_weights("capped_market_cap", px, as_of=px.index[-1],
                            market_caps={"A": 1.0, "B": 2.0, "C": 3.0}, cap=0.2)
    assert res.weights is None
    assert "infeasible" in res.reason


def test_fundamental_without_values_is_unavailable() -> None:
    px = _prices()
    res = ci.target_weights("fundamental", px, as_of=px.index[-1])
    assert res.weights is None and "supplied" in res.reason


def test_fundamental_weights_follow_supplied_values() -> None:
    px = _prices()
    res = ci.target_weights("fundamental", px, as_of=px.index[-1], fundamentals={"A": 1, "B": 3, "C": 4})
    assert res.weights == pytest.approx({"A": 0.125, "B": 0.375, "C": 0.5})


def test_fundamental_non_positive_value_is_reported_not_dropped() -> None:
    px = _prices()
    res = ci.target_weights("fundamental", px, as_of=px.index[-1], fundamentals={"A": 1, "B": 3, "C": 0})
    assert res.weights is None and "C" in res.reason


def test_inverse_vol_gives_more_weight_to_the_calmer_name() -> None:
    rng = np.random.default_rng(9)
    n = 200
    idx = pd.bdate_range("2023-01-02", periods=n)
    calm = 100 * np.exp(np.cumsum(rng.normal(0, 0.002, n)))
    wild = 100 * np.exp(np.cumsum(rng.normal(0, 0.03, n)))
    px = pd.DataFrame({"CALM": calm, "WILD": wild}, index=idx)
    res = ci.target_weights("inverse_vol", px, as_of=idx[-1])
    assert res.weights["CALM"] > res.weights["WILD"]
    assert sum(res.weights.values()) == pytest.approx(1.0)


def test_min_variance_is_long_only_and_no_riskier_than_equal() -> None:
    px = _prices(n=300, seed=11)
    res = ci.target_weights("min_variance", px, as_of=px.index[-1])
    w = np.array([res.weights[k] for k in px.columns])
    assert (w >= -1e-12).all() and w.sum() == pytest.approx(1.0)
    cov = px.pct_change().dropna().tail(63).cov().to_numpy()
    eq = np.full(3, 1 / 3)
    assert w @ cov @ w <= eq @ cov @ eq + 1e-12


def test_risk_parity_equalises_risk_contributions() -> None:
    rng = np.random.default_rng(4)
    base = rng.normal(0, 0.01, (300, 1))
    noise = rng.normal(0, 0.012, (300, 3))
    rets = pd.DataFrame(0.6 * base + noise, columns=["A", "B", "C"])
    cov = rets.cov().to_numpy()
    w, err = ci.risk_parity_weights(cov)
    mrc = cov @ w
    rc = w * mrc / (w @ mrc)
    assert err < 1e-6
    assert np.allclose(rc, 1 / 3, atol=1e-5)


def test_momentum_without_positive_scores_falls_back_explicitly() -> None:
    n = 300
    idx = pd.bdate_range("2022-01-03", periods=n)
    falling = pd.DataFrame({"A": np.linspace(100, 50, n), "B": np.linspace(100, 60, n)}, index=idx)
    res = ci.target_weights("momentum", falling, as_of=idx[-1])
    assert res.fallback == "equal"
    assert res.weights == pytest.approx({"A": 0.5, "B": 0.5})


def test_momentum_needs_a_year_of_closes() -> None:
    px = _prices(n=50)
    res = ci.target_weights("momentum", px, as_of=px.index[-1])
    assert res.weights is None and res.detail.get("needs_history") is True


def test_rebalance_dates_quarterly_first_day_per_quarter() -> None:
    idx = pd.bdate_range("2024-01-01", "2024-12-31")
    dates = ci.rebalance_dates(idx, "quarterly")
    assert len(dates) == 4
    assert dates[0] == idx[0]
    assert dates[1].month == 4 and dates[1].day <= 2


def test_rebalance_none_only_first_day() -> None:
    idx = pd.bdate_range("2024-01-01", "2024-03-31")
    assert ci.rebalance_dates(idx, "none") == [idx[0]]


def test_rebalance_rejects_unknown_schedule() -> None:
    with pytest.raises(ci.IndexInputError):
        ci.rebalance_dates(pd.bdate_range("2024-01-01", periods=5), "weekly")


def test_build_index_equal_quarterly_is_base_100_at_start() -> None:
    px = _prices()
    build = ci.build_index(px, method="equal", frequency="quarterly")
    assert build.status == "ok"
    assert build.level.iloc[0] == pytest.approx(100.0)
    # 320 business days from 2023-01-02 span five calendar quarters.
    assert len(build.rebalances) == 5
    assert not build.holdings.empty


def test_build_index_counts_dropped_dates_instead_of_filling() -> None:
    px = _prices(n=120)
    px.iloc[10, 1] = np.nan
    build = ci.build_index(px, method="equal", frequency="none")
    assert build.status == "ok"
    assert len(build.dropped_dates) == 1
    assert build.level.index[0] != px.index[10]


def test_build_index_waits_for_history_then_starts() -> None:
    px = _prices(n=280, seed=5)
    build = ci.build_index(px, method="inverse_vol", frequency="monthly")
    assert build.status == "ok"
    waiting = [r for r in build.rebalances if r.get("status") == "waiting_for_history"]
    assert waiting, "the first rebalances must be logged as waiting for history"


def test_build_index_stops_when_inputs_are_missing_after_start() -> None:
    px = _prices()
    build = ci.build_index(px, method="market_cap", frequency="quarterly")
    assert build.status == "method_unavailable"
    assert build.level.empty


def test_index_metrics_benchmark_relative_fields() -> None:
    px = _prices()
    build = ci.build_index(px, method="equal", frequency="none")
    bench = px["A"].reindex(build.level.index)
    rebased = bench / bench.iloc[0] * 100.0
    m = ci.index_metrics(build.level, rebased)
    assert m["total_return"] is not None and m["max_drawdown"] <= 0
    assert m["tracking_error"] is not None and m["beta"] is not None


def test_index_metrics_empty_is_all_none() -> None:
    m = ci.index_metrics(pd.Series(dtype=float))
    assert m["cagr"] is None and m["volatility"] is None


# ------------------------------------------------------------------ goal maths


def test_accumulation_matches_monthly_closed_form() -> None:
    path = gp.accumulation_path(0.0, 12000.0, 1, 0.0)
    assert path[-1] == pytest.approx(12000.0)
    rm = gp.monthly_rate(0.06)
    end = gp.accumulation_path(0.0, 12000.0, 10, 0.06)[-1]
    fv = (1000.0 * ((1 + rm) ** 120 - 1) / rm)
    assert end == pytest.approx(fv, rel=1e-9)


def test_required_monthly_reaches_target_exactly() -> None:
    req = gp.required_monthly_contribution(500000.0, 20000.0, 15, 0.05)
    rm = gp.monthly_rate(0.05)
    fv = 20000.0 * (1 + rm) ** 180 + req * ((1 + rm) ** 180 - 1) / rm
    assert fv == pytest.approx(500000.0, rel=1e-9)


def test_required_monthly_is_zero_when_already_funded() -> None:
    assert gp.required_monthly_contribution(10000.0, 900000.0, 5, 0.04) == 0.0


def test_goal_plan_inflates_a_real_target() -> None:
    plan = gp.goal_plan(target=100000.0, years=10, current=0.0, annual_return=0.05, inflation=0.03, target_is_real=True)
    assert plan["target_nominal"] == pytest.approx(100000.0 * 1.03 ** 10)
    assert plan["required_monthly"] > 0
    assert 0.0 <= plan["funded_ratio_no_new_saving"] <= 1.0


def test_withdrawal_depletes_when_draw_exceeds_return() -> None:
    res = gp.withdrawal_path(100000.0, 30, 0.0, 20000.0, 0.0)
    assert res["success"] is False
    assert res["depleted_year"] == 5


def test_withdrawal_sustainable_at_zero_inflation_and_return_equal_draw() -> None:
    res = gp.withdrawal_path(100000.0, 20, 0.05, 5000.0, 0.0)
    assert res["success"] is True and res["depleted_year"] is None


def test_monte_carlo_is_seed_stable_and_labelled_inputs_bounded() -> None:
    kwargs: dict[str, Any] = dict(
        trials=400, current_savings=100000.0, annual_contribution=10000.0, contribution_growth=0.02,
        years_to_retire=20, years_in_retirement=25, withdrawal_rate=0.04, mean_return=0.05,
        volatility=0.12, inflation=0.025,
    )
    a = gp.monte_carlo(seed=7, **kwargs)
    b = gp.monte_carlo(seed=7, **kwargs)
    c = gp.monte_carlo(seed=8, **kwargs)
    assert a["success_probability"] == b["success_probability"]
    assert a["terminal_nominal"] == b["terminal_nominal"]
    assert a["terminal_nominal"] != c["terminal_nominal"]
    assert 0.0 <= a["success_probability"] <= 1.0
    assert a["bands"][0]["p50"] == pytest.approx(100000.0)


def test_monte_carlo_zero_volatility_matches_deterministic_median() -> None:
    res = gp.monte_carlo(
        seed=1, trials=50, current_savings=100000.0, annual_contribution=0.0, contribution_growth=0.0,
        years_to_retire=10, years_in_retirement=0, withdrawal_rate=0.0, mean_return=0.05,
        volatility=0.0, inflation=0.0,
    )
    # Annual steps in the simulation: zero volatility reproduces the annual compounding of the mean.
    assert res["terminal_nominal"]["p50"] == pytest.approx(100000.0 * 1.05 ** 10, rel=1e-9)
    assert res["terminal_nominal"]["p10"] == pytest.approx(res["terminal_nominal"]["p90"])


def test_historical_assumptions_need_three_years() -> None:
    assert gp.historical_assumptions([0.1, 0.2])["cagr"] is None
    h = gp.historical_assumptions([0.10, -0.05, 0.20])
    assert h["cagr"] == pytest.approx((1.10 * 0.95 * 1.20) ** (1 / 3) - 1)
    assert h["volatility"] is not None


# ------------------------------------------------------------------ handlers


@dataclass
class _Ref:
    market_cap: float | None
    shares_float: float | None


class _FakeYF:
    def __init__(self, closes: dict[str, pd.Series], refs: dict[str, _Ref] | None = None, fail: set[str] = frozenset()):
        self.closes = closes
        self.refs = refs or {}
        self.fail = fail

    async def fetch(self, request: Any) -> Any:
        from showme.engine.core.base_data_source import DataKind

        sym = request.instrument.symbol
        if request.kind == DataKind.REFDATA:
            return self.refs.get(sym, _Ref(None, None))
        if sym in self.fail or sym not in self.closes:
            raise RuntimeError(f"no data for {sym}")
        s = self.closes[sym]
        return pd.DataFrame({"close": s.to_numpy()}, index=s.index)


def _run(fn: Any, yf: Any, **params: Any) -> Any:
    fn.deps = FunctionDeps(yfinance=yf)
    return asyncio.run(fn.execute(**params))


def _series_for(names: tuple[str, ...], n: int = 800) -> dict[str, pd.Series]:
    px = _prices(n=n, seed=21, names=names)
    return {k: px[k] for k in names}


def test_cidx_handler_builds_index_and_reports_constituents() -> None:
    closes = _series_for(("AAA", "BBB", "SPY"))
    res = _run(cidx_fn.CIDXFunction(), _FakeYF(closes), symbols="AAA, BBB", method="equal",
               rebalance="quarterly", benchmark="SPY", years=3)
    assert res.data["status"] == "ok"
    assert res.data["level"][0]["value"] == pytest.approx(100.0)
    assert res.data["benchmark_level"] is not None
    assert {c["symbol"] for c in res.data["constituents"]} == {"AAA", "BBB"}
    assert res.data["metrics"]["total_return"] is not None


def test_cidx_handler_rejects_single_symbol_and_bad_method() -> None:
    yf = _FakeYF(_series_for(("AAA", "BBB")))
    assert _run(cidx_fn.CIDXFunction(), yf, symbols="AAA", method="equal").data["status"] == "input_error"
    assert _run(cidx_fn.CIDXFunction(), yf, symbols="AAA,BBB", method="nope").data["status"] == "input_error"


def test_cidx_handler_without_adapter_says_provider_unavailable() -> None:
    res = _run(cidx_fn.CIDXFunction(), None, symbols="AAA,BBB", method="equal")
    assert res.data["status"] == "provider_unavailable"


def test_cidx_handler_names_the_missing_constituent() -> None:
    yf = _FakeYF(_series_for(("AAA", "SPY")))
    res = _run(cidx_fn.CIDXFunction(), yf, symbols="AAA,ZZZ", method="equal")
    assert res.data["status"] == "provider_unavailable"
    assert "ZZZ" in res.data["reason"]


def test_cidx_market_cap_without_refdata_is_method_unavailable() -> None:
    yf = _FakeYF(_series_for(("AAA", "BBB", "SPY")), refs={})
    res = _run(cidx_fn.CIDXFunction(), yf, symbols="AAA,BBB", method="market_cap")
    assert res.data["status"] == "method_unavailable"
    assert res.data["level"] == []


def test_cidx_market_cap_with_refdata_is_ok_and_warns_about_snapshot() -> None:
    refs = {"AAA": _Ref(1e9, 1e8), "BBB": _Ref(3e9, 1e8)}
    yf = _FakeYF(_series_for(("AAA", "BBB", "SPY")), refs=refs)
    res = _run(cidx_fn.CIDXFunction(), yf, symbols="AAA,BBB", method="market_cap", rebalance="annual")
    assert res.data["status"] == "ok"
    assert any("snapshot" in w for w in res.data["warnings"])
    weights = {c["symbol"]: c["weight"] for c in res.data["constituents"]}
    assert weights["BBB"] > weights["AAA"]


def test_cidx_fundamental_without_values_reports_unavailable() -> None:
    res = _run(cidx_fn.CIDXFunction(), _FakeYF(_series_for(("AAA", "BBB", "SPY"))), symbols="AAA,BBB", method="fundamental")
    assert res.data["status"] == "method_unavailable"


def test_goal_handler_manual_run_states_assumptions() -> None:
    res = _run(goal_fn.GOALFunction(), None, current_age=40, retire_age=65, end_age=90, mc_trials=200)
    assert res.data["status"] == "ok"
    sources = {a["name"]: a["source"] for a in res.data["assumptions"]}
    assert sources["Expected return"] == "manual input"
    assert 0.0 <= res.data["monte_carlo"]["success_probability"] <= 1.0
    assert res.data["monte_carlo"]["label"].startswith("Seeded simulation")


def test_goal_handler_rejects_bad_ages() -> None:
    res = _run(goal_fn.GOALFunction(), None, current_age=70, retire_age=60)
    assert res.data["status"] == "input_error"


def test_goal_historical_without_provider_falls_back_and_says_so() -> None:
    res = _run(goal_fn.GOALFunction(), None, return_source="historical", mc_trials=100)
    assert res.data["status"] == "ok"
    assert any("manual assumptions used" in w for w in res.data["warnings"])
    assert all("historical unavailable" in a["source"] for a in res.data["assumptions"][:2])


def test_goal_historical_uses_proxy_history_when_available() -> None:
    idx = pd.bdate_range("2014-01-01", "2025-06-30")
    rng = np.random.default_rng(2)
    close = pd.Series(100 * np.exp(np.cumsum(rng.normal(0.0004, 0.01, len(idx)))), index=idx)
    yf = _FakeYF({"SPY": close})
    res = _run(goal_fn.GOALFunction(), yf, return_source="historical", mc_trials=100)
    assert res.data["status"] == "ok"
    assert "SPY" in next(a["source"] for a in res.data["assumptions"] if a["name"] == "Expected return")
