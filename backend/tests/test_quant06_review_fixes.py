"""quant06 review fixes: the factor-mining training window never sees held-out dates, and the
arena reports only the stops it actually set. No test touches the network.
"""

from __future__ import annotations

import asyncio
import json

import numpy as np
import pandas as pd
import pytest

from showme.engine.functions.quant import arena_llm as llm
from showme.engine.functions.quant.arena_engine import ArenaState, parse_config, run_round
from showme.engine.services import factor_lab as fl
from showme.engine.services import factor_mining as fm

HORIZON = 21


def _walk_panel(n_dates: int = 520, n_names: int = 8, seed: int = 11) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    dates = pd.bdate_range("2021-01-04", periods=n_dates)
    eps = rng.normal(0.0, 0.01, size=(n_dates, n_names))
    ret = np.zeros_like(eps)
    for t in range(1, n_dates):
        ret[t] = 0.6 * ret[t - 1] + eps[t]
    close = 100.0 * np.exp(np.cumsum(ret, axis=0))
    return pd.DataFrame(close, index=dates, columns=[f"S{i}" for i in range(n_names)])


def _stub_llm(expression: str) -> fm.LlmCall:
    async def call(system: str, user: str) -> fm.LlmOutput:
        text = json.dumps({"candidates": [{"expression": expression, "rationale": "test"}]})
        return fm.LlmOutput(text=text, model="stub:model", tokens_in=1, tokens_out=1)

    return call


def _mine(close: pd.DataFrame, expression: str) -> dict:
    fields = {"close": close, "returns": close.pct_change(fill_method=None)}
    forward = fl.forward_returns(close, HORIZON)
    return asyncio.run(fm.run_mining(
        field_panels=fields,
        forward=forward,
        index=close.index,
        horizon=HORIZON,
        n_candidates=1,
        top_k=1,
        llm_call=_stub_llm(expression),
        universe=list(close.columns),
    ))


# ------------------------------------------------- factor mining: training window


def test_training_window_never_overlaps_a_held_out_block_or_its_purge_and_embargo():
    index = _walk_panel().index
    walk, why = fm.purged_walk_forward(index, HORIZON, 4)
    assert walk is not None, why
    train_dates = walk[0].train
    assert len(train_dates) >= 4
    for f in walk:
        forbidden = index[max(0, f.lo - HORIZON): min(len(index), f.hi + HORIZON)]
        assert not train_dates.intersection(forbidden).size, f.fold
        assert not train_dates.intersection(index[f.lo:f.hi]).size, f.fold
        assert not f.test.intersection(train_dates).size, f.fold


def test_training_ic_does_not_move_when_only_a_later_held_out_block_changes():
    """Changing a held-out block's prices can move the held-out IC but never the training IC.

    Only the block, the label window before it and the embargo after it change, and none
    of those dates is in the training window.
    """
    close = _walk_panel()
    walk, why = fm.purged_walk_forward(close.index, HORIZON, 4)
    assert walk is not None, why
    block = walk[1]

    base = _mine(close, "rank(returns)")
    changed = close.copy()
    rng = np.random.default_rng(3)
    shock = np.exp(rng.normal(0.0, 0.2, size=(block.hi - block.lo, close.shape[1])))
    changed.iloc[block.lo:block.hi] = changed.iloc[block.lo:block.hi].to_numpy() * shock
    moved = _mine(changed, "rank(returns)")

    base_row = base["candidates"][0] if base["candidates"] else base["rejected"][0]
    moved_row = moved["candidates"][0] if moved["candidates"] else moved["rejected"][0]
    assert base_row["train"]["ic"]["mean"] == pytest.approx(moved_row["train"]["ic"]["mean"], rel=1e-12)
    assert base_row["test"]["ic"]["mean"] != pytest.approx(moved_row["test"]["ic"]["mean"])


def test_reported_training_window_is_the_in_sample_prefix():
    close = _walk_panel()
    out = _mine(close, "rank(returns)")
    assert out["status"] == "ok", out
    walk, _ = fm.purged_walk_forward(close.index, HORIZON, 4)
    assert out["windows"]["train_samples"] == len(walk[0].train)


# ------------------------------------------------- arena: stops reported only when set


CONFIG = {
    "agents": [
        {"name": "Alpha", "provider": "anthropic", "model": "model-a"},
        {"name": "Beta", "provider": "openai", "model": "model-b"},
    ],
    "symbols": ["BTC-USD", "ETH-USD"],
    "starting_capital": 10_000,
    "fee_bps": 10,
    "slippage_bps": 5,
    "round_seconds": 900,
}
T0 = 1_800_000_000_000
HOUR = 3_600_000


def test_stop_is_not_reported_when_its_buy_opened_no_position():
    prices = {"BTC-USD": 100.0, "ETH-USD": 50.0}

    async def fetch(symbols):
        bars = {s: [(T0 - HOUR, prices[s]), (T0, prices[s])] for s in symbols if s in prices}
        return bars, {}

    async def call(provider, model, system, user):
        replies = {
            # 0.00005 of 10,000 is 0.50 of notional, below the 1.00 minimum: no fill, no position.
            "model-a": json.dumps({"actions": [
                {"symbol": "BTC-USD", "action": "buy", "size": 0.00005, "stop": 90},
            ]}),
            "model-b": json.dumps({"actions": []}),
        }
        return llm.LlmReply(replies[model], 10, 5)

    state = ArenaState.fresh(parse_config(CONFIG), T0)
    summary = asyncio.run(run_round(
        state,
        now_ms=T0,
        fetcher=fetch,
        llm=call,
        key_lookup=lambda provider: "test-key-not-real",
        funding_fetcher=None,
    ))
    alpha = next(a for a in summary["agents"] if a["agent"] == "Alpha")
    assert alpha["status"] == "ok", alpha
    assert alpha["stops"] == {}
    assert state.books["Alpha"].stops == {}
