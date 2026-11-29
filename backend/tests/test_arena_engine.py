"""Alpha Arena competition behaviour through the registered ARENA handler.

Network is mocked: the market fetcher and the model call are in-test stand-ins.
The state file lives in a temporary directory and the clock is fixed.
"""
from __future__ import annotations

import asyncio
import json

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.quant import arena as arena_mod
from showme.engine.functions.quant import arena_llm as llm
from showme.engine.functions.quant.arena_engine import ConfigError, parse_config

T0 = 1_800_000_000_000  # fixed epoch ms
HOUR = 3_600_000
API_KEY = "sk-test-do-not-leak"

CONFIG = {
    "agents": [
        {"name": "Alpha", "provider": "anthropic", "model": "model-a", "prompt": "Trend follower."},
        {"name": "Beta", "provider": "openai", "model": "model-b", "prompt": ""},
    ],
    "symbols": ["BTC-USD", "ETH-USD"],
    "starting_capital": 10_000,
    "fee_bps": 10,
    "slippage_bps": 5,
    "round_seconds": 900,
}


def _bars(last: dict[str, float]) -> dict[str, list[tuple[int, float]]]:
    out: dict[str, list[tuple[int, float]]] = {}
    for sym, close in last.items():
        out[sym] = [(T0 - (30 - i) * HOUR, close * (0.9 + 0.1 * i / 30)) for i in range(31)]
        out[sym][-1] = (T0, close)
    return out


class Clock:
    def __init__(self, now: int = T0) -> None:
        self.now = now

    def __call__(self) -> int:
        return self.now


@pytest.fixture
def runtime(tmp_path, monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", API_KEY)
    monkeypatch.setenv("OPENAI_API_KEY", API_KEY)
    clock = Clock()
    state = {"bars": _bars({"BTC-USD": 100.0, "ETH-USD": 50.0}), "errors": {}, "fail": False}
    calls: list[tuple[str, str]] = []
    replies = {
        "model-a": '{"targets":[{"symbol":"BTC-USD","weight":0.5}],"rationale":"up"}',
        "model-b": '{"targets":[{"symbol":"ETH-USD","weight":9}]}',
    }

    async def fetcher(symbols):
        if state["fail"]:
            raise RuntimeError("boom")
        bars = {s: state["bars"].get(s, []) for s in symbols}
        errors = {s: state["errors"].get(s, "no bars returned") for s in symbols if not bars[s]}
        return bars, errors

    async def llm_call(provider, model, system, user):
        calls.append((provider, model))
        return llm.LlmReply(replies[model], input_tokens=100, output_tokens=20)

    async def funding_fetcher(symbols, start_ms, end_ms):
        # Offline: no funding events and no errors. The real Binance fetcher must never run in tests.
        return {s: [] for s in symbols}, {}

    arena_mod.RUNTIME.store_path = tmp_path / "arena_state.json"
    arena_mod.RUNTIME.clock = clock
    arena_mod.RUNTIME.fetcher = fetcher
    arena_mod.RUNTIME.llm = llm_call
    arena_mod.RUNTIME.funding_fetcher = funding_fetcher
    yield {"clock": clock, "state": state, "calls": calls, "replies": replies, "path": tmp_path / "arena_state.json"}
    arena_mod.RUNTIME.store_path = None
    arena_mod.RUNTIME.clock = None
    arena_mod.RUNTIME.fetcher = None
    arena_mod.RUNTIME.llm = None
    arena_mod.RUNTIME.funding_fetcher = None


def _call(**params):
    fn = arena_mod.ARENAFunction()
    result = asyncio.run(fn.execute(**params))
    return result.data


def _configure(config=CONFIG):
    return _call(action="configure", config=json.dumps(config))


def _row(data, name):
    return next(r for r in data["leaderboard"] if r["agent"] == name)


def test_handler_is_registered_for_the_catalog():
    assert FunctionRegistry.get("ARENA") is not None


def test_no_competition_is_an_explicit_empty_state(runtime):
    data = _call(action="view")
    assert data["status"] == "empty"
    assert data["leaderboard"] == []
    assert data["live_trading"] is False


def test_configure_then_first_view_runs_round_one_with_real_friction(runtime):
    cfg = _configure()
    assert cfg["status"] == "ok"
    data = _call(action="view")
    assert data["rounds"] == 1
    alpha = _row(data, "Alpha")
    # Target 50% of 10,000 in BTC at close 100, with 5 bps adverse slippage and 10 bps fee.
    fill = 100.0 * (1 + 5 / 10_000)
    qty = 5_000.0 / 100.0
    fee = qty * fill * 10 / 10_000
    expected = 10_000 - qty * fill - fee + qty * 100.0
    assert alpha["equity"] == pytest.approx(expected, rel=1e-9)
    assert alpha["fees_paid"] == pytest.approx(fee, rel=1e-6)
    assert alpha["status"] == "active"
    assert alpha["rounds"] == 1
    assert alpha["sharpe"] is None and alpha["sharpe_n"] == 1
    assert alpha["win_rate_pct"] is None
    assert alpha["tokens"] == 120


def test_missing_key_blocks_only_that_agent_and_names_the_variable(runtime, monkeypatch):
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    _configure()
    data = _call(action="view")
    beta = _row(data, "Beta")
    assert beta["status"] == "blocked"
    assert beta["status_reason"] == "OPENAI_API_KEY is not set"
    assert beta["equity"] is None and beta["return_pct"] is None
    assert _row(data, "Alpha")["status"] == "active"
    assert runtime["calls"] == [("anthropic", "model-a")]


def test_invalid_model_reply_is_logged_and_book_is_unchanged(runtime):
    _configure()
    runtime["replies"]["model-b"] = '{"targets":[{"symbol":"ETH-USD","weight":9}]}'
    data = _call(action="view")
    beta = _row(data, "Beta")
    assert beta["status"] == "degraded"
    assert beta["open_positions"] == 0
    assert beta["equity"] == pytest.approx(10_000.0)
    decision = next(d for d in data["decisions"] if d["agent"] == "Beta")
    assert decision["status"] == "invalid"
    assert "between -1 and 1" in decision["reason"]


def test_no_price_for_any_symbol_is_provider_unavailable_not_zero(runtime):
    _configure()
    runtime["state"]["bars"] = {}
    data = _call(action="view")
    assert data["status"] == "provider_unavailable"
    assert data["rounds"] == 0
    assert data["last_round"]["status"] == "market_unavailable"
    assert _row(data, "Alpha")["equity"] is None


def test_fetcher_exception_is_reported_per_symbol(runtime):
    _configure()
    runtime["state"]["fail"] = True
    data = _call(action="view")
    assert data["status"] == "provider_unavailable"
    assert data["rounds"] == 0


def test_round_waits_for_schedule_and_pause_stops_rounds(runtime):
    _configure()
    _call(action="view")
    assert _call(action="view")["rounds"] == 1
    runtime["clock"].now = T0 + 60_000
    assert _call(action="view")["rounds"] == 1
    _call(action="pause")
    runtime["clock"].now = T0 + 2 * 900_000
    paused = _call(action="view")
    assert paused["paused"] is True and paused["rounds"] == 1
    _call(action="resume")
    assert _call(action="view")["rounds"] == 2


def test_force_round_runs_now_and_report_bundle_is_paper_and_key_free(runtime):
    _configure()
    _call(action="view")
    runtime["clock"].now = T0 + 1000
    data = _call(action="report")
    assert data["rounds"] == 1  # not due yet: report reads, it does not run a round early
    forced = _call(action="force_round")
    assert forced["rounds"] == 2
    report = forced["report"]
    assert report["json"]["schema"] == "showme.arena.report/1"
    assert report["json"]["mode"] == "paper"
    assert "Paper trading only" in report["markdown"]
    assert API_KEY not in json.dumps(forced, default=str)
    assert API_KEY not in runtime["path"].read_text(encoding="utf-8")


def test_state_survives_a_new_handler_call(runtime):
    _configure()
    _call(action="view")
    again = _call(action="view")
    assert again["rounds"] == 1
    assert _row(again, "Alpha")["rounds"] == 1


def test_reset_clears_books_and_keeps_config(runtime):
    _configure()
    _call(action="view")
    data = _call(action="reset")
    assert data["rounds"] == 0
    assert data["config"]["symbols"] == ["BTC-USD", "ETH-USD"]
    assert _row(data, "Alpha")["equity"] is None


def test_unknown_action_is_an_input_error():
    data = _call(action="trade_now")
    assert data["status"] == "input_error"


@pytest.mark.parametrize(
    "bad, field",
    [
        ({"agents": [CONFIG["agents"][0]]}, "agents"),
        ({**CONFIG, "round_seconds": 30}, "round_seconds"),
        ({**CONFIG, "round_seconds": 7200}, "round_seconds"),
        ({**CONFIG, "fee_bps": -1}, "fee_bps"),
        ({**CONFIG, "symbols": ["BTC USD!"]}, "symbol"),
        ({**CONFIG, "symbols": [f"S{i}" for i in range(9)]}, "symbols"),
        (
            {"agents": [{**CONFIG["agents"][0], "provider": "gemini"}, CONFIG["agents"][1]]},
            "provider",
        ),
    ],
)
def test_configuration_limits_name_the_field(bad, field):
    with pytest.raises(ConfigError) as info:
        parse_config(bad)
    assert field in str(info.value)


def test_configure_with_bad_json_is_an_input_error(runtime):
    data = _call(action="configure", config="{not json")
    assert data["status"] == "input_error"
    assert "valid JSON" in data["status_reason"]


def test_duplicate_agent_names_are_refused():
    dup = {
        "agents": [
            {"name": "Same", "provider": "anthropic", "model": "", "prompt": ""},
            {"name": "same", "provider": "openai", "model": "", "prompt": ""},
        ]
    }
    with pytest.raises(ConfigError, match="used twice"):
        parse_config(dup)


def test_leaderboard_sorts_by_equity_with_the_unfilled_book_first(runtime):
    _configure()
    data = _call(action="view")
    # Beta's reply is invalid (weight 9), so its book stays at 10,000 while Alpha paid friction.
    assert [r["agent"] for r in data["leaderboard"]] == ["Beta", "Alpha"]
    assert _row(data, "Beta")["equity"] == pytest.approx(10_000.0)
    assert _row(data, "Alpha")["equity"] < 10_000.0
