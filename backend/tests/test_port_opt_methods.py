"""PORT_OPT additional methods: HRP, inverse-vol, max-diversification, equal weight,
CVaR, buy-and-hold backtest and discrete whole-share allocation.

Solver math is checked on closed-form cases. PORT_OPT is exercised end to end
through an offline yfinance fake (no network).
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.services import optimizer as mv
from showme.engine.services import optimizer_methods as om


def test_port_opt_is_still_registered():
    import showme.engine.functions.portfolio.port_opt  # noqa: F401

    assert FunctionRegistry.get("PORT_OPT") is not None


def test_hrp_on_uncorrelated_assets_is_inverse_variance():
    variances = np.array([0.01, 0.04, 0.09])
    cov = np.diag(variances)
    weights = om.hrp_weights(cov)
    expected = (1.0 / variances) / np.sum(1.0 / variances)
    assert weights.sum() == pytest.approx(1.0)
    assert np.all(weights >= 0)
    assert weights == pytest.approx(expected, abs=1e-9)


def test_hrp_groups_correlated_assets_and_splits_risk_across_clusters():
    # Two near-duplicate pairs: HRP should give each cluster about half the capital.
    base = np.array([[1.0, 0.98, 0.02, 0.0],
                     [0.98, 1.0, 0.0, 0.02],
                     [0.02, 0.0, 1.0, 0.97],
                     [0.0, 0.02, 0.97, 1.0]]) * 0.04
    weights = om.hrp_weights(base)
    assert weights.sum() == pytest.approx(1.0)
    assert weights[0] + weights[1] == pytest.approx(0.5, abs=0.05)


def test_inverse_volatility_and_equal_weight_closed_forms():
    rng = np.random.default_rng(5)
    returns = pd.DataFrame(rng.normal(0, [0.01, 0.02, 0.04], size=(300, 3)), columns=["A", "B", "C"])
    cov = returns.cov().to_numpy() * 252
    inv = om.inverse_volatility_allocation(returns, cov, 0.0)
    sigma = np.sqrt(np.diag(cov))
    assert inv.weights == pytest.approx((1 / sigma) / np.sum(1 / sigma))
    eq = om.equal_weight_allocation(returns, cov, 0.0)
    assert eq.weights == pytest.approx(np.full(3, 1 / 3))


def test_max_diversification_on_diagonal_cov_matches_inverse_volatility():
    sigma = np.array([0.1, 0.2, 0.4])
    cov = np.diag(sigma ** 2)
    rng = np.random.default_rng(2)
    returns = pd.DataFrame(rng.normal(size=(200, 3)) * sigma, columns=list("ABC"))
    alloc = om.max_diversification_allocation(returns, cov, 0.0)
    expected = (1 / sigma) / np.sum(1 / sigma)
    assert alloc.weights == pytest.approx(expected, abs=1e-4)
    assert alloc.extra["diversification_ratio"] > 1.0


def test_cvar_allocation_never_worse_than_equal_weight_and_is_long_only():
    rng = np.random.default_rng(9)
    raw = rng.standard_t(df=4, size=(500, 4)) * np.array([0.01, 0.015, 0.02, 0.008])
    returns = pd.DataFrame(raw, columns=["A", "B", "C", "D"])
    cov = returns.cov().to_numpy() * 252
    alloc = om.cvar_allocation(returns, cov, 0.0, alpha=0.05, iterations=800)
    assert alloc.weights.sum() == pytest.approx(1.0)
    assert np.all(alloc.weights >= -1e-12)
    assert alloc.extra["cvar_1d"] <= alloc.extra["equal_weight_cvar_1d"] + 1e-12
    # Default solver is the exact Rockafellar-Uryasev LP (was the projected subgradient before this package).
    assert alloc.extra["method"].startswith("rockafellar_uryasev_lp")


def test_cvar_rejects_invalid_tail_level():
    returns = pd.DataFrame(np.zeros((20, 2)), columns=["A", "B"])
    with pytest.raises(ValueError):
        om.cvar_allocation(returns, np.eye(2), 0.0, alpha=0.6)


def test_buy_and_hold_on_single_asset_equals_asset_growth():
    dates = pd.bdate_range("2025-01-01", periods=5)
    returns = pd.DataFrame({"A": [0.01, -0.02, 0.03, 0.0, 0.01]}, index=dates)
    run = om.buy_and_hold_backtest(returns, {"A": 1.0})
    assert run["status"] == "ok"
    final = run["series"][-1]["value"]
    assert final == pytest.approx(100.0 * np.prod(1 + returns["A"].to_numpy()))
    assert run["stats"]["max_drawdown"] <= 0.0


def test_buy_and_hold_reports_one_off_turnover_from_current_book():
    dates = pd.bdate_range("2025-01-01", periods=4)
    returns = pd.DataFrame({"A": [0.01] * 4, "B": [0.0] * 4}, index=dates)
    run = om.buy_and_hold_backtest(returns, {"A": 1.0, "B": 0.0}, current_weights={"A": 0.5, "B": 0.5})
    assert run["stats"]["initial_turnover"] == pytest.approx(0.5)


def test_buy_and_hold_without_overlap_is_no_overlap_not_zeros():
    returns = pd.DataFrame({"A": [0.01]}, index=pd.bdate_range("2025-01-01", periods=1))
    run = om.buy_and_hold_backtest(returns, {"Z": 1.0})
    assert run["status"] == "no_overlap" and run["series"] == []


def test_discrete_allocation_accounts_for_every_dollar():
    weights = {"A": 0.5, "B": 0.3, "C": 0.2}
    prices = {"A": 123.45, "B": 67.89, "C": 250.0}
    result = om.discrete_allocation(weights, prices, 10_000.0)
    spent = sum(result["shares"][s] * prices[s] for s in weights)
    assert spent + result["leftover_cash"] == pytest.approx(10_000.0)
    assert result["leftover_cash"] >= 0.0
    assert all(isinstance(v, int) and v >= 0 for v in result["shares"].values())
    for row in result["rows"]:
        assert -prices[row["symbol"]] < row["rounding_error"] < prices[row["symbol"]] + 1e-6


def test_discrete_allocation_reports_missing_prices():
    result = om.discrete_allocation({"A": 0.5, "B": 0.5}, {"A": 10.0}, 1000.0)
    assert result["missing_price"] == ["B"]
    assert result["shares"]["A"] >= 1


def test_discrete_allocation_rejects_non_positive_capital():
    with pytest.raises(ValueError):
        om.discrete_allocation({"A": 1.0}, {"A": 1.0}, 0.0)


# --------------------------------------------------- PORT_OPT end to end ---


class _FakeYFinance:
    def __init__(self, names, n_days=600):
        rng = np.random.default_rng(21)
        end = datetime(2026, 10, 30, tzinfo=timezone.utc)
        dates = pd.bdate_range(end=end.date(), periods=n_days)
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


def test_port_opt_methods_mode_returns_every_new_method_with_sum_one_weights():
    result = _port(mode="methods", risk_model="ledoit_wolf", risk_free=0.0)
    data = result.data
    for name in ("hrp", "inverse_vol", "max_diversification", "equal_weight", "cvar"):
        assert name in data, name
        weights = data[name]["weights"]
        assert set(weights) == set(_NAMES)
        assert sum(weights.values()) == pytest.approx(1.0, abs=1e-9)
        assert min(weights.values()) >= -1e-12
    assert data["covariance_model"] == "ledoit_wolf"
    assert any(row["mode"] == "hrp" for row in data["rows"])
    assert "risk_model" not in data["unapplied_inputs"]


def test_ledoit_wolf_is_reported_as_unapplied_for_legacy_modes():
    result = _port(mode="max_sharpe", risk_model="ledoit_wolf")
    assert "risk_model" in result.data["unapplied_inputs"]


def test_backtest_compares_current_book_with_every_optimal_weight_set():
    result = _port(mode="methods", backtest=True, current_weights={"SPY": 0.6, "TLT": 0.4})
    bt = result.data["backtest"]
    assert bt["status"] == "ok"
    labels = [c["id"] for c in bt["curves"]]
    assert labels[0] == "current"
    assert {"hrp", "inverse_vol", "cvar"} <= set(labels)
    for curve in bt["curves"]:
        assert curve["values"][0]["value"] == pytest.approx(100.0, abs=1e-6)
    current_stats = bt["stats"][0]
    assert current_stats["initial_turnover"] is None


def test_backtest_without_current_weights_labels_equal_weight_default():
    result = _port(mode="equal_weight", backtest=True)
    assert "equal-weight default" in result.data["backtest"]["current_source"]


def test_discrete_allocation_section_uses_latest_prices_and_leftover_cash():
    result = _port(mode="methods", allocation={"capital": 25_000, "section": "inverse_vol"})
    alloc = result.data["allocation"]
    assert alloc["status"] == "ok"
    assert alloc["section"] == "inverse_vol"
    spent = sum(row["shares"] * row["price"] for row in alloc["rows"])
    assert spent + alloc["leftover_cash"] == pytest.approx(25_000.0, abs=1e-6)


def test_allocation_for_a_section_that_was_not_computed_is_an_input_error():
    result = _port(mode="hrp", allocation={"capital": 1000, "section": "max_sharpe"})
    assert result.data["allocation"]["status"] == "input_error"


def test_cvar_alpha_out_of_range_is_an_input_error():
    result = _port(mode="cvar", cvar_alpha=0.9)
    assert result.data["status"] == "input_error"


def test_cvar_scores_only_complete_days_and_never_returns_nan_weights():
    rng = np.random.default_rng(5)
    raw = rng.normal(0.0005, 0.01, size=(300, 3))
    returns = pd.DataFrame(raw, columns=["A", "B", "C"])
    # A has no return on every seventh day (a gap in its history), so a pairwise frame has NaN cells.
    returns.iloc[::7, 0] = np.nan
    cov = returns.cov().to_numpy() * 252
    alloc = om.cvar_allocation(returns, cov, 0.0, alpha=0.05, iterations=300)
    assert np.isfinite(alloc.weights).all()
    assert alloc.weights.sum() == pytest.approx(1.0)
    assert alloc.extra["scenarios"] == len(returns.dropna())
    assert np.isfinite(alloc.extra["cvar_1d"])


def test_cvar_with_fewer_than_two_complete_days_is_an_error_not_nan():
    returns = pd.DataFrame({"A": [0.01, np.nan], "B": [np.nan, 0.02]})
    with pytest.raises(ValueError, match="at least two days"):
        om.cvar_allocation(returns, np.eye(2) * 0.04, 0.0)


def test_port_opt_summary_states_the_as_of_date_of_its_returns():
    # The methods panel prints this as its as-of; a missing date would show a dash on every run.
    result = _port(mode="methods", risk_model="ledoit_wolf", risk_free=0.0)
    assert result.data["summary"]["as_of"] == "2026-10-30"


# ------------------------------------- exact CVaR LP, decay and sample size ---


def _fixed_returns(seed: int = 9, n: int = 252, k: int = 4) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    sig = np.array([0.01, 0.015, 0.02, 0.03])[:k]
    drift = np.array([0.0004, 0.0003, 0.0005, 0.0002])[:k]
    raw = rng.standard_t(df=5, size=(n, k)) * sig + drift
    return pd.DataFrame(raw, columns=list("ABCD")[:k])


def test_cvar_lp_is_certified_and_agrees_with_the_subgradient_cross_check():
    returns = _fixed_returns()
    cov = returns.cov().to_numpy() * 252
    lp = om.cvar_allocation(returns, cov, 0.0, alpha=0.05)
    sg = om.cvar_allocation(returns, cov, 0.0, alpha=0.05, solver="subgradient", iterations=3000)
    assert lp.extra["method"].startswith("rockafellar_uryasev_lp")
    assert lp.extra["lp_status"] == "optimal"
    assert lp.extra["lp_relative_gap"] < 1e-7
    assert lp.converged is True
    # The exact LP is never worse than the subgradient cross-check (float noise only).
    assert lp.extra["cvar_1d"] <= sg.extra["cvar_1d"] + 1e-9
    assert lp.extra["cvar_1d"] == pytest.approx(sg.extra["cvar_1d"], rel=0.01)
    assert np.max(np.abs(lp.weights - sg.weights)) < 0.02
    assert sg.extra["solver"] == "subgradient"


def test_cvar_lp_objective_is_the_rockafellar_uryasev_value_of_its_weights():
    returns = _fixed_returns(seed=3)
    cov = returns.cov().to_numpy() * 252
    lp = om.cvar_allocation(returns, cov, 0.0, alpha=0.1)
    losses = -(returns.to_numpy() @ lp.weights)
    _, cvar = om.rockafellar_uryasev_cvar(losses, 0.1)
    assert lp.extra["cvar_1d"] == pytest.approx(cvar, abs=1e-12)
    assert lp.extra["lp_objective_1d"] == pytest.approx(cvar, abs=1e-6)


def test_rockafellar_uryasev_equals_the_tail_mean_when_alpha_times_t_is_whole():
    losses = np.random.default_rng(1).normal(size=200)
    _, cvar = om.rockafellar_uryasev_cvar(losses, 0.05)
    assert cvar == pytest.approx(np.sort(losses)[-10:].mean(), abs=1e-12)


def test_cvar_lp_runs_on_decayed_scenario_weights_and_reports_them():
    returns = _fixed_returns(seed=11, n=300)
    cov = returns.cov().to_numpy() * 252
    alloc = om.cvar_allocation(returns, cov, 0.0, alpha=0.05, decay_half_life=60)
    assert alloc.extra["lp_status"] == "optimal"
    assert alloc.extra["decay_half_life"] == 60
    assert alloc.extra["effective_scenarios"] < 300
    assert alloc.weights.sum() == pytest.approx(1.0)


def test_cvar_rejects_an_unknown_solver_name():
    with pytest.raises(ValueError):
        om.cvar_allocation(_fixed_returns(), np.eye(4), 0.0, solver="simplex")


def test_decay_weights_are_normalised_ordered_and_halve_every_half_life():
    p = om.decay_scenario_weights(300, 60)
    assert p.sum() == pytest.approx(1.0)
    assert np.all(np.diff(p) > 0)
    assert p[-1] / p[-61] == pytest.approx(2.0)
    assert np.allclose(om.decay_scenario_weights(10, None), 0.1)


def test_decay_rejects_a_non_positive_half_life():
    with pytest.raises(ValueError):
        om.decay_scenario_weights(10, 0.0)
    with pytest.raises(ValueError):
        om.decay_scenario_weights(10, -3.0)


def test_effective_scenarios_shrink_under_fast_decay():
    assert om.effective_scenarios(om.decay_scenario_weights(252, None)) == pytest.approx(252.0)
    assert om.effective_scenarios(om.decay_scenario_weights(252, 20)) < 126.0


def test_decayed_covariance_tracks_recent_volatility():
    rng = np.random.default_rng(4)
    calm = rng.normal(0.0, 0.005, size=(200, 1))
    wild = rng.normal(0.0, 0.03, size=(100, 1))
    returns = pd.DataFrame(np.vstack([calm, wild]), columns=["A"])
    plain_annual = float(returns.cov().to_numpy()[0, 0]) * 252.0
    _, cov, _ = om._scenario_inputs(returns, np.zeros((1, 1)), 30)
    assert cov[0, 0] > plain_annual


def test_hrp_with_decay_changes_the_weights_and_reports_its_estimator():
    returns = _fixed_returns(seed=5, n=300)
    cov = returns.cov().to_numpy() * 252
    plain = om.hrp_allocation(returns, cov, 0.0)
    decayed = om.hrp_allocation(returns, cov, 0.0, decay_half_life=30)
    assert decayed.extra["decay_half_life"] == 30
    assert decayed.extra["effective_scenarios"] < 300
    assert decayed.extra["covariance_estimator"] == "decay_weighted_sample"
    assert decayed.weights.sum() == pytest.approx(1.0)
    assert not np.allclose(plain.weights, decayed.weights)


def test_risk_contributions_sum_to_one_and_follow_the_covariance():
    cov = np.diag([0.04, 0.01])
    rc = om.risk_contributions(np.array([0.5, 0.5]), cov)
    assert rc.sum() == pytest.approx(1.0)
    assert rc[0] > rc[1]


def test_port_opt_warns_when_fewer_than_252_bars_are_used():
    from showme.engine.functions.portfolio.port_opt import PortOptFunction

    fn = PortOptFunction(deps=FunctionDeps(yfinance=_FakeYFinance(_NAMES, n_days=180)))
    result = asyncio.run(fn.execute(symbols=_NAMES, live=True, days=756, mode="hrp", risk_free=0.0))
    assert result.data["sample_size"]["sufficient"] is False
    assert result.data["sample_size"]["samples"] < 252
    assert any("fewer than 252" in w for w in result.warnings)


def test_port_opt_has_no_sample_warning_with_a_full_year_of_returns():
    result = _port(mode="hrp", risk_free=0.0)
    assert result.data["sample_size"]["sufficient"] is True
    assert not any("fewer than 252" in w for w in result.warnings)


def test_port_opt_applies_decay_to_the_method_sections():
    result = _port(mode="hrp", decay_half_life=60, risk_free=0.0)
    assert result.data["hrp"]["decay_half_life"] == 60
    assert result.data["covariance_model"] == "decay_weighted_sample"
    assert result.data["sample_size"]["effective_scenarios"] > 0
    assert "decay_half_life" not in result.data["unapplied_inputs"]


def test_port_opt_applies_decay_to_the_markowitz_modes():
    plain = _port(mode="all", risk_free=0.0)
    decayed = _port(mode="all", decay_half_life=60, risk_free=0.0)
    assert "decay_half_life" not in decayed.data["unapplied_inputs"]
    for section in ("max_sharpe", "min_volatility", "risk_parity"):
        assert decayed.data[section]["decay_half_life"] == 60, section
        assert decayed.data[section]["covariance_estimator"] == "decay_weighted_sample", section
        assert sum(decayed.data[section]["weights"].values()) == pytest.approx(1.0, abs=1e-6), section
    assert decayed.data["min_volatility"]["weights"] != plain.data["min_volatility"]["weights"]
    rc = decayed.data["min_volatility"]["risk_contribution"]
    assert sum(rc.values()) == pytest.approx(1.0, abs=1e-9)


def test_markowitz_solvers_accept_decayed_moments_and_default_to_sample_estimates():
    returns = _fixed_returns(seed=9, n=300)
    cov_plain = returns.cov().to_numpy()
    mu_plain = returns.mean().to_numpy()
    mu_a, cov_a, _ = om._scenario_inputs(returns, cov_plain * 252, 40)
    moments = (mu_a / 252.0, cov_a / 252.0)
    default = mv.min_volatility(returns, risk_free=0.0)
    explicit = mv.min_volatility(returns, risk_free=0.0, moments=(mu_plain, cov_plain))
    assert explicit.weights == pytest.approx(default.weights)
    decayed = mv.min_volatility(returns, risk_free=0.0, moments=moments)
    assert decayed.volatility != pytest.approx(default.volatility)
    frontier = mv.efficient_frontier(returns, points=5, risk_free=0.0, moments=moments)
    assert frontier and all(sum(p.weights.values()) == pytest.approx(1.0, abs=1e-6) for p in frontier)


def test_markowitz_moments_with_the_wrong_shape_are_rejected():
    returns = _fixed_returns(seed=9, n=50)
    with pytest.raises(ValueError, match="moments must match"):
        mv.risk_parity(returns, moments=(np.zeros(2), np.eye(2)))


def test_port_opt_rejects_a_non_positive_decay_half_life():
    result = _port(mode="hrp", decay_half_life=-5)
    assert result.data["status"] == "input_error"


def test_port_opt_reports_risk_contributions_that_sum_to_one_per_method():
    result = _port(mode="methods", risk_model="ledoit_wolf", risk_free=0.0)
    for name in ("hrp", "cvar", "equal_weight"):
        rc = result.data[name]["risk_contribution"]
        assert set(rc) == set(_NAMES), name
        assert sum(rc.values()) == pytest.approx(1.0, abs=1e-9), name


def test_cvar_lp_reaches_optimal_on_three_years_of_daily_returns_where_it_used_to_stall():
    # Regression: 756 days x 10 assets at alpha 0.05 stalled the old interior point at
    # ~2e-7 relative gap, so the exact LP was silently replaced by the subgradient.
    rng = np.random.default_rng(7)
    rng.normal(0.0004, 0.01, size=(252, 5))  # same stream position as the original repro
    raw = rng.normal(0.0004, 0.01, size=(756, 10)) * np.linspace(0.6, 1.6, 10)
    returns = pd.DataFrame(raw, columns=[f"A{i}" for i in range(10)])
    cov = returns.cov().to_numpy() * 252
    lp = om.cvar_allocation(returns, cov, 0.0, alpha=0.05)
    sg = om.cvar_allocation(returns, cov, 0.0, alpha=0.05, solver="subgradient", iterations=3000)
    assert lp.extra["lp_status"] == "optimal"
    assert lp.extra["method"].startswith("rockafellar_uryasev_lp")
    assert lp.extra["lp_iterations"] <= 120
    assert lp.extra["lp_relative_gap"] < 1e-7
    assert lp.converged is True
    assert lp.extra["cvar_1d"] <= sg.extra["cvar_1d"] * (1.0 + 1e-4)


def test_cvar_falls_back_to_the_subgradient_when_the_interior_point_stalls(monkeypatch):
    returns = _fixed_returns()
    cov = returns.cov().to_numpy() * 252
    real_solver = om._lp_interior_point

    def stalled(c, A, b, **kwargs):
        x, info = real_solver(c, A, b, **kwargs)
        return x, {**info, "status": "stalled"}

    monkeypatch.setattr(om, "_lp_interior_point", stalled)
    alloc = om.cvar_allocation(returns, cov, 0.0, alpha=0.05, iterations=50)
    assert alloc.extra["method"] == "projected_subgradient_rockafellar_uryasev_fallback"
    assert alloc.extra["solver"] == "subgradient"
    assert alloc.extra["lp_status"] == "stalled"
    assert alloc.converged is False
    # The iteration count belongs to the solver that produced the weights, not the LP.
    assert 0 < alloc.iterations <= 50
    assert alloc.extra["lp_iterations"] > 0
    assert alloc.weights.sum() == pytest.approx(1.0)


def test_decay_on_a_shrinkage_covariance_warns_that_the_shrinkage_is_replaced():
    result = _port(mode="hrp", decay_half_life=60, risk_model="ledoit_wolf", risk_free=0.0)
    assert result.data["covariance_model"] == "decay_weighted_sample"
    assert any("replaces the ledoit_wolf covariance" in w for w in result.warnings)


def test_decay_input_help_text_matches_the_behaviour_it_describes():
    # The help text once said Markowitz modes ignore decay; they apply it since wave 4 review.
    from showme.manifest.seeds.port_opt_seed import port_opt

    spec = next(i for i in port_opt.inputs if i.name == "decay_half_life")
    assert "do not apply" not in spec.description
    assert "Markowitz" in spec.description


def test_max_sharpe_alone_labels_the_decayed_covariance_it_used():
    decayed = _port(mode="max_sharpe", decay_half_life=60, risk_free=0.0)
    plain = _port(mode="max_sharpe", risk_free=0.0)
    assert decayed.data["covariance_model"] == "decay_weighted_sample"
    assert decayed.data["summary"]["covariance_model"] == "decay_weighted_sample"
    # Without decay the sample covariance stays the unlabelled default, as before.
    assert "covariance_model" not in plain.data


def test_max_sharpe_risk_contributions_use_the_decayed_covariance():
    from showme.engine.functions.portfolio.return_series import close_to_daily_returns

    decayed = _port(mode="max_sharpe", decay_half_life=60, risk_free=0.0)
    section = decayed.data["max_sharpe"]
    names = list(section["weights"])
    w = np.array([section["weights"][n] for n in names])
    fake = _FakeYFinance(_NAMES)
    rets = pd.concat(
        {
            n: close_to_daily_returns(pd.DataFrame({"close": fake._closes[n].to_numpy()}, index=fake._closes[n].index))
            for n in names
        },
        axis=1,
    )
    _mu, cov_a, _p = om._scenario_inputs(rets, rets.cov().to_numpy() * 252.0, 60)
    expected = om.risk_contributions(w, cov_a)
    got = np.array([section["risk_contribution"][n] for n in names])
    assert got == pytest.approx(expected, abs=1e-6)
    assert got.sum() == pytest.approx(1.0, abs=1e-9)
