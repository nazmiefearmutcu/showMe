"""EVALRPT evaluation report: registration, pure section math, skipped-section honesty and the handler.

Provider calls go through QLAB's RUNTIME hook; nothing hits the network.
"""

from __future__ import annotations

import asyncio
import importlib
import pkgutil

import numpy as np
import pandas as pd
import pytest

import showme.manifest.seeds as seeds_pkg
from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.quant import evalrpt, qlab
from showme.engine.services import eval_report as er
from showme.manifest import registry as manifest_registry


def _load_seeds() -> None:
    for mod in pkgutil.iter_modules(seeds_pkg.__path__):
        importlib.import_module(f"{seeds_pkg.__name__}.{mod.name}")


def _ohlcv(seed: int, n: int = 120) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    idx = pd.date_range("2024-01-01", periods=n, freq="D")
    close = 100 * np.exp(np.cumsum(rng.normal(0.0004, 0.012, n)))
    return pd.DataFrame(
        {"open": close, "high": close * 1.01, "low": close * 0.99, "close": close, "volume": 1000.0},
        index=idx,
    )


@pytest.fixture(autouse=True)
def _reset_runtime():
    qlab.RUNTIME.ohlcv = None
    yield
    qlab.RUNTIME.ohlcv = None


def _run(**params):
    cls = FunctionRegistry.get("EVALRPT")
    return asyncio.run(cls().execute(**params)).data


# ---------- registration and catalogue honesty ----------

def test_handler_is_registered_under_its_code():
    assert FunctionRegistry.get("EVALRPT") is evalrpt.EVALRPTFunction


def test_handler_declares_a_one_line_description():
    assert evalrpt.EVALRPTFunction.description
    assert "\n" not in evalrpt.EVALRPTFunction.description


def test_manifest_seeded_and_every_declared_input_is_read_by_handler():
    _load_seeds()
    assert "EVALRPT" in manifest_registry.REGISTRY
    manifest = manifest_registry.REGISTRY.get("EVALRPT")
    source = open(evalrpt.__file__, encoding="utf-8").read()
    for spec in manifest.inputs:
        assert f'"{spec.name}"' in source, f"dead control: {spec.name}"


# ---------- pure section math ----------

def _perfect_panel(dates: int = 30, names: int = 8, seed: int = 3):
    rng = np.random.default_rng(seed)
    idx = pd.date_range("2025-01-01", periods=dates, freq="D")
    cols = [f"S{i}" for i in range(names)]
    fwd = pd.DataFrame(rng.normal(0, 0.02, (dates, names)), index=idx, columns=cols)
    scores = fwd.copy()  # a factor that ranks the realised return exactly
    return scores, fwd


def test_per_date_ic_is_one_for_a_perfect_ranking():
    scores, fwd = _perfect_panel()
    ic = er.per_date_ic(scores, fwd)
    assert len(ic) == 30
    assert np.allclose(ic.to_numpy(), 1.0)


def test_ic_section_reports_mean_with_method_and_n():
    scores, fwd = _perfect_panel()
    section = er.ic_section(er.per_date_ic(scores, fwd))
    assert section["status"] == "ok"
    mean_ic = next(m for m in section["metrics"] if m["name"] == "mean_ic")
    assert mean_ic["value"] == pytest.approx(1.0)
    assert mean_ic["n"] == 30
    assert mean_ic["method"]
    assert mean_ic["ci95"] == [pytest.approx(1.0), pytest.approx(1.0)]


def test_ic_section_is_skipped_with_a_reason_when_too_few_dates():
    scores, fwd = _perfect_panel(dates=3)
    section = er.ic_section(er.per_date_ic(scores, fwd))
    assert section["status"] == "skipped"
    assert "dates" in section["reason"]


def test_quantile_spread_is_positive_for_a_perfect_factor_and_buckets_are_monotone():
    scores, fwd = _perfect_panel()
    section = er.quantile_section(scores, fwd, q=5)
    assert section["status"] == "ok"
    spread = next(m for m in section["metrics"] if m["name"] == "quantile_spread")
    assert spread["value"] > 0
    values = [row["value"] for row in section["series"]]
    assert values == sorted(values)
    assert section["series"][0]["label"].startswith("Q1")
    assert section["series"][-1]["label"].startswith("Q5")


def test_risk_section_skips_when_fewer_than_thirty_return_bars():
    scores, fwd = _perfect_panel(dates=20)
    close = (1.0 + fwd).cumprod()
    section = er.risk_section(scores, close, q=5, cost_bps=10)
    assert section["status"] == "skipped"
    assert "return bars" in section["reason"]


def test_risk_section_reports_drawdown_var_and_cvar_with_n():
    rng = np.random.default_rng(11)
    idx = pd.date_range("2025-01-01", periods=80, freq="D")
    cols = [f"S{i}" for i in range(8)]
    rets = rng.normal(0.0005, 0.02, (80, 8))
    close = pd.DataFrame(100 * np.exp(np.cumsum(rets, axis=0)), index=idx, columns=cols)
    scores = close.pct_change().fillna(0.0) + rng.normal(0, 1e-9, (80, 8))
    section = er.risk_section(scores, close, q=5, cost_bps=10)
    assert section["status"] == "ok"
    by_name = {m["name"]: m for m in section["metrics"]}
    assert by_name["max_drawdown"]["value"] <= 0
    assert by_name["var95"]["value"] is not None
    assert by_name["cvar95"]["value"] >= by_name["var95"]["value"]
    assert by_name["max_drawdown"]["n"] == by_name["var95"]["n"] > 0
    assert by_name["max_drawdown"]["method"]
    assert section["series"][0]["equity"] is not None


def test_costs_lower_the_net_return_below_the_gross_return():
    rng = np.random.default_rng(5)
    idx = pd.date_range("2025-01-01", periods=90, freq="D")
    cols = [f"S{i}" for i in range(10)]
    close = pd.DataFrame(100 * np.exp(np.cumsum(rng.normal(0, 0.01, (90, 10)), axis=0)), index=idx, columns=cols)
    scores = pd.DataFrame(rng.normal(0, 1, (90, 10)), index=idx, columns=cols)
    costly = er.risk_section(scores, close, q=5, cost_bps=200)
    free = er.risk_section(scores, close, q=5, cost_bps=0)
    net = {m["name"]: m["value"] for m in costly["metrics"]}["total_return_net"]
    net_free = {m["name"]: m["value"] for m in free["metrics"]}["total_return_net"]
    assert net < net_free


def test_oos_section_skips_when_either_side_is_too_short():
    scores, fwd = _perfect_panel(dates=8)
    section = er.oos_section(er.per_date_ic(scores, fwd), oos_fraction=0.3)
    assert section["status"] == "skipped"
    assert "holdout split" in section["reason"]


def test_oos_section_splits_the_date_sequence():
    scores, fwd = _perfect_panel(dates=40)
    section = er.oos_section(er.per_date_ic(scores, fwd), oos_fraction=0.25)
    assert section["status"] == "ok"
    by_name = {m["name"]: m for m in section["metrics"]}
    assert by_name["holdout_mean_ic"]["n"] == 10
    assert by_name["in_sample_mean_ic"]["n"] == 30
    assert section["split_date"]


def test_compose_lists_every_skipped_section_and_never_invents_numbers():
    sections = [
        {"id": "ic", "title": "Rank IC", "status": "skipped", "reason": "too few dates"},
        {"id": "quantiles", "title": "Factor quantiles", "status": "skipped", "reason": "too few dates"},
        {"id": "risk", "title": "Risk", "status": "skipped", "reason": "too few bars"},
        {"id": "oos", "title": "Holdout IC", "status": "skipped", "reason": "too few dates"},
    ]
    report = er.compose_report({"data_source": "yfinance"}, sections)
    assert report["status"] == "empty"
    assert report["sections"] == []
    assert [s["id"] for s in report["skipped"]] == ["ic", "quantiles", "risk", "oos"]
    assert all(s["reason"] for s in report["skipped"])


def test_interval_helper_is_not_used_for_ranking_of_pure_sections():
    # Guard: the composer keeps the caller's section order.
    scores, fwd = _perfect_panel()
    close = (1.0 + fwd).cumprod()
    sections = er.build_sections(scores, close, fwd, quantiles=5, cost_bps=10, oos_fraction=0.3)
    assert [s["id"] for s in sections] == list(er.SECTION_ORDER)


# ---------- handler ----------

def test_handler_builds_the_bundle_from_provider_bars_with_cover_and_sections():
    async def _fetch(symbol, days, interval):
        return _ohlcv(seed=sum(map(ord, symbol)))

    qlab.RUNTIME.ohlcv = _fetch
    data = _run(
        universe="AAA,BBB,CCC,DDD,EEE,FFF",
        expression="close / delay(close, 20) - 1",
        forward_bars=5,
        quantiles=5,
        cost_bps=10,
        oos_fraction=0.3,
    )
    assert data["status"] == "ok"
    assert data["source"] == "yfinance"
    assert data["cover"]["date_range"]["bars"] == 120
    assert data["cover"]["costs"]["cost_bps"] == 10
    assert data["cover"]["sample_size"]["symbols"] == 6
    assert data["cover"]["sample_size"]["scored_pairs"] > 0
    ids = [s["id"] for s in data["sections"]]
    assert "ic" in ids and "risk" in ids
    for section in data["sections"]:
        for metric in section["metrics"]:
            assert metric["method"]
            assert isinstance(metric["n"], int) and metric["n"] > 0
    skipped_ids = {s["id"] for s in data["skipped"]}
    assert skipped_ids.isdisjoint(ids)


def test_handler_lists_missing_symbols_and_skips_nothing_it_can_compute():
    async def _fetch(symbol, days, interval):
        if symbol == "GONE":
            return None
        return _ohlcv(seed=sum(map(ord, symbol)))

    qlab.RUNTIME.ohlcv = _fetch
    data = _run(universe="AAA,BBB,CCC,DDD,GONE", expression="close / delay(close, 20) - 1")
    assert data["missing_symbols"] == ["GONE"]
    assert data["cover"]["sample_size"]["symbols_missing"] == ["GONE"]


def test_handler_provider_down_is_a_named_state_with_every_section_skipped():
    async def _boom(symbol, days, interval):
        raise RuntimeError("down")

    qlab.RUNTIME.ohlcv = _boom
    data = _run(universe="AAA,BBB", expression="close / delay(close, 20) - 1")
    assert data["status"] == "insufficient_universe"
    assert data["sections"] == []
    assert [s["id"] for s in data["skipped"]] == list(er.SECTION_ORDER)
    assert data["missing_symbols"] == ["AAA", "BBB"]


def test_handler_refuses_an_unsafe_expression_before_any_fetch():
    calls: list[str] = []

    async def _fetch(symbol, days, interval):
        calls.append(symbol)
        return _ohlcv(seed=1)

    qlab.RUNTIME.ohlcv = _fetch
    data = _run(universe="AAA,BBB", expression="__import__('os')")
    assert data["status"] == "invalid_input"
    assert calls == []


def test_handler_refuses_out_of_range_parameters():
    data = _run(universe="AAA,BBB", expression="close", quantiles=99)
    assert data["status"] == "invalid_input"
    assert "quantiles" in data["reason"]


def test_handler_needs_a_universe():
    data = _run(universe="", expression="close")
    assert data["status"] == "needs_input"


# ---------- risk section: first holding period and the drawdown peak ----------
def _first_bar_loss_panel():
    idx = pd.bdate_range("2024-01-01", periods=40)
    path = np.full(40, 90.0)
    path[0] = 100.0
    close = pd.DataFrame({"A": path, "B": 100.0, "C": 100.0, "D": 100.0, "E": 100.0}, index=idx)
    scores = pd.DataFrame({"A": 2.0, "B": 1.0, "C": 0.0, "D": 0.5, "E": 0.25}, index=idx)
    return scores, close


def test_risk_section_counts_a_loss_on_the_first_holding_period():
    scores, close = _first_bar_loss_panel()
    section = er.risk_section(scores, close, q=5, cost_bps=0)
    by_name = {m["name"]: m for m in section["metrics"]}
    assert by_name["total_return_gross"]["value"] == pytest.approx(-0.10)
    assert by_name["total_return_net"]["value"] == pytest.approx(-0.10)
    # The starting capital is the peak, so a -10% first day is a -10% drawdown, not zero.
    assert by_name["max_drawdown"]["value"] == pytest.approx(-0.10)
    assert section["series"][0]["drawdown"] == pytest.approx(-0.10)


def test_risk_section_charges_cost_on_the_initial_buy():
    scores, close = _first_bar_loss_panel()
    section = er.risk_section(scores, close, q=5, cost_bps=100)
    by_name = {m["name"]: m for m in section["metrics"]}
    # One unit of notional is bought on the first decision: 100 bps of 1.0 on top of the -10% move.
    assert by_name["total_return_net"]["value"] == pytest.approx(-0.11)
    assert "notional traded" in by_name["total_return_net"]["method"]


def test_handler_provider_down_does_not_claim_a_data_source():
    async def _boom(symbol, days, interval):
        raise RuntimeError("down")

    qlab.RUNTIME.ohlcv = _boom
    data = _run(universe="AAA,BBB", expression="close / delay(close, 20) - 1")
    assert data["status"] == "insufficient_universe"
    assert data["source"] is None
    assert data["cover"]["data_source"].startswith("No prices returned")
    assert data["cover"]["sample_size"]["scored_pairs"] == 0


def test_handler_one_priced_symbol_reports_it_in_the_cover_sample_size():
    async def _fetch(symbol, days, interval):
        return _ohlcv(seed=sum(map(ord, symbol))) if symbol == "AAA" else None

    qlab.RUNTIME.ohlcv = _fetch
    data = _run(universe="AAA,BBB", expression="close / delay(close, 20) - 1")
    assert data["status"] == "insufficient_universe"
    assert data["source"] == "yfinance"
    assert data["cover"]["sample_size"]["symbols"] == 1
    assert data["cover"]["sample_size"]["symbols_missing"] == ["BBB"]
    assert data["cover"]["date_range"]["bars"] == 120
    assert data["cover"]["date_range"]["start"] == "2024-01-01"
    assert data["cover"]["date_range"]["end"] == "2024-04-29"


def test_turnover_into_a_bar_without_returns_is_charged_on_the_next_priced_bar():
    """A rebalance into names with no return on the next bar still costs turnover; it is carried, not dropped."""
    n_bars, k = 45, 20
    idx = pd.date_range("2025-01-01", periods=n_bars, freq="D")
    a_cols = [f"A{i}" for i in range(5)]
    b_cols = [f"B{i}" for i in range(5)]
    close = pd.DataFrame(100.0, index=idx, columns=a_cols + b_cols)
    close.loc[idx[:k], b_cols] = np.nan  # B names list at bar k: their first return (bar k) is NaN
    scores = pd.DataFrame(np.nan, index=idx, columns=a_cols + b_cols)
    scores[a_cols] = [5.0, 4.0, 3.0, 2.0, 1.0]
    scores.loc[idx[k - 1], b_cols] = [10.0, 9.0, -1.0, -2.0, -3.0]  # one bar: top bucket = B0, B1
    section = er.risk_section(scores, close, q=5, cost_bps=100)
    assert section["status"] == "ok"
    by_name = {m["name"]: m["value"] for m in section["metrics"]}
    assert by_name["total_return_gross"] == 0.0
    # Costs: initial buy (turnover 1) at bar 1; the switch into B (turnover 2, its bar has no return)
    # is carried to bar k+1, where the switch back (turnover 2) is also charged: 1% then 4%.
    assert by_name["total_return_net"] == pytest.approx(0.99 * 0.96 - 1.0, abs=1e-12)
