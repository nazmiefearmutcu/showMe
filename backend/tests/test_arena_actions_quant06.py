"""Alpha Arena: the per-round action schema, paper stops, perpetual funding and the shared fee model.

Market data, the model and the funding history are in-test fakes; httpx is driven through
MockTransport. Nothing here touches the network.
"""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest

from showme.engine.functions.quant import arena_llm as llm
from showme.engine.functions.quant.arena_engine import ArenaState, parse_config, run_round
from showme.engine.services import funding_history as fh
from showme.strategies.fee_funding import commission, funding_payment, side_sign

T0 = 1_800_000_000_000
HOUR = 3_600_000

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


def _prices_fetcher(prices: dict[str, float], bar_ms: int):
    async def fetch(symbols):
        bars = {s: [(bar_ms - HOUR, prices[s]), (bar_ms, prices[s])] for s in symbols if s in prices}
        return bars, {}

    return fetch


def _llm(replies: dict[str, str]):
    async def call(provider, model, system, user):
        return llm.LlmReply(replies[model], 10, 5)

    return call


def _funding(events: dict[str, list[tuple[int, float]]] | None = None, errors: dict[str, str] | None = None):
    async def fetch(symbols, start_ms, end_ms):
        out = {s: [e for e in (events or {}).get(s, []) if start_ms < e[0] <= end_ms] for s in symbols if s in (events or {})}
        return out, dict(errors or {})

    return fetch


def _round(state, now, prices, replies, *, bar_ms=None, funding=None):
    return asyncio.run(run_round(
        state,
        now_ms=now,
        fetcher=_prices_fetcher(prices, bar_ms if bar_ms is not None else now),
        llm=_llm(replies),
        key_lookup=lambda provider: "test-key-not-real",
        funding_fetcher=funding,
    ))


def _fresh():
    return ArenaState.fresh(parse_config(CONFIG), T0)


# ------------------------------------------------------------ action schema


def test_actions_form_parses_buy_sell_hold_with_size_and_stop():
    reply = json.dumps({
        "actions": [
            {"symbol": "btc-usd", "action": "buy", "size": 0.4, "stop": 90},
            {"symbol": "ETH-USD", "action": "sell", "size": 0.2, "stop": None},
        ],
        "rationale": "trend",
    })
    d = llm.parse_decision(reply, ["BTC-USD", "ETH-USD"])
    assert d.ok and d.form == "actions"
    assert d.targets == {"BTC-USD": 0.4, "ETH-USD": -0.2}
    assert d.stops == {"BTC-USD": 90.0}
    assert d.actions["BTC-USD"] == {"action": "buy", "size": 0.4, "stop": 90.0}
    assert d.actions["ETH-USD"] == {"action": "sell", "size": 0.2, "stop": None}
    assert d.holds == set()


def test_hold_is_recorded_and_carries_no_target():
    reply = json.dumps({"actions": [{"symbol": "BTC-USD", "action": "hold"}]})
    d = llm.parse_decision(reply, ["BTC-USD", "ETH-USD"])
    assert d.ok and d.holds == {"BTC-USD"} and d.targets == {}


def test_empty_actions_list_is_a_valid_all_hold_decision():
    d = llm.parse_decision('{"actions": []}', ["BTC-USD"])
    assert d.ok and d.targets == {} and d.holds == set()


@pytest.mark.parametrize(
    "action, fragment",
    [
        ({"symbol": "BTC-USD", "action": "short", "size": 0.1}, "must be hold, buy or sell"),
        ({"symbol": "BTC-USD", "action": "buy"}, "must be above 0 and at most 1"),
        ({"symbol": "BTC-USD", "action": "buy", "size": 1.5}, "must be above 0 and at most 1"),
        ({"symbol": "BTC-USD", "action": "sell", "size": 0}, "must be above 0 and at most 1"),
        ({"symbol": "BTC-USD", "action": "buy", "size": "lots"}, "is not a number"),
        ({"symbol": "BTC-USD", "action": "buy", "size": 0.1, "stop": -3}, "must be a positive price"),
        ({"symbol": "BTC-USD", "action": "buy", "size": 0.1, "stop": "tight"}, "is not a number"),
        ({"symbol": "DOGE-USD", "action": "buy", "size": 0.1}, "not in the competition"),
    ],
)
def test_invalid_actions_are_named_and_never_traded(action, fragment):
    d = llm.parse_decision(json.dumps({"actions": [action]}), ["BTC-USD", "ETH-USD"])
    assert d.ok is False
    assert fragment in (d.error or "")


def test_duplicate_symbol_and_oversized_exposure_are_rejected():
    dup = llm.parse_decision(
        json.dumps({"actions": [
            {"symbol": "BTC-USD", "action": "buy", "size": 0.1},
            {"symbol": "BTC-USD", "action": "hold"},
        ]}),
        ["BTC-USD"],
    )
    assert dup.ok is False and "appears twice" in dup.error
    over = llm.parse_decision(
        json.dumps({"actions": [
            {"symbol": "BTC-USD", "action": "buy", "size": 0.7},
            {"symbol": "ETH-USD", "action": "sell", "size": 0.7},
        ]}),
        ["BTC-USD", "ETH-USD"],
    )
    assert over.ok is False and "sum above 1" in over.error


def test_legacy_targets_form_is_still_accepted():
    d = llm.parse_decision('{"targets":[{"symbol":"BTC-USD","weight":0.5}],"rationale":"up"}', ["BTC-USD"])
    assert d.ok and d.form == "targets" and d.targets == {"BTC-USD": 0.5}


def test_reply_with_neither_form_is_named():
    d = llm.parse_decision('{"rationale":"just words"}', ["BTC-USD"])
    assert d.ok is False and "actions list" in d.error


# ------------------------------------------------------- round semantics


def test_buy_with_stop_sets_the_stop_on_the_bar_it_was_placed():
    state = _fresh()
    summary = _round(state, T0, {"BTC-USD": 100.0, "ETH-USD": 50.0}, {
        "model-a": json.dumps({"actions": [{"symbol": "BTC-USD", "action": "buy", "size": 0.5, "stop": 90}]}),
        "model-b": '{"actions": []}',
    })
    alpha = next(a for a in summary["agents"] if a["agent"] == "Alpha")
    assert alpha["status"] == "ok" and alpha["fills"] == 1
    book = state.books["Alpha"]
    assert book.signed_qty("BTC-USD") > 0
    assert book.stops["BTC-USD"]["price"] == 90.0
    assert book.stops["BTC-USD"]["set_bar_ms"] == T0


def test_a_long_stop_is_a_paper_exit_at_the_stop_level_on_the_next_bar():
    state = _fresh()
    replies = {"model-a": json.dumps({"actions": [{"symbol": "BTC-USD", "action": "buy", "size": 0.5, "stop": 90}]}),
               "model-b": '{"actions": []}'}
    _round(state, T0, {"BTC-USD": 100.0, "ETH-USD": 50.0}, replies)
    summary = _round(state, T0 + HOUR, {"BTC-USD": 85.0, "ETH-USD": 50.0}, {
        "model-a": '{"actions": []}', "model-b": '{"actions": []}',
    })
    book = state.books["Alpha"]
    assert book.signed_qty("BTC-USD") == 0.0
    assert "BTC-USD" not in book.stops
    exit_trade = [t for t in book.trades if t.get("reason") == "stop"]
    assert len(exit_trade) == 1
    assert exit_trade[0]["side"] == "sell"
    # Filled at the stop level, less the broker's adverse slippage (5 bps) on a sell.
    assert exit_trade[0]["fill_price"] == pytest.approx(90.0 * (1 - 0.0005), rel=1e-9)
    assert exit_trade[0]["fee"] > 0
    assert summary["stop_exits"]["Alpha"][0]["symbol"] == "BTC-USD"


def test_a_stop_does_not_fire_while_the_price_is_above_it():
    state = _fresh()
    replies = {"model-a": json.dumps({"actions": [{"symbol": "BTC-USD", "action": "buy", "size": 0.5, "stop": 90}]}),
               "model-b": '{"actions": []}'}
    _round(state, T0, {"BTC-USD": 100.0, "ETH-USD": 50.0}, replies)
    _round(state, T0 + HOUR, {"BTC-USD": 95.0, "ETH-USD": 50.0}, {"model-a": '{"actions": []}', "model-b": '{"actions": []}'})
    book = state.books["Alpha"]
    assert book.signed_qty("BTC-USD") > 0
    assert book.stops["BTC-USD"]["price"] == 90.0


def test_a_stop_is_never_checked_against_the_bar_it_was_set_on():
    state = _fresh()
    replies = {"model-a": json.dumps({"actions": [{"symbol": "BTC-USD", "action": "buy", "size": 0.5, "stop": 90}]}),
               "model-b": '{"actions": []}'}
    _round(state, T0, {"BTC-USD": 100.0, "ETH-USD": 50.0}, replies)
    # A later round that still sees the same bar (price fell, but the bar is not newer) must not exit.
    _round(state, T0 + 60_000, {"BTC-USD": 80.0, "ETH-USD": 50.0}, {"model-a": '{"actions": []}', "model-b": '{"actions": []}'}, bar_ms=T0)
    assert state.books["Alpha"].signed_qty("BTC-USD") > 0


def test_a_short_stop_covers_at_the_stop_level_when_the_next_close_reaches_it():
    state = _fresh()
    _round(state, T0, {"BTC-USD": 100.0, "ETH-USD": 50.0}, {
        "model-a": '{"actions": []}',
        "model-b": json.dumps({"actions": [{"symbol": "BTC-USD", "action": "sell", "size": 0.3, "stop": 110}]}),
    })
    assert state.books["Beta"].signed_qty("BTC-USD") < 0
    _round(state, T0 + HOUR, {"BTC-USD": 112.0, "ETH-USD": 50.0}, {"model-a": '{"actions": []}', "model-b": '{"actions": []}'})
    book = state.books["Beta"]
    assert book.signed_qty("BTC-USD") == 0.0
    cover = [t for t in book.trades if t.get("reason") == "stop"][0]
    assert cover["side"] == "buy"
    assert cover["fill_price"] == pytest.approx(110.0 * (1 + 0.0005), rel=1e-9)


def test_a_stop_on_the_wrong_side_of_the_price_is_invalid_and_nothing_trades():
    state = _fresh()
    summary = _round(state, T0, {"BTC-USD": 100.0, "ETH-USD": 50.0}, {
        "model-a": json.dumps({"actions": [{"symbol": "BTC-USD", "action": "buy", "size": 0.5, "stop": 105}]}),
        "model-b": '{"actions": []}',
    })
    alpha = next(a for a in summary["agents"] if a["agent"] == "Alpha")
    assert alpha["status"] == "invalid"
    assert "must be below the last price" in alpha["reason"]
    assert state.books["Alpha"].signed_qty("BTC-USD") == 0.0


def test_hold_keeps_the_position_and_trades_nothing():
    state = _fresh()
    _round(state, T0, {"BTC-USD": 100.0, "ETH-USD": 50.0}, {
        "model-a": json.dumps({"actions": [{"symbol": "BTC-USD", "action": "buy", "size": 0.5}]}),
        "model-b": '{"actions": []}',
    })
    book = state.books["Alpha"]
    qty_before = book.signed_qty("BTC-USD")
    trades_before = len(book.trades)
    _round(state, T0 + HOUR, {"BTC-USD": 100.0, "ETH-USD": 50.0}, {
        "model-a": json.dumps({"actions": [{"symbol": "BTC-USD", "action": "hold"}]}),
        "model-b": '{"actions": []}',
    })
    assert book.signed_qty("BTC-USD") == pytest.approx(qty_before)
    assert len(book.trades) == trades_before


def test_a_combined_exposure_above_one_counts_held_positions_and_is_rejected():
    state = _fresh()
    _round(state, T0, {"BTC-USD": 100.0, "ETH-USD": 50.0}, {
        "model-a": json.dumps({"actions": [{"symbol": "BTC-USD", "action": "buy", "size": 0.8}]}),
        "model-b": '{"actions": []}',
    })
    summary = _round(state, T0 + HOUR, {"BTC-USD": 100.0, "ETH-USD": 50.0}, {
        "model-a": json.dumps({"actions": [{"symbol": "ETH-USD", "action": "buy", "size": 0.5}]}),
        "model-b": '{"actions": []}',
    })
    alpha = next(a for a in summary["agents"] if a["agent"] == "Alpha")
    assert alpha["status"] == "invalid" and "above 1" in alpha["reason"]


# ------------------------------------------------------------ funding


def test_perpetual_funding_is_charged_to_a_long_at_each_event_in_the_interval():
    state = _fresh()
    _round(state, T0, {"BTC-USD": 100.0, "ETH-USD": 50.0}, {
        "model-a": json.dumps({"actions": [{"symbol": "BTC-USD", "action": "buy", "size": 0.5}]}),
        "model-b": '{"actions": []}',
    })
    qty = state.books["Alpha"].signed_qty("BTC-USD")
    events = {"BTC-USD": [(T0 + 4 * HOUR, 0.0001), (T0 + 8 * HOUR, 0.0002)]}
    summary = _round(
        state, T0 + 8 * HOUR, {"BTC-USD": 100.0, "ETH-USD": 50.0},
        {"model-a": '{"actions": []}', "model-b": '{"actions": []}'},
        funding=_funding(events),
    )
    book = state.books["Alpha"]
    expected = qty * 100.0 * 0.0001 + qty * 100.0 * 0.0002
    assert book.funding_paid == pytest.approx(expected, rel=1e-9)
    assert len(book.funding_log) == 2 and all(e["side"] == "long" for e in book.funding_log)
    assert summary["funding"]["status"] == "ok"
    assert state.funding_gaps == []


def test_a_short_receives_funding_when_the_rate_is_positive():
    state = _fresh()
    _round(state, T0, {"BTC-USD": 100.0, "ETH-USD": 50.0}, {
        "model-a": '{"actions": []}',
        "model-b": json.dumps({"actions": [{"symbol": "BTC-USD", "action": "sell", "size": 0.2}]}),
    })
    events = {"BTC-USD": [(T0 + 8 * HOUR, 0.0003)]}
    _round(state, T0 + 8 * HOUR, {"BTC-USD": 100.0, "ETH-USD": 50.0},
           {"model-a": '{"actions": []}', "model-b": '{"actions": []}'}, funding=_funding(events))
    assert state.books["Beta"].funding_paid < 0  # a receipt, the sign the backtest uses


def test_an_unreadable_funding_interval_is_a_gap_and_is_not_charged():
    state = _fresh()
    _round(state, T0, {"BTC-USD": 100.0, "ETH-USD": 50.0}, {
        "model-a": json.dumps({"actions": [{"symbol": "BTC-USD", "action": "buy", "size": 0.5}]}),
        "model-b": '{"actions": []}',
    })
    summary = _round(
        state, T0 + 8 * HOUR, {"BTC-USD": 100.0, "ETH-USD": 50.0},
        {"model-a": '{"actions": []}', "model-b": '{"actions": []}'},
        funding=_funding(errors={"BTC-USD": "funding endpoint returned HTTP 503"}),
    )
    assert summary["funding"]["status"] == "gap"
    assert state.books["Alpha"].funding_paid == 0.0
    assert len(state.funding_gaps) == 1
    assert "HTTP 503" in state.funding_gaps[0]["reasons"]["BTC-USD"]
    assert state.funding_cursor_ms == T0 + 8 * HOUR  # the interval is closed out, not re-charged later


def test_without_a_funding_source_the_round_says_so_and_charges_nothing():
    state = _fresh()
    _round(state, T0, {"BTC-USD": 100.0, "ETH-USD": 50.0}, {
        "model-a": json.dumps({"actions": [{"symbol": "BTC-USD", "action": "buy", "size": 0.5}]}),
        "model-b": '{"actions": []}',
    })
    summary = _round(state, T0 + 8 * HOUR, {"BTC-USD": 100.0, "ETH-USD": 50.0},
                     {"model-a": '{"actions": []}', "model-b": '{"actions": []}'})
    assert summary["funding"]["status"] == "not_configured"
    assert state.books["Alpha"].funding_paid == 0.0


def test_equity_positions_carry_no_funding():
    config = dict(CONFIG, symbols=["AAPL", "BTC-USD"])
    state = ArenaState.fresh(parse_config(config), T0)
    _round(state, T0, {"AAPL": 200.0, "BTC-USD": 100.0}, {
        "model-a": json.dumps({"actions": [{"symbol": "AAPL", "action": "buy", "size": 0.5}]}),
        "model-b": '{"actions": []}',
    }, funding=_funding({"AAPL": [(T0 + HOUR, 0.5)]}))
    summary = _round(state, T0 + 8 * HOUR, {"AAPL": 200.0, "BTC-USD": 100.0},
                     {"model-a": '{"actions": []}', "model-b": '{"actions": []}'},
                     funding=_funding({"AAPL": [(T0 + HOUR, 0.5)]}))
    assert summary["funding"]["status"] == "no_perpetual_positions"
    assert state.books["Alpha"].funding_paid == 0.0


def test_stops_funding_and_gaps_survive_a_save_and_reload():
    import json as _json

    state = _fresh()
    _round(state, T0, {"BTC-USD": 100.0, "ETH-USD": 50.0}, {
        "model-a": json.dumps({"actions": [{"symbol": "BTC-USD", "action": "buy", "size": 0.5, "stop": 90}]}),
        "model-b": '{"actions": []}',
    })
    _round(state, T0 + 8 * HOUR, {"BTC-USD": 100.0, "ETH-USD": 50.0},
           {"model-a": '{"actions": []}', "model-b": '{"actions": []}'},
           funding=_funding(errors={"BTC-USD": "down"}))
    reloaded = ArenaState.from_dict(_json.loads(_json.dumps(state.to_dict())))
    assert reloaded.books["Alpha"].stops == state.books["Alpha"].stops
    assert reloaded.funding_cursor_ms == state.funding_cursor_ms
    assert reloaded.funding_gaps == state.funding_gaps


# ------------------------------------------------- shared fee and funding model


def test_funding_sign_matches_the_backtest_convention():
    assert funding_payment(1000.0, 0.001, "long") == pytest.approx(1.0)
    assert funding_payment(1000.0, 0.001, "short") == pytest.approx(-1.0)
    assert funding_payment(1000.0, -0.001, "long") == pytest.approx(-1.0)
    assert side_sign("sell") == -1.0 and side_sign(3) == 1.0 and side_sign(-2) == -1.0


def test_commission_is_notional_times_the_fee_rate_on_either_side():
    assert commission(-500.0, 0.001) == pytest.approx(0.5)
    assert commission(500.0, 0.001) == pytest.approx(0.5)


def test_backtest_funding_matches_the_shared_helper_on_a_held_long():
    """The backtest's accrual line and the shared helper give the same number for the same bar."""
    entry_fill_price, entry_qty, rate = 100.0, 5.0, 0.0002
    old = entry_fill_price * entry_qty * rate * (1.0)
    assert funding_payment(entry_fill_price * entry_qty, rate, "long") == pytest.approx(old, rel=1e-15)


# ----------------------------------------------------- keyless funding history


def test_perp_symbol_maps_usd_crypto_only():
    assert fh.perp_symbol("BTC-USD") == "BTCUSDT"
    assert fh.perp_symbol("eth-usd") == "ETHUSDT"
    assert fh.perp_symbol("AAPL") is None
    assert fh.perp_symbol("^GSPC") is None
    assert fh.perp_symbol("-USD") is None


def test_funding_rows_are_parsed_in_time_order_and_reject_bad_rates():
    rows = [{"symbol": "BTCUSDT", "fundingTime": 2, "fundingRate": "0.0002"},
            {"symbol": "BTCUSDT", "fundingTime": 1, "fundingRate": "-0.0001"}]
    assert fh.parse_funding_rows(rows) == [(1, -0.0001), (2, 0.0002)]
    with pytest.raises(ValueError):
        fh.parse_funding_rows([{"fundingTime": 1, "fundingRate": "nan"}])
    with pytest.raises(ValueError):
        fh.parse_funding_rows({"not": "a list"})


def test_funding_fetch_reads_the_public_endpoint_through_a_mock_transport():
    seen: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        return httpx.Response(200, json=[{"fundingTime": T0 + 8 * HOUR, "fundingRate": "0.0001"}])

    events = asyncio.run(fh.fetch_funding_events(
        "BTC-USD", T0, T0 + 16 * HOUR, transport=httpx.MockTransport(handler),
    ))
    assert events == [(T0 + 8 * HOUR, 0.0001)]
    assert "symbol=BTCUSDT" in seen["url"]
    assert f"startTime={T0 + 1}" in seen["url"]
    assert "fapi.binance.com" in seen["url"]


def test_funding_fetch_failures_are_named_not_zero():
    def down(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, json={})

    def broken(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused")

    with pytest.raises(fh.FundingUnavailable, match="HTTP 503"):
        asyncio.run(fh.fetch_funding_events("BTC-USD", T0, T0 + HOUR, transport=httpx.MockTransport(down)))
    with pytest.raises(fh.FundingUnavailable, match="ConnectError"):
        asyncio.run(fh.fetch_funding_events("BTC-USD", T0, T0 + HOUR, transport=httpx.MockTransport(broken)))
    with pytest.raises(fh.FundingUnavailable, match="no perpetual"):
        asyncio.run(fh.fetch_funding_events("AAPL", T0, T0 + HOUR, transport=httpx.MockTransport(down)))


def test_multi_symbol_fetcher_reports_each_symbol_separately():
    def handler(request: httpx.Request) -> httpx.Response:
        if "BTCUSDT" in str(request.url):
            return httpx.Response(200, json=[{"fundingTime": T0 + HOUR, "fundingRate": "0.0001"}])
        return httpx.Response(500, json={})

    fetch = fh.make_binance_funding_fetcher(transport=httpx.MockTransport(handler))
    events, errors = asyncio.run(fetch(["BTC-USD", "ETH-USD"], T0, T0 + 8 * HOUR))
    assert events == {"BTC-USD": [(T0 + HOUR, 0.0001)]}
    assert "ETH-USD" in errors and "HTTP 500" in errors["ETH-USD"]
