"""PAPER service layer (marks, replication, baskets, broadcast, target position) and the
PAPR function surface. Live quotes and live brokers are replaced by fakes; nothing
touches the network."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import Any

import pytest

from showme.brokers import factory as factory_mod
from showme.brokers import paper_ops
from showme.brokers.base import BaseBroker, BrokerError, Order, OrderSide, OrderStatus, OrderType, Position, TimeInForce
from showme.brokers.paper_book import create_book, edit_book, load_book
from showme.engine.core.base_function import FunctionRegistry

LIVE_LABEL = "LIVE-ACCT-1"


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path / "home"))
    snap_reg = dict(factory_mod._REGISTRY)
    snap_live = dict(factory_mod._LIVE)
    monkeypatch.setattr(paper_ops, "_expected_label", lambda name: LIVE_LABEL if name == "fake-live" else "")
    yield
    factory_mod._REGISTRY.clear()
    factory_mod._REGISTRY.update(snap_reg)
    factory_mod._LIVE.clear()
    factory_mod._LIVE.update(snap_live)
    paper_ops._TARGET_LOCKS.clear()


@dataclass
class FakeLive(BaseBroker):
    """A stand-in for a connected live account. Records every order it is sent."""

    name: str = "fake-live"
    positions: list[Position] = field(default_factory=list)
    fail_positions: bool = False
    sent: list[dict[str, Any]] = field(default_factory=list)
    fail_orders: bool = False

    async def account(self) -> dict[str, Any]:
        return {"equity": 50_000.0}

    async def list_positions(self) -> list[Position]:
        if self.fail_positions:
            raise RuntimeError("positions endpoint down")
        return list(self.positions)

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        return []

    async def submit_order(self, **kwargs: Any) -> Order:
        if self.fail_orders:
            raise BrokerError("venue rejected the order")
        self.sent.append(kwargs)
        return Order(
            id=f"live-{len(self.sent)}",
            symbol=kwargs["symbol"],
            side=OrderSide(kwargs["side"]),
            quantity=kwargs["quantity"],
            order_type=OrderType(kwargs.get("order_type", "market")),
            time_in_force=TimeInForce.DAY,
            status=OrderStatus.FILLED,
        )

    async def cancel_order(self, order_id: str) -> bool:
        return False

    async def close_position(self, symbol: str, *, quantity: float | None = None) -> Order:
        raise BrokerError("not used")


def _register_live(broker: FakeLive) -> None:
    factory_mod.register_broker(broker.name, lambda: broker)


def _quotes(prices: dict[str, float | None]):
    async def _fn(symbol: str) -> dict[str, Any]:
        price = prices.get(symbol.upper())
        if price is None:
            raise RuntimeError(f"no quote for {symbol}")
        return {"last": price, "fetched_at": "2026-01-02T00:00:00+00:00"}

    return _fn


def _run(coro):
    return asyncio.run(coro)


# ── marks ─────────────────────────────────────────────────────────────────


def test_mark_fills_resting_limit_when_live_quote_crosses():
    book = create_book(name="Marks", starting_cash=10_000)
    with edit_book(book.id) as live:
        live.submit(symbol="TSLA", side="buy", quantity=1, order_type="limit", limit_price=90, reference_price=100)
    result = _run(paper_ops.mark_portfolio(book.id, _quotes({"TSLA": 89.0})))
    assert result["label"] == "PAPER"
    assert result["marked"] == {"TSLA": 89.0}
    assert len(result["fills"]) == 1
    assert load_book(book.id).state["orders"][0]["status"] == "filled"


def test_mark_reports_unpriced_symbols_without_valuing_them():
    book = create_book(name="Gap", starting_cash=10_000)
    with edit_book(book.id) as live:
        live.submit(symbol="AAPL", side="buy", quantity=1, reference_price=100)
    result = _run(paper_ops.mark_portfolio(book.id, _quotes({"AAPL": None})))
    assert result["status"] == "partial"
    assert "AAPL" in result["unpriced"]
    assert "AAPL" not in result["marked"]
    assert load_book(book.id).state["positions"]["AAPL"]["mark_price"] == 100  # unchanged fill price


# ── replication ───────────────────────────────────────────────────────────


def test_replicate_copies_positions_at_live_price_and_reports_drift():
    source_positions = [
        {"symbol": "AAPL", "side": "buy", "quantity": 10},
        {"symbol": "MSFT", "side": "sell", "quantity": 2},
        {"symbol": "XYZ", "side": "buy", "quantity": 1},
    ]
    result = _run(paper_ops.replicate_into_paper(
        source="fake-live",
        positions=source_positions,
        new_name="Copy of live",
        source_equity=50_000,
        starting_cash=None,
        quote_fn=_quotes({"AAPL": 100.0, "MSFT": 200.0, "XYZ": None}),
    ))
    assert result["label"] == "PAPER"
    assert result["topup"] == 0.0
    assert result["starting_cash"] == 50_000
    skipped = {r["symbol"] for r in result["skipped"]}
    assert skipped == {"XYZ"}
    rows = {r["symbol"]: r for r in result["rows"]}
    assert rows["AAPL"]["paper_quantity"] == pytest.approx(10)
    assert rows["AAPL"]["drift_quantity"] == pytest.approx(0)
    assert rows["MSFT"]["paper_quantity"] == pytest.approx(-2)
    assert rows["MSFT"]["drift_quantity"] == pytest.approx(0)


def test_replicate_tops_up_cash_when_given_cash_is_short():
    result = _run(paper_ops.replicate_into_paper(
        source="fake-live",
        positions=[{"symbol": "AAPL", "side": "buy", "quantity": 10}],
        new_name="Topped",
        source_equity=None,
        starting_cash=500,
        quote_fn=_quotes({"AAPL": 100.0}),
    ))
    assert result["topup"] == pytest.approx(500.0)
    assert result["account"]["cash"] == pytest.approx(0.0)


# ── baskets ───────────────────────────────────────────────────────────────


def test_basket_validation_is_all_or_nothing():
    book = create_book(name="Basket A", starting_cash=10_000)
    legs = [
        {"broker": f"paper:{book.id}", "symbol": "AAPL", "side": "buy", "quantity": 1},
        {"broker": f"paper:{book.id}", "symbol": "AAPL", "side": "buy", "quantity": -1},
    ]
    result = _run(paper_ops.run_basket(legs, quote_fn=_quotes({"AAPL": 100}), confirmations={}, dry_run=False))
    assert result["status"] == "rejected"
    assert result["placed"] == 0
    assert result["errors"][0]["index"] == 1
    assert load_book(book.id).state["orders"] == []


def test_basket_preview_places_nothing_and_totals_notional():
    book = create_book(name="Basket P", starting_cash=10_000)
    legs = [{"broker": f"paper:{book.id}", "symbol": "AAPL", "side": "buy", "quantity": 2}]
    result = _run(paper_ops.run_basket(legs, quote_fn=_quotes({"AAPL": 100}), confirmations={}, dry_run=True))
    assert result["status"] == "preview"
    assert result["total_notional"] == pytest.approx(200)
    assert load_book(book.id).state["orders"] == []


def test_basket_places_in_order_and_retry_skips_placed_legs():
    book = create_book(name="Basket R", starting_cash=10_000)
    legs = [
        {"broker": f"paper:{book.id}", "symbol": "AAPL", "side": "buy", "quantity": 1, "client_id": "a"},
        {"broker": f"paper:{book.id}", "symbol": "MSFT", "side": "buy", "quantity": 1, "client_id": "b"},
    ]
    first = _run(paper_ops.run_basket(legs, quote_fn=_quotes({"AAPL": 100, "MSFT": 50}),
                                      confirmations={}, dry_run=False, basket_id="B1"))
    assert first["placed"] == 2
    retry = _run(paper_ops.run_basket(legs, quote_fn=_quotes({"AAPL": 100, "MSFT": 50}),
                                      confirmations={}, dry_run=False, basket_id="B1", previous=first["legs"]))
    assert [r["status"] for r in retry["legs"]] == ["skipped_already_placed", "skipped_already_placed"]
    assert len(load_book(book.id).state["orders"]) == 2


def test_live_leg_needs_typed_confirmation_before_anything_is_placed():
    live = FakeLive()
    _register_live(live)
    book = create_book(name="Mixed", starting_cash=10_000)
    legs = [
        {"broker": f"paper:{book.id}", "symbol": "AAPL", "side": "buy", "quantity": 1},
        {"broker": "fake-live", "symbol": "AAPL", "side": "buy", "quantity": 1},
    ]
    refused = _run(paper_ops.run_basket(legs, quote_fn=_quotes({"AAPL": 100}), confirmations={}, dry_run=False))
    assert refused["status"] == "rejected"
    assert live.sent == []
    assert load_book(book.id).state["orders"] == []

    confirmed = _run(paper_ops.run_basket(
        legs, quote_fn=_quotes({"AAPL": 100}),
        confirmations={"fake-live": LIVE_LABEL}, dry_run=False,
    ))
    assert confirmed["status"] == "ok"
    assert confirmed["placed"] == 2
    assert live.sent[0]["notes"].startswith("client:")


def test_failed_live_leg_is_reported_and_others_still_placed():
    live = FakeLive(fail_orders=True)
    _register_live(live)
    book = create_book(name="Partial", starting_cash=10_000)
    legs = [
        {"broker": "fake-live", "symbol": "AAPL", "side": "buy", "quantity": 1},
        {"broker": f"paper:{book.id}", "symbol": "AAPL", "side": "buy", "quantity": 1},
    ]
    result = _run(paper_ops.run_basket(
        legs, quote_fn=_quotes({"AAPL": 100}),
        confirmations={"fake-live": LIVE_LABEL}, dry_run=False,
    ))
    assert result["status"] == "partial"
    assert result["legs"][0]["status"] == "failed"
    assert result["legs"][1]["status"] == "placed"


def test_broadcast_sends_same_order_to_each_selected_paper_account():
    a = create_book(name="Bcast A", starting_cash=10_000)
    b = create_book(name="Bcast B", starting_cash=10_000)
    result = _run(paper_ops.broadcast(
        accounts=[f"paper:{a.id}", f"paper:{b.id}"],
        order={"symbol": "BTC/USDT", "side": "buy", "quantity": 0.1, "order_type": "market", "leverage": 1},
        quote_fn=_quotes({"BTC/USDT": 50_000}),
        confirmations={},
        dry_run=False,
    ))
    assert result["mode"] == "broadcast"
    assert result["placed"] == 2
    assert len(load_book(a.id).state["orders"]) == 1
    assert len(load_book(b.id).state["orders"]) == 1


def test_broadcast_needs_at_least_one_account():
    with pytest.raises(BrokerError):
        _run(paper_ops.broadcast(accounts=[], order={"symbol": "AAPL", "side": "buy", "quantity": 1},
                                 quote_fn=_quotes({}), confirmations={}, dry_run=True))


# ── target position ───────────────────────────────────────────────────────


def test_target_preview_computes_delta_without_sending():
    live = FakeLive(positions=[Position(symbol="AAPL", side=OrderSide.BUY, quantity=3)])
    _register_live(live)
    result = _run(paper_ops.target_position(
        broker_name="fake-live", symbol="AAPL", target_qty=10,
        quote_fn=_quotes({}), confirmations={}, submit=False,
    ))
    assert result["status"] == "preview"
    assert result["current_qty"] == 3
    assert result["delta_qty"] == pytest.approx(7)
    assert result["side"] == "buy"
    assert live.sent == []


def test_target_submit_sends_only_the_delta_after_confirmation():
    live = FakeLive(positions=[Position(symbol="AAPL", side=OrderSide.BUY, quantity=3)])
    _register_live(live)
    result = _run(paper_ops.target_position(
        broker_name="fake-live", symbol="AAPL", target_qty=1,
        quote_fn=_quotes({}), confirmations={"fake-live": LIVE_LABEL}, submit=True,
    ))
    assert result["status"] == "submitted"
    assert live.sent[0]["side"] == "sell"
    assert live.sent[0]["quantity"] == pytest.approx(2)


def test_target_without_typed_confirmation_sends_nothing():
    live = FakeLive()
    _register_live(live)
    result = _run(paper_ops.target_position(
        broker_name="fake-live", symbol="AAPL", target_qty=5,
        quote_fn=_quotes({}), confirmations={}, submit=True,
    ))
    assert result["status"] == "confirmation_required"
    assert live.sent == []


def test_target_fails_closed_when_position_read_fails():
    live = FakeLive(fail_positions=True)
    _register_live(live)
    result = _run(paper_ops.target_position(
        broker_name="fake-live", symbol="AAPL", target_qty=5,
        quote_fn=_quotes({}), confirmations={"fake-live": LIVE_LABEL}, submit=True,
    ))
    assert result["status"] == "position_unavailable"
    assert result["order"] is None
    assert live.sent == []


def test_target_already_at_target_is_a_no_op():
    live = FakeLive(positions=[Position(symbol="AAPL", side=OrderSide.SELL, quantity=4)])
    _register_live(live)
    result = _run(paper_ops.target_position(
        broker_name="fake-live", symbol="AAPL", target_qty=-4,
        quote_fn=_quotes({}), confirmations={"fake-live": LIVE_LABEL}, submit=True,
    ))
    assert result["status"] == "at_target"
    assert live.sent == []


def test_target_on_paper_portfolio_uses_live_reference_price():
    book = create_book(name="Target P", starting_cash=10_000)
    result = _run(paper_ops.target_position(
        broker_name=f"paper:{book.id}", symbol="AAPL", target_qty=5,
        quote_fn=_quotes({"AAPL": 100}), confirmations={}, submit=True,
    ))
    assert result["status"] == "submitted"
    assert result["label"] == "PAPER"
    assert load_book(book.id).state["positions"]["AAPL"]["quantity"] == pytest.approx(5)


# ── PAPR function surface ─────────────────────────────────────────────────


def _papr(**params: Any):
    from showme.engine.functions.trade.papr import PAPRFunction

    return _run(PAPRFunction().execute(**params))


def test_papr_is_registered_for_dispatch_and_has_a_seed():
    import showme.engine.functions.trade.papr  # noqa: F401 - registration side effect
    from showme.engine.functions.trade.papr import PAPRFunction
    from showme.manifest import REGISTRY, load_seeds

    assert FunctionRegistry.get("PAPR") is PAPRFunction
    load_seeds()
    assert REGISTRY.get("PAPR").code == "PAPR"
    assert PAPRFunction.description


def test_papr_overview_is_empty_without_portfolios():
    res = _papr(action="overview")
    assert res.data["status"] == "empty"
    assert res.data["label"] == "PAPER"


def test_papr_create_then_order_then_overview_with_marks(monkeypatch):
    from showme import quotes

    async def _fake(symbol: str) -> dict[str, Any]:
        return {"last": 100.0 if symbol == "AAPL" else 2.0, "fetched_at": "2026-01-02T00:00:00+00:00"}

    monkeypatch.setattr(quotes, "fetch_quote_snapshot", _fake)
    created = _papr(action="create", name="Desk", starting_cash=10_000, slippage_bps=0, fee_bps=0)
    pid = created.data["portfolio_id"]
    order = _papr(action="order", portfolio="Desk", symbol="aapl", side="buy", quantity=5)
    assert order.data["status"] == "ok"
    assert order.data["order"]["status"] == "filled"
    overview = _papr(action="overview", portfolio=pid)
    assert overview.data["status"] == "ok"
    assert overview.data["positions"][0]["symbol"] == "AAPL"
    assert overview.data["marks"] == {"AAPL": 100.0}


def test_papr_market_order_without_quote_is_invalid_not_a_fake_fill(monkeypatch):
    from showme import quotes

    async def _down(symbol: str) -> dict[str, Any]:
        raise RuntimeError("quote provider down")

    monkeypatch.setattr(quotes, "fetch_quote_snapshot", _down)
    _papr(action="create", name="NoQuote", starting_cash=1_000)
    res = _papr(action="order", portfolio="NoQuote", symbol="AAPL", side="buy", quantity=1)
    assert res.data["status"] == "invalid_request"
    assert "live price" in res.data["reason"]
    assert load_book(_papr(action="overview", portfolio="NoQuote").data["portfolio_id"]).state["positions"] == {}


def test_papr_delete_requires_typed_name():
    _papr(action="create", name="Keep", starting_cash=1_000)
    refused = _papr(action="delete", portfolio="Keep", confirm="keep")
    assert refused.data["status"] == "confirmation_required"
    done = _papr(action="delete", portfolio="Keep", confirm="Keep")
    assert done.data["status"] == "deleted"


def test_papr_unknown_action_and_bad_json_are_invalid_requests():
    assert _papr(action="teleport").data["status"] == "invalid_request"
    res = _papr(action="basket_preview", legs="not json")
    assert res.data["status"] == "invalid_request"


def test_papr_basket_preview_rejects_bad_leg_without_placing():
    _papr(action="create", name="Basket Desk", starting_cash=1_000)
    res = _papr(action="basket_preview", legs=[{"broker": "paper:pf_000000000000", "symbol": "AAPL",
                                                 "side": "buy", "quantity": 1}])
    assert res.data["status"] == "rejected"
    assert res.data["errors"][0]["index"] == 0


def test_papr_target_preview_on_unknown_account_is_not_found():
    res = _papr(action="target_preview", broker="no-such-account", symbol="AAPL", target_qty=1)
    assert res.data["status"] == "not_found"
    assert "unknown broker" in res.data["reason"]


# ── review fixes ─────────────────────────────────────────────────────────


def test_live_leg_with_margin_fields_is_refused_before_anything_is_placed():
    live = FakeLive()
    _register_live(live)
    book = create_book(name="NoMarginLive", starting_cash=10_000)
    legs = [
        {"broker": f"paper:{book.id}", "symbol": "AAPL", "side": "buy", "quantity": 1},
        {"broker": "fake-live", "symbol": "AAPL", "side": "buy", "quantity": 1, "leverage": 5},
    ]
    refused = _run(paper_ops.run_basket(
        legs, quote_fn=_quotes({"AAPL": 100}), confirmations={"fake-live": LIVE_LABEL}, dry_run=False,
    ))
    assert refused["status"] == "rejected"
    assert "PAPER portfolios" in refused["errors"][0]["reason"]
    assert live.sent == []
    assert load_book(book.id).state["orders"] == []


def test_template_quote_is_never_used_as_a_price():
    async def _template(symbol: str) -> dict[str, Any]:
        return {"last": 100.0, "source": "showme_quote_template", "fetched_at": "2026-01-02T00:00:00+00:00"}

    price, stamp, err = _run(paper_ops.last_price("AAPL", _template))
    assert price is None and stamp is None
    assert err and "template" in err


def test_replicate_top_up_covers_fees_and_slippage_on_every_copied_fill():
    result = _run(paper_ops.replicate_into_paper(
        source="fake-live",
        positions=[{"symbol": "AAPL", "side": "buy", "quantity": 10}],
        new_name="Fee copy",
        source_equity=None,
        starting_cash=1_000,
        quote_fn=_quotes({"AAPL": 100.0}),
        slippage_bps=100.0,
        fee_bps=100.0,
    ))
    assert result["status"] == "ok"
    assert all(r["status"] == "replicated" for r in result["rows"])
    assert result["topup"] == pytest.approx(1_000 * 1.01 * 1.01 - 1_000)


def test_papr_create_with_zero_starting_cash_is_refused_not_defaulted():
    result = _papr(action="create", name="ZeroCash", starting_cash=0)
    assert result.data["status"] == "invalid_request"
