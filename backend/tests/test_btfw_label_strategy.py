"""quant-ml-label-generators: label-to-signal mapping wired into BTFW.

The label strategy must be causal: a decision at bar i may use prices up to
bar i only. Labels read ``horizon`` bars ahead, so the mapped events are shifted
by the horizon before they become a position. The causality test perturbs every
price after a cut and checks that no earlier decision changes.
"""

from __future__ import annotations

import asyncio
from datetime import datetime

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.portfolio import btfw as btfw_mod
from showme.engine.functions.portfolio.btfw import BTFWFunction


def _run(coro):
    return asyncio.run(coro)


def _frame(bars: int = 260, seed: int = 11) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100 * np.exp(np.cumsum(rng.normal(0.0002, 0.015, bars)))
    index = pd.bdate_range(end=datetime(2026, 10, 30), periods=bars)
    return pd.DataFrame(
        {"open": close, "high": close * 1.01, "low": close * 0.99,
         "close": close, "volume": 1_000_000},
        index=index,
    )


def _decisions(df: pd.DataFrame, params: dict) -> list[int]:
    """Replay the label strategy bar by bar, the way the backtest loop calls it."""
    cfg = btfw_mod._run_config(params)
    fn, _warnings, _horizon = btfw_mod._label_strategy(df, cfg)
    bars = df.reset_index(drop=False)
    state: dict = {}
    out: list[int] = []
    for i in range(len(bars)):
        pos = fn(bars.iloc[: i + 1], state)
        state["pos"] = pos
        out.append(int(pos))
    return out


@pytest.mark.parametrize("method", ["fixed_horizon", "triple_barrier", "trend_scanning",
                                    "mean_reversion", "bollinger"])
def test_label_strategy_is_causal(method):
    df = _frame()
    params = {"label_method": method, "label_horizon": 6}
    cut = 150
    base = _decisions(df, params)
    perturbed = df.copy()
    rng = np.random.default_rng(3)
    perturbed.iloc[cut + 1 :, perturbed.columns.get_loc("close")] *= np.exp(
        rng.normal(0.0, 0.2, len(df) - cut - 1)
    )
    after = _decisions(perturbed, params)
    assert base[: cut + 1] == after[: cut + 1], "a decision used prices after its own bar"


def test_entries_wait_for_the_label_horizon():
    df = _frame()
    horizon = 6
    decisions = _decisions(df, {"label_method": "mean_reversion", "label_horizon": horizon,
                                "label_k_sigma": 1.0})
    assert all(d == 0 for d in decisions[:horizon])
    assert any(d == 1 for d in decisions), "the mean-reversion labels should produce some entries"


def test_exit_label_flattens_a_long_position():
    df = _frame()
    decisions = _decisions(df, {"label_method": "bollinger", "label_horizon": 5,
                                "label_entry": 1, "label_exit": 0, "label_k_sigma": 1.0})
    # long only: the position is never short, and it can go flat again
    assert set(decisions) <= {0, 1}
    assert 1 in decisions and 0 in decisions[decisions.index(1):]


def test_run_config_defaults_to_no_label_strategy():
    cfg = btfw_mod._run_config({})
    assert cfg.label_method is None


@pytest.mark.parametrize("params, fragment", [
    ({"label_method": "moon"}, "label_method"),
    ({"label_method": "bollinger", "label_entry": 1, "label_exit": 1}, "must differ"),
    ({"label_method": "bollinger", "label_entry": 2}, "label_entry"),
    ({"label_method": "bollinger", "label_horizon": 1}, "label_horizon"),
    ({"label_method": "bollinger", "label_k_sigma": 50}, "label_k_sigma"),
])
def test_run_config_refuses_bad_label_inputs(params, fragment):
    with pytest.raises(btfw_mod._InputError, match=fragment):
        btfw_mod._run_config(params)


class _FakeYF:
    def __init__(self, frame: pd.DataFrame) -> None:
        self.frame = frame

    async def fetch(self, request):  # noqa: ARG002 - mirrors the adapter signature
        return self.frame


def test_walk_forward_runs_on_label_signals_end_to_end():
    frame = _frame(bars=400, seed=5)
    res = _run(BTFWFunction(FunctionDeps(yfinance=_FakeYF(frame))).execute(
        instrument=Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY),
        live_backtest=True, label_method="mean_reversion", label_horizon=5,
        label_k_sigma=1.0, walk_steps=3,
    ))
    assert res.data.get("status") == "ok", res.data
    assert res.data["label_method"] == "mean_reversion"
    assert res.data["label_horizon"] == 5
    assert res.data["signal_lag_bars"] == 5
    assert res.data["strategy"] == "label_mean_reversion"


def test_walk_forward_without_labels_reports_no_label_fields():
    frame = _frame(bars=400, seed=5)
    res = _run(BTFWFunction(FunctionDeps(yfinance=_FakeYF(frame))).execute(
        instrument=Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY),
        live_backtest=True, strategy_id="sma_crossover", walk_steps=3,
    ))
    assert res.data.get("status") == "ok", res.data
    assert res.data["label_method"] is None
    assert res.data["signal_lag_bars"] is None


def test_bollinger_signal_is_not_delayed_by_its_window():
    # The Bollinger label reads prices up to t only: its signal acts at t (lag 0),
    # while forward-reading labels lag by their horizon.
    from showme.engine.quantlab import labels as lab

    assert lab.signal_lag("bollinger", 20) == 0
    assert lab.signal_lag("mean_reversion", 20) == 20
    frame = _frame(bars=400, seed=5)
    res = _run(BTFWFunction(FunctionDeps(yfinance=_FakeYF(frame))).execute(
        instrument=Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY),
        live_backtest=True, label_method="bollinger", label_horizon=10, label_k_sigma=1.0,
        walk_steps=3,
    ))
    assert res.data.get("status") == "ok", res.data
    assert res.data["signal_lag_bars"] == 0


def test_label_run_purges_by_its_horizon_when_no_purge_is_given(monkeypatch):
    seen: dict = {}
    real = btfw_mod.WalkForwardBacktest

    def _spy(*args, **kwargs):
        seen["purge_len"] = kwargs.get("purge_len")
        return real(*args, **kwargs)

    monkeypatch.setattr(btfw_mod, "WalkForwardBacktest", _spy)
    frame = _frame(bars=400, seed=5)
    res = _run(BTFWFunction(FunctionDeps(yfinance=_FakeYF(frame))).execute(
        instrument=Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY),
        live_backtest=True, label_method="triple_barrier", label_horizon=7,
        scheme="purged_kfold", walk_steps=3,
    ))
    assert res.data.get("status") == "ok", res.data
    assert seen["purge_len"] == 7


def test_explicit_purge_overrides_the_label_horizon(monkeypatch):
    seen: dict = {}
    real = btfw_mod.WalkForwardBacktest

    def _spy(*args, **kwargs):
        seen["purge_len"] = kwargs.get("purge_len")
        return real(*args, **kwargs)

    monkeypatch.setattr(btfw_mod, "WalkForwardBacktest", _spy)
    frame = _frame(bars=400, seed=5)
    _run(BTFWFunction(FunctionDeps(yfinance=_FakeYF(frame))).execute(
        instrument=Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY),
        live_backtest=True, label_method="triple_barrier", label_horizon=7,
        scheme="purged_kfold", purge_bars=3, walk_steps=3,
    ))
    assert seen["purge_len"] == 3
