"""PAPER book: fills, slippage and fees, limit and stop triggers, margin, liquidation,
persistence, and the BaseBroker adapter. Pure logic and local files only (no network)."""
from __future__ import annotations

import asyncio
import json

import pytest

from showme.brokers import factory as factory_mod
from showme.brokers import get_broker
from showme.brokers.base import BrokerError
from showme.brokers.paper_book import (
    PaperBook,
    PaperPortfolioBroker,
    create_book,
    delete_book,
    edit_book,
    list_books,
    load_book,
)


@pytest.fixture(autouse=True)
def _isolated_home(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path / "home"))
    snap_reg = dict(factory_mod._REGISTRY)
    snap_live = dict(factory_mod._LIVE)
    yield
    factory_mod._REGISTRY.clear()
    factory_mod._REGISTRY.update(snap_reg)
    factory_mod._LIVE.clear()
    factory_mod._LIVE.update(snap_live)


T0 = "2026-01-01T00:00:00+00:00"


def _book(**kw) -> PaperBook:
    return PaperBook.new(name="unit", **kw)


# ── fills, slippage, fees ─────────────────────────────────────────────────


def test_market_buy_applies_slippage_and_fee_and_records_quote_time():
    book = _book(starting_cash=10_000, slippage_bps=10, fee_bps=10)
    order = book.submit(symbol="aapl", side="buy", quantity=2, reference_price=100,
                        quote_ts="2026-01-01T10:00:00+00:00")
    assert order["status"] == "filled"
    assert order["avg_fill_price"] == pytest.approx(100.1)
    fill = book.state["fills"][0]
    assert fill["ref_price"] == 100
    assert fill["quote_ts"] == "2026-01-01T10:00:00+00:00"
    assert fill["fee"] == pytest.approx(2 * 100.1 * 0.001)
    # Cash pays notional (leverage 1) plus fee.
    assert book.state["cash"] == pytest.approx(10_000 - 200.2 - 0.2002)
    assert book.account()["label"] == "PAPER"


def test_market_order_without_live_price_is_refused_and_recorded():
    book = _book()
    with pytest.raises(BrokerError, match="live price"):
        book.submit(symbol="AAPL", side="buy", quantity=1)
    assert book.state["orders"][-1]["status"] == "rejected"
    assert book.state["cash"] == book.state["starting_cash"]


def test_insufficient_cash_is_rejected_without_moving_cash():
    book = _book(starting_cash=100)
    with pytest.raises(BrokerError, match="insufficient"):
        book.submit(symbol="AAPL", side="buy", quantity=2, reference_price=100)
    assert book.state["cash"] == 100
    assert book.state["positions"] == {}


def test_non_positive_and_bad_enums_are_refused():
    book = _book()
    with pytest.raises(BrokerError):
        book.submit(symbol="AAPL", side="buy", quantity=0, reference_price=1)
    with pytest.raises(BrokerError):
        book.submit(symbol="AAPL", side="hold", quantity=1, reference_price=1)
    with pytest.raises(BrokerError):
        book.submit(symbol="AAPL", side="buy", quantity=1, order_type="iceberg", reference_price=1)


def test_client_id_is_idempotent():
    book = _book()
    first = book.submit(symbol="AAPL", side="buy", quantity=1, reference_price=10, client_id="leg-1")
    again = book.submit(symbol="AAPL", side="buy", quantity=1, reference_price=99, client_id="leg-1")
    assert again["id"] == first["id"]
    assert len(book.state["orders"]) == 1


# ── resting orders ────────────────────────────────────────────────────────


def test_limit_buy_rests_then_fills_when_live_price_crosses_at_better_price():
    book = _book(starting_cash=10_000)
    order = book.submit(symbol="TSLA", side="buy", quantity=1, order_type="limit", limit_price=90, reference_price=100)
    assert order["status"] == "accepted"
    assert book.on_price("TSLA", 95, T0) == []
    fills = book.on_price("TSLA", 89.5, T0)
    assert len(fills) == 1
    assert fills[0]["price"] == pytest.approx(89.5)  # better than the limit
    assert book.state["orders"][0]["status"] == "filled"


def test_stop_sell_triggers_below_stop_and_closes_long_with_realized_loss():
    book = _book(starting_cash=10_000)
    book.submit(symbol="NVDA", side="buy", quantity=1, reference_price=100)
    stop = book.submit(symbol="NVDA", side="sell", quantity=1, order_type="stop", stop_price=95,
                       reduce_only=True, reference_price=100)
    assert stop["status"] == "accepted"
    assert book.on_price("NVDA", 96, T0) == []
    fills = book.on_price("NVDA", 94, T0)
    assert fills and fills[0]["price"] == pytest.approx(94)
    assert "NVDA" not in book.state["positions"]
    assert book.state["realized_total"] == pytest.approx(-6)


def test_stop_limit_waits_for_limit_after_trigger():
    book = _book(starting_cash=10_000)
    order = book.submit(symbol="ETH/USDT", side="buy", quantity=1, order_type="stop_limit",
                        stop_price=110, limit_price=111, reference_price=100)
    assert order["status"] == "accepted"
    assert book.on_price("ETH/USDT", 112, T0) == []  # triggered, but 112 is above limit 111: waits
    assert book.state["orders"][0]["triggered"] is True
    assert book.state["orders"][0]["status"] == "accepted"
    assert book.on_price("ETH/USDT", 110.5, T0) != []  # now at or below the limit


def test_immediate_ioc_limit_that_does_not_cross_is_cancelled():
    book = _book()
    order = book.submit(symbol="AAPL", side="buy", quantity=1, order_type="limit", limit_price=50,
                        time_in_force="ioc", reference_price=100)
    assert order["status"] == "cancelled"


def test_cancel_only_resting_orders():
    book = _book()
    resting = book.submit(symbol="AAPL", side="buy", quantity=1, order_type="limit", limit_price=50,
                          reference_price=100)
    assert book.cancel(resting["id"]) is True
    assert book.cancel(resting["id"]) is False
    filled = book.submit(symbol="AAPL", side="buy", quantity=1, reference_price=100)
    assert book.cancel(filled["id"]) is False


# ── positions and reduce-only ─────────────────────────────────────────────


def test_reduce_only_refuses_without_position_and_clips_to_held_size():
    book = _book()
    with pytest.raises(BrokerError, match="reduce_only"):
        book.submit(symbol="AAPL", side="sell", quantity=1, reduce_only=True, reference_price=10)
    book.submit(symbol="AAPL", side="buy", quantity=2, reference_price=10)
    order = book.submit(symbol="AAPL", side="sell", quantity=5, reduce_only=True, reference_price=12)
    assert order["filled_quantity"] == pytest.approx(2)
    assert book.state["positions"] == {}


def test_flip_closes_old_side_and_opens_remainder_at_fill_price():
    book = _book(starting_cash=10_000)
    book.submit(symbol="AAPL", side="buy", quantity=1, reference_price=100)
    book.submit(symbol="AAPL", side="sell", quantity=2, reference_price=110)
    pos = book.state["positions"]["AAPL"]
    assert pos["side"] == "sell"
    assert pos["quantity"] == pytest.approx(1)
    assert pos["entry_price"] == pytest.approx(110)
    assert book.state["realized_total"] == pytest.approx(10)


def test_short_unrealized_pnl_and_equity_mark_to_market():
    book = _book(starting_cash=10_000)
    book.submit(symbol="AAPL", side="sell", quantity=1, reference_price=100)
    book.on_price("AAPL", 90, T0)
    acct = book.account()
    assert acct["unrealized_pnl"] == pytest.approx(10)
    assert acct["equity"] == pytest.approx(10_000 + 10)
    assert acct["total_pnl"] == pytest.approx(10)


# ── crypto leverage and liquidation ───────────────────────────────────────


def test_leverage_is_refused_for_equities():
    book = _book()
    with pytest.raises(BrokerError, match="crypto"):
        book.submit(symbol="AAPL", side="buy", quantity=1, leverage=5, reference_price=10)


def test_isolated_leverage_locks_margin_and_reports_liquidation_estimate():
    book = _book(starting_cash=100_000)
    book.submit(symbol="BTC/USDT", side="buy", quantity=1, leverage=10, margin_mode="isolated",
                reference_price=50_000)
    pos = book.state["positions"]["BTC/USDT"]
    assert pos["margin"] == pytest.approx(5_000)
    assert book.state["cash"] == pytest.approx(95_000)
    assert pos["liquidation_price"] == pytest.approx((50_000 - 5_000) / 0.995, rel=1e-6)


def test_cross_mode_uses_free_cash_so_liquidation_is_absent_here():
    book = _book(starting_cash=100_000)
    book.submit(symbol="BTC/USDT", side="buy", quantity=1, leverage=10, reference_price=50_000)
    assert book.state["positions"]["BTC/USDT"]["liquidation_price"] is None


def test_crossing_liquidation_closes_position_and_loses_margin():
    book = _book(starting_cash=100_000)
    book.submit(symbol="BTC/USDT", side="buy", quantity=1, leverage=10, margin_mode="isolated",
                reference_price=50_000)
    fills = book.on_price("BTC/USDT", 45_000, T0)
    assert fills and fills[0]["kind"] == "liquidation"
    assert book.state["positions"] == {}
    assert book.state["realized_total"] == pytest.approx(-5_000)


# ── portfolio operations ──────────────────────────────────────────────────


def test_top_up_and_reset_keep_pnl_baseline_honest():
    book = _book(starting_cash=1_000)
    book.top_up(500)
    assert book.state["starting_cash"] == 1_500
    book.submit(symbol="AAPL", side="buy", quantity=1, reference_price=100)
    book.reset()
    assert book.state["cash"] == 1_500
    assert book.state["orders"] == [] and book.state["positions"] == {}


def test_positions_view_and_orders_view_shape():
    book = _book(starting_cash=1_000)
    book.submit(symbol="AAPL", side="buy", quantity=1, reference_price=100)
    rows = book.positions_view()
    assert rows[0]["label"] == "PAPER"
    assert rows[0]["unrealized_pnl"] == pytest.approx(0)
    assert book.orders_view(status="open") == []
    assert len(book.orders_view(status="closed")) == 1


# ── persistence and adapter ───────────────────────────────────────────────


def test_portfolio_persists_across_reload_and_is_listed():
    book = create_book(name="Alpha", starting_cash=5_000, fee_bps=5)
    with edit_book(book.id) as live:
        live.submit(symbol="AAPL", side="buy", quantity=1, reference_price=100)
    reloaded = load_book(book.id)
    assert reloaded.state["cash"] == pytest.approx(5_000 - 100 - 0.05)
    assert reloaded.state["fee_bps"] == 5
    assert [r["name"] for r in list_books()] == ["Alpha"]


def test_duplicate_portfolio_name_refused_case_insensitively():
    create_book(name="Alpha")
    with pytest.raises(BrokerError, match="already exists"):
        create_book(name="alpha")


def test_delete_removes_file_and_unknown_id_is_key_error():
    book = create_book(name="Temp")
    delete_book(book.id)
    with pytest.raises(KeyError):
        load_book(book.id)
    with pytest.raises(KeyError):
        load_book("../etc/passwd")


def test_state_file_is_valid_json_under_app_home(tmp_path):
    book = create_book(name="Json")
    files = list((tmp_path / "home" / "state" / "paper").glob("pf_*.json"))
    assert [f.stem for f in files] == [book.id]
    assert json.loads(files[0].read_text(encoding="utf-8"))["label"] == "PAPER"


def test_factory_resolves_paper_portfolio_and_rejects_unknown():
    book = create_book(name="Via factory", starting_cash=2_000)
    broker = get_broker(f"paper:{book.id}")
    assert isinstance(broker, PaperPortfolioBroker)
    assert broker.name == f"paper:{book.id}"
    with pytest.raises(KeyError):
        get_broker("paper:pf_000000000000")


def test_adapter_submit_position_and_close_roundtrip():
    book = create_book(name="Adapter", starting_cash=10_000)
    broker = get_broker(f"paper:{book.id}")

    async def _run() -> None:
        order = await broker.submit_order(symbol="aapl", side="buy", quantity=3, reference_price=100.0)
        assert order.status.value == "filled"
        positions = await broker.list_positions()
        assert positions[0].symbol == "AAPL"
        assert positions[0].raw["label"] == "PAPER"
        acct = await broker.account()
        assert acct["label"] == "PAPER"
        with pytest.raises(BrokerError, match="live price"):
            await broker.close_position("AAPL")  # no live mark recorded yet
        with edit_book(book.id) as live:
            live.on_price("AAPL", 110, "2026-01-02T00:00:00+00:00")
        closing = await broker.close_position("AAPL")
        assert closing.side.value == "sell"
        assert await broker.list_positions() == []

    asyncio.run(_run())


def test_adapter_market_without_hint_is_refused():
    book = create_book(name="NoHint", starting_cash=10_000)
    broker = get_broker(f"paper:{book.id}")

    async def _run() -> None:
        with pytest.raises(BrokerError):
            await broker.submit_order(symbol="AAPL", side="buy", quantity=1)

    asyncio.run(_run())


# ── review fixes: liquidation accounting and price sources ───────────────


def test_cross_liquidation_debits_the_loss_so_equity_does_not_jump_back():
    # Cross mode: margin 5,000 + free cash 5,000 back the position. The fall to
    # the liquidation price wipes out almost all of it; equity afterwards must
    # be the small remainder, not the untouched free cash.
    book = _book(starting_cash=10_000)
    book.submit(symbol="BTC/USDT", side="buy", quantity=1, leverage=10, reference_price=50_000)
    assert book.account()["equity"] == pytest.approx(10_000)
    fills = book.on_price("BTC/USDT", 39_000, T0)
    assert fills and fills[0]["kind"] == "liquidation"
    account = book.account()
    assert book.state["positions"] == {}
    assert account["cash"] >= 0.0
    assert account["equity"] < 1_000.0
    assert book.state["realized_total"] == pytest.approx(account["equity"] - 10_000, abs=1e-6)


def test_isolated_liquidation_forfeits_margin_and_leaves_other_cash_alone():
    book = _book(starting_cash=100_000)
    book.submit(symbol="BTC/USDT", side="buy", quantity=1, leverage=10, margin_mode="isolated",
                reference_price=50_000)
    book.on_price("BTC/USDT", 45_000, T0)
    assert book.state["cash"] == pytest.approx(95_000)
    assert book.account()["equity"] == pytest.approx(95_000)


def test_notes_text_with_last_cannot_set_the_portfolio_fill_price():
    book = create_book(name="NoteHint", starting_cash=10_000)
    broker = get_broker(f"paper:{book.id}")

    async def _run() -> None:
        with pytest.raises(BrokerError):
            await broker.submit_order(symbol="AAPL", side="buy", quantity=1, notes="last:1")
        order = await broker.submit_order(
            symbol="AAPL", side="buy", quantity=1, notes="last:1", reference_price=100.0,
        )
        assert order.filled_quantity == pytest.approx(1)
        assert order.avg_fill_price == pytest.approx(100.0)

    asyncio.run(_run())
