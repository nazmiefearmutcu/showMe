"""Adversarial-review regressions for Alpha Arena. Network is mocked throughout."""
from __future__ import annotations

import asyncio
import json

import pytest

from showme.engine.functions.quant import arena as arena_mod
from showme.engine.functions.quant import arena_llm as llm
from showme.engine.functions.quant.arena_book import AgentBook
from showme.engine.functions.quant.arena_engine import ArenaStore

T0 = 1_800_000_000_000
HOUR = 3_600_000
ROUND_MS = 900 * 1000
API_KEY = "sk-test-do-not-leak"

CONFIG = {
    "agents": [
        {"name": "Alpha", "provider": "anthropic", "model": "model-a", "prompt": ""},
        {"name": "Beta", "provider": "openai", "model": "model-b", "prompt": ""},
    ],
    "symbols": ["BTC-USD", "ETH-USD"],
    "starting_capital": 10_000,
    "fee_bps": 0,
    "slippage_bps": 0,
    "round_seconds": 900,
}


def _bars(last: dict[str, float]) -> dict[str, list[tuple[int, float]]]:
    out: dict[str, list[tuple[int, float]]] = {}
    for sym, close in last.items():
        series = [(T0 - (30 - i) * HOUR, close * (0.9 + 0.1 * i / 30)) for i in range(31)]
        series[-1] = (T0, close)
        out[sym] = series
    return out


class Clock:
    def __init__(self) -> None:
        self.now = T0

    def __call__(self) -> int:
        return self.now


@pytest.fixture
def arena(tmp_path, monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", API_KEY)
    monkeypatch.setenv("OPENAI_API_KEY", API_KEY)
    clock = Clock()
    state = {"bars": _bars({"BTC-USD": 100.0, "ETH-USD": 50.0})}
    replies = {
        "model-a": '{"targets":[{"symbol":"BTC-USD","weight":0.5}],"rationale":"up"}',
        "model-b": '{"targets":[]}',
    }

    async def fetcher(symbols):
        bars = {s: state["bars"].get(s, []) for s in symbols}
        errors = {s: "no bars returned" for s in symbols if not bars[s]}
        return bars, errors

    async def llm_call(provider, model, system, user):
        return llm.LlmReply(replies[model], input_tokens=1, output_tokens=1)

    path = tmp_path / "arena_state.json"
    arena_mod.RUNTIME.store_path = path
    arena_mod.RUNTIME.clock = clock
    arena_mod.RUNTIME.fetcher = fetcher
    arena_mod.RUNTIME.llm = llm_call
    yield {"clock": clock, "state": state, "replies": replies, "path": path}
    arena_mod.RUNTIME.store_path = None
    arena_mod.RUNTIME.clock = None
    arena_mod.RUNTIME.fetcher = None
    arena_mod.RUNTIME.llm = None


def _call(**params):
    return asyncio.run(arena_mod.ARENAFunction().execute(**params)).data


def _stored(path):
    state = ArenaStore(path).load()
    assert state is not None
    return state


def test_target_for_unpriced_symbol_is_reported_and_not_traded(arena):
    arena["state"]["bars"] = _bars({"BTC-USD": 100.0})  # ETH has no bars this round
    arena["replies"]["model-b"] = '{"targets":[{"symbol":"ETH-USD","weight":0.5}],"rationale":"eth"}'
    _call(action="configure", config=json.dumps(CONFIG))
    _call(action="view")

    stored = _stored(arena["path"])
    beta = stored.books["Beta"]
    assert beta.trades == []
    decision = beta.decisions[-1]
    assert decision["status"] == "ok"
    assert decision["unpriced_targets"] == ["ETH-USD"]
    assert decision["targets"] == {"ETH-USD": 0.5}
    assert beta.broker.cash == pytest.approx(10_000.0)


def test_priced_target_has_no_unpriced_entries(arena):
    _call(action="configure", config=json.dumps(CONFIG))
    _call(action="view")
    decision = _stored(arena["path"]).books["Alpha"].decisions[-1]
    assert decision["unpriced_targets"] == []


def test_sells_execute_before_buys_in_a_rotation(arena):
    # ETH sorts after BTC, so without the reductions-first ordering the buy would run first.
    arena["replies"]["model-a"] = '{"targets":[{"symbol":"ETH-USD","weight":0.9}]}'
    _call(action="configure", config=json.dumps(CONFIG))
    _call(action="view")
    arena["replies"]["model-a"] = '{"targets":[{"symbol":"BTC-USD","weight":0.9}]}'
    arena["clock"].now = T0 + ROUND_MS + 1
    _call(action="view")

    trades = _stored(arena["path"]).books["Alpha"].trades
    round_two = [t for t in trades if t["round"] == 2]
    assert [(t["symbol"], t["side"]) for t in round_two] == [("ETH-USD", "sell"), ("BTC-USD", "buy")]


def test_book_rebalance_orders_reductions_first_regardless_of_symbol_order():
    async def run():
        book = AgentBook("x", 10_000.0, fee_bps=0.0, slippage_bps=0.0)
        prices = {"AAA-USD": 10.0, "ZZZ-USD": 10.0}
        await book.rebalance({"ZZZ-USD": 0.9}, prices, when_ms=T0, round_no=1)
        # AAA is bought and ZZZ sold; AAA sorts first alphabetically but must run second.
        return await book.rebalance({"AAA-USD": 0.9, "ZZZ-USD": 0.0}, prices, when_ms=T0, round_no=2)

    fills = asyncio.run(run())
    assert [(f["symbol"], f["side"]) for f in fills] == [("ZZZ-USD", "sell"), ("AAA-USD", "buy")]


def test_as_of_survives_a_round_without_prices(arena):
    _call(action="configure", config=json.dumps(CONFIG))
    good = _call(action="view")
    good_as_of = good["as_of"]
    assert good_as_of is not None

    arena["state"]["bars"] = {}
    arena["clock"].now = T0 + ROUND_MS + 1
    data = _call(action="view")
    assert data["status"] == "provider_unavailable"
    assert data["as_of"] == good_as_of
    assert data["report"] is None
    assert _stored(arena["path"]).last_market_as_of == good_as_of


def test_as_of_is_none_before_any_priced_round(arena):
    arena["state"]["bars"] = {}
    _call(action="configure", config=json.dumps(CONFIG))
    data = _call(action="view")
    assert data["as_of"] is None
    assert _stored(arena["path"]).last_market_as_of is None


def test_state_without_last_market_as_of_still_loads(arena):
    _call(action="configure", config=json.dumps(CONFIG))
    _call(action="view")
    raw = json.loads(arena["path"].read_text(encoding="utf-8"))
    raw.pop("last_market_as_of", None)
    arena["path"].write_text(json.dumps(raw), encoding="utf-8")
    loaded = _stored(arena["path"])
    assert loaded.last_market_as_of is None
    assert loaded.rounds == 1
