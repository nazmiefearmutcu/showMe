"""quant-indicator-signal-sweeps: BTUNE sweeps a saved StrategySpec over indicator parameters.

Network is never touched; yfinance is an in-memory fake and the saved spec is
supplied by a monkeypatched loader, so no app_home store is read.
"""

from __future__ import annotations

import asyncio
from datetime import datetime

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.portfolio import btune as btune_mod
from showme.engine.functions.portfolio.btune import BTUNEFunction
from showme.strategies.presets import preset_spec


def _run(coro):
    return asyncio.run(coro)


@pytest.fixture
def equity() -> Instrument:
    return Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)


def _price_frame(bars: int = 400, seed: int = 7) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100 * np.exp(np.cumsum(rng.normal(0.0004, 0.012, bars)))
    index = pd.bdate_range(end=datetime(2026, 10, 30), periods=bars)
    return pd.DataFrame(
        {"open": close, "high": close * 1.01, "low": close * 0.99,
         "close": close, "volume": 1_000_000},
        index=index,
    )


class _FakeYF:
    def __init__(self, frame: pd.DataFrame) -> None:
        self.frame = frame

    async def fetch(self, request):  # noqa: ARG002 - mirrors the adapter signature
        return self.frame


def _deps() -> FunctionDeps:
    return FunctionDeps(yfinance=_FakeYF(_price_frame()))


@pytest.fixture
def saved_crossover(monkeypatch):
    """A saved spec the loader returns for its id only; the sweep never mutates it."""
    spec = preset_spec("crossover", name="saved crossover")

    def _loader(spec_id: str):
        if spec_id == spec.id:
            return spec, None
        return None, f"no saved strategy with id '{spec_id}'"

    monkeypatch.setattr(btune_mod, "_load_saved_spec_for_sweep", _loader)
    return spec


def test_btune_is_registered_so_the_app_can_reach_it():
    assert FunctionRegistry.get("BTUNE") is not None


def test_sweep_over_indicator_params_links_each_row_to_its_spec(equity, saved_crossover):
    res = _run(BTUNEFunction(_deps()).execute(
        instrument=equity, live_backtest=True, spec_id=saved_crossover.id,
        param_grid={"fast_ma.period": [5, 10], "slow_ma.period": [30, 50]},
    ))
    assert res.data["status"] == "ok"
    assert res.data["spec_id"] == saved_crossover.id
    assert res.data["strategy_id"] == saved_crossover.id
    rows = res.data["full_results"]
    assert len(rows) == 4
    assert all(r["spec_id"] == saved_crossover.id for r in rows)
    assert {tuple(sorted(r["params"].items())) for r in rows} == {
        (("fast_ma.period", 5), ("slow_ma.period", 30)),
        (("fast_ma.period", 5), ("slow_ma.period", 50)),
        (("fast_ma.period", 10), ("slow_ma.period", 30)),
        (("fast_ma.period", 10), ("slow_ma.period", 50)),
    }
    # the rule builder's spec is the source of truth and is left unchanged
    assert saved_crossover.indicators[0].params == {"period": 10}
    assert saved_crossover.indicators[1].params == {"period": 30}


def test_sweep_ranks_by_train_slice_and_reports_oos(equity, saved_crossover):
    res = _run(BTUNEFunction(_deps()).execute(
        instrument=equity, live_backtest=True, spec_id=saved_crossover.id,
        param_grid={"fast_ma.period": [5, 10, 15]}, n_samples=10,
    ))
    assert res.data["status"] == "ok"
    best = res.data["best_params"]
    top = res.data["top_n_results"][0]
    assert top["params"] == best
    assert res.data["best_metric_oos"] == top["metric_oos"]


def test_grid_key_without_alias_is_an_input_error(equity, saved_crossover):
    res = _run(BTUNEFunction(_deps()).execute(
        instrument=equity, live_backtest=True, spec_id=saved_crossover.id,
        param_grid={"period": [5, 10]},
    ))
    assert res.data["status"] == "input_error"
    assert "alias.param" in res.data["reason"]


def test_grid_key_naming_unknown_alias_is_an_input_error(equity, saved_crossover):
    res = _run(BTUNEFunction(_deps()).execute(
        instrument=equity, live_backtest=True, spec_id=saved_crossover.id,
        param_grid={"nope.period": [5, 10]},
    ))
    assert res.data["status"] == "input_error"
    assert "unknown indicator alias 'nope'" in res.data["reason"]


def test_saved_spec_without_grid_is_an_input_error(equity, saved_crossover):
    res = _run(BTUNEFunction(_deps()).execute(
        instrument=equity, live_backtest=True, spec_id=saved_crossover.id,
    ))
    assert res.data["status"] == "input_error"
    assert "param_grid" in res.data["reason"]


def test_unknown_spec_id_is_a_named_input_error(equity, saved_crossover):
    res = _run(BTUNEFunction(_deps()).execute(
        instrument=equity, live_backtest=True, spec_id="does-not-exist",
        param_grid={"fast_ma.period": [5]},
    ))
    assert res.data["status"] == "input_error"
    assert "does-not-exist" in res.data["reason"]


def test_built_in_strategy_sweep_is_unchanged(equity):
    res = _run(BTUNEFunction(_deps()).execute(
        instrument=equity, live_backtest=True, strategy_id="sma_crossover",
        param_grid={"fast": [5, 10], "slow": [30, 50]},
    ))
    assert res.data["status"] == "ok"
    assert res.data["spec_id"] is None
    assert all(r["spec_id"] is None for r in res.data["full_results"])


def test_apply_overrides_changes_only_the_copy(saved_crossover):
    variant = btune_mod._apply_overrides(saved_crossover, {"fast_ma.period": 5})
    by_alias = {r.alias: r for r in variant.indicators}
    assert by_alias["fast_ma"].params == {"period": 5}
    assert by_alias["slow_ma"].params == {"period": 30}
    assert saved_crossover.indicators[0].params == {"period": 10}


def test_grid_parameter_the_indicator_does_not_declare_is_refused(equity, saved_crossover):
    # A typo would otherwise sweep nothing: every row would repeat the same result.
    res = _run(BTUNEFunction(_deps()).execute(
        instrument=equity, live_backtest=True, spec_id=saved_crossover.id,
        param_grid={"fast_ma.perid": [5, 10]},
    ))
    assert res.data["status"] == "input_error"
    assert "'perid' is not a parameter of sma" in res.data["reason"]


def test_label_indicator_parameters_are_sweepable(equity, monkeypatch):
    from showme.strategies.spec import IndicatorRef, Rule, StrategySpec

    spec = StrategySpec(
        name="label sweep", timeframe="1d",
        indicators=[IndicatorRef(alias="lbl", id="label_mean_reversion",
                                 params={"window": 10, "k_sigma": 2.0})],
        entry_rules=[Rule(kind="greater_than", left="lbl", right="literal:0.5")],
        exit_rules=[Rule(kind="less_than", left="lbl", right="literal:-0.5")],
    )
    monkeypatch.setattr(btune_mod, "_load_saved_spec_for_sweep", lambda _id: (spec, None))
    problem = btune_mod._validate_spec_grid(spec, {"lbl.window": [5, 10], "lbl.k_sigma": [1.5, 2.0]})
    assert problem is None
    problem = btune_mod._validate_spec_grid(spec, {"lbl.windw": [5]})
    assert problem is not None and "'windw'" in problem
