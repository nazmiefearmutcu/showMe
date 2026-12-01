"""Pre-trade risk gate, approval queue, kill switch and latency funnel.

All brokers are in-memory fakes and every quote lookup is stubbed; nothing
here touches the network or a real exchange.
"""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from showme.brokers.base import Order, OrderSide, OrderStatus, OrderType, Position, TimeInForce
from showme.server import build_app
from showme.trading_safety import events, queue as approval_queue
from showme.trading_safety.gate import OrderIntent, RiskRejected, evaluate, is_reducing
from showme.trading_safety.guard import OrderQueued, guarded_submit
from showme.trading_safety.latency import TRACKER
from showme.trading_safety.limits import RiskLimits, load_limits, save_limits
from showme.trading_safety.store import SafetyStoreCorrupt


@pytest.fixture(autouse=True)
def _isolated_home(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    TRACKER._rings.clear()
    yield tmp_path


class FakeBroker:
    """In-memory broker that records every submit."""

    def __init__(self, name: str = "fakeexch", *, equity: float = 10_000.0, price: float = 100.0) -> None:
        self.name = name
        self.equity = equity
        self.price = price
        self.positions: list[Position] = []
        self.orders: dict[str, Order] = {}
        self.submits: list[dict[str, Any]] = []
        self.closed: list[str] = []
        self.account_error: Exception | None = None

    async def account(self) -> dict[str, Any]:
        if self.account_error is not None:
            raise self.account_error
        return {"equity": self.equity}

    async def list_positions(self) -> list[Position]:
        return list(self.positions)

    async def list_orders(self, *, status: str = "open", limit: int = 100) -> list[Order]:
        return [o for o in self.orders.values() if o.status == OrderStatus.ACCEPTED][:limit]

    async def cancel_order(self, order_id: str) -> bool:
        if order_id not in self.orders:
            return False
        self.orders[order_id].status = OrderStatus.CANCELLED
        return True

    async def submit_order(self, **kwargs: Any) -> Order:
        self.submits.append(kwargs)
        order = Order(
            id=f"o{len(self.submits)}",
            symbol=kwargs["symbol"],
            side=OrderSide(str(getattr(kwargs["side"], "value", kwargs["side"])).lower()),
            quantity=float(kwargs["quantity"]),
            order_type=OrderType(str(getattr(kwargs["order_type"], "value", kwargs["order_type"])).lower()),
            time_in_force=TimeInForce.DAY,
            limit_price=kwargs.get("limit_price"),
            status=OrderStatus.ACCEPTED,
        )
        self.orders[order.id] = order
        return order

    async def close_position(self, symbol: str, *, quantity: float | None = None) -> Order:
        if symbol == "BROKEN":
            raise RuntimeError("exchange refused the close")
        self.closed.append(symbol)
        return await self.submit_order(symbol=symbol, side="sell", quantity=1.0, order_type="market")


def _run(coro):
    return asyncio.run(coro)


def _limits(**kwargs: Any) -> RiskLimits:
    return RiskLimits(**kwargs)


# ── limits ──────────────────────────────────────────────────────────────────


def test_limits_default_off_when_nothing_saved():
    limits = load_limits()
    assert limits.max_order_notional is None
    assert limits.max_position_notional is None
    assert limits.max_daily_loss is None
    assert limits.blocked_symbols == []
    assert limits.allowed_order_types is None
    assert limits.queue_automated_orders is False
    assert limits.numeric_limits_set() is False


def test_limits_round_trip_and_normalise_symbols():
    save_limits(_limits(blocked_symbols=[" btc/usdt ", "BTC/USDT", "eth"], allowed_order_types=["Limit"]))
    loaded = load_limits()
    assert loaded.blocked_symbols == ["BTC/USDT", "ETH"]
    assert loaded.allowed_order_types == ["limit"]


def test_limits_reject_non_positive_and_unknown_fields():
    with pytest.raises(ValidationError):
        RiskLimits(max_order_notional=0)
    with pytest.raises(ValidationError):
        RiskLimits(max_daily_loss=-5)
    with pytest.raises(ValidationError):
        RiskLimits(allowed_order_types=["iceberg"])
    with pytest.raises(ValidationError):
        RiskLimits.model_validate({"max_order_notionl": 10})


def test_corrupt_limits_file_fails_closed(_isolated_home):
    target = _isolated_home / "trading_safety"
    target.mkdir(parents=True, exist_ok=True)
    (target / "risk_limits.json").write_text("{not json", encoding="utf-8")
    with pytest.raises(SafetyStoreCorrupt):
        load_limits()


# ── pure gate ───────────────────────────────────────────────────────────────


def _intent(side: str = "buy", qty: float = 1.0, price: float | None = 100.0, otype: str = "market") -> OrderIntent:
    return OrderIntent(symbol="BTC", side=side, quantity=qty, order_type=otype, price=price)


def test_gate_is_silent_when_no_limits_are_set():
    evaluate(RiskLimits(), _intent(qty=1e6), held=None, equity=None, baseline_equity=None)


def test_gate_blocks_blocked_symbol_and_disallowed_type():
    with pytest.raises(RiskRejected) as blocked:
        evaluate(_limits(blocked_symbols=["BTC"]), _intent(), held=0, equity=None, baseline_equity=None)
    assert blocked.value.rule == "blocked_symbol"
    with pytest.raises(RiskRejected) as typed:
        evaluate(_limits(allowed_order_types=["limit"]), _intent(), held=0, equity=None, baseline_equity=None)
    assert typed.value.rule == "order_type_not_allowed"
    assert "market" in typed.value.reason


def test_gate_order_notional_limit_reports_amounts():
    limits = _limits(max_order_notional=500)
    with pytest.raises(RiskRejected) as exc:
        evaluate(limits, _intent(qty=6, price=100), held=0, equity=None, baseline_equity=None)
    assert exc.value.rule == "max_order_notional"
    assert "600.00" in exc.value.reason and "500.00" in exc.value.reason
    evaluate(limits, _intent(qty=5, price=100), held=0, equity=None, baseline_equity=None)


def test_gate_position_notional_counts_existing_exposure_but_not_reductions():
    limits = _limits(max_position_notional=1000)
    with pytest.raises(RiskRejected) as exc:
        evaluate(limits, _intent(qty=3, price=100), held=8, equity=None, baseline_equity=None)
    assert exc.value.rule == "max_position_notional"
    # Selling 5 out of a long 8 reduces exposure, so the cap does not apply.
    evaluate(limits, _intent(side="sell", qty=5, price=100), held=8, equity=None, baseline_equity=None)


def test_gate_daily_loss_blocks_new_risk_but_allows_exits():
    limits = _limits(max_daily_loss=200)
    with pytest.raises(RiskRejected) as exc:
        evaluate(limits, _intent(qty=1), held=0, equity=9_750, baseline_equity=10_000)
    assert exc.value.rule == "max_daily_loss"
    evaluate(limits, _intent(side="sell", qty=1), held=2, equity=9_750, baseline_equity=10_000)


def test_gate_fails_closed_when_inputs_are_unknown():
    with pytest.raises(RiskRejected) as no_pos:
        evaluate(_limits(max_order_notional=10), _intent(), held=None, equity=None, baseline_equity=None)
    assert no_pos.value.rule == "positions_unavailable"
    with pytest.raises(RiskRejected) as no_price:
        evaluate(_limits(max_order_notional=10), _intent(price=None), held=0, equity=None, baseline_equity=None)
    assert no_price.value.rule == "no_reference_price"
    with pytest.raises(RiskRejected) as no_equity:
        evaluate(_limits(max_daily_loss=10), _intent(), held=0, equity=None, baseline_equity=None)
    assert no_equity.value.rule == "daily_loss_unavailable"


def test_is_reducing_treats_a_flip_as_new_risk():
    assert is_reducing(10, -5)
    assert is_reducing(10, -10)
    assert not is_reducing(10, -15)
    assert not is_reducing(0, 5)
    assert not is_reducing(-4, -1)


# ── guarded funnel ──────────────────────────────────────────────────────────


def test_manual_order_with_no_limits_submits_and_records_stages():
    broker = FakeBroker()
    order = _run(guarded_submit(broker, origin="manual", symbol="btc", side="buy", quantity=2,
                                order_type="limit", limit_price=100))
    assert order.id == "o1"
    assert broker.submits[0]["symbol"] == "BTC"
    rows = TRACKER.recent(broker="fakeexch")
    assert rows[0]["outcome"] == "submitted"
    assert set(rows[0]["stages"]) == {"received", "risk_checked", "sent", "acknowledged"}
    assert rows[0]["round_trip_ms"] is not None


def test_risk_rejection_never_reaches_the_broker():
    save_limits(_limits(max_order_notional=100))
    broker = FakeBroker()
    with pytest.raises(RiskRejected):
        _run(guarded_submit(broker, origin="manual", symbol="BTC", side="buy", quantity=5,
                            order_type="limit", limit_price=100))
    assert broker.submits == []
    assert TRACKER.recent(broker="fakeexch")[0]["outcome"] == "rejected"
    assert events.list_events(1)[0]["rule"] == "max_order_notional"


def test_automated_origin_is_sent_directly_by_default():
    save_limits(_limits(max_order_notional=10_000))
    broker = FakeBroker()
    _run(guarded_submit(broker, origin="bot", symbol="BTC", side="buy", quantity=1,
                        order_type="limit", limit_price=100))
    assert len(broker.submits) == 1


def test_automated_origin_is_queued_not_sent():
    save_limits(_limits(max_order_notional=10_000, queue_automated_orders=True))
    broker = FakeBroker()
    with pytest.raises(OrderQueued) as queued:
        _run(guarded_submit(broker, origin="bot", symbol="BTC", side="buy", quantity=1,
                            order_type="limit", limit_price=100))
    assert broker.submits == []
    item = queued.value.item
    assert item["status"] == "pending"
    assert item["origin"] == "bot"
    assert item["reference_price"] == 100


def test_automated_origin_is_sent_directly_when_queueing_is_switched_off():
    save_limits(_limits(queue_automated_orders=False))
    broker = FakeBroker()
    _run(guarded_submit(broker, origin="agent", symbol="BTC", side="buy", quantity=1,
                        order_type="limit", limit_price=100))
    assert len(broker.submits) == 1


def test_reducing_bot_exit_is_never_queued_and_ignores_size_limits():
    save_limits(_limits(max_order_notional=1, max_daily_loss=1, queue_automated_orders=True))
    broker = FakeBroker()
    broker.positions = [Position(symbol="BTC", side=OrderSide.BUY, quantity=5)]
    broker.equity = 1.0
    _run(guarded_submit(broker, origin="bot", reduce_only=True, symbol="BTC", side="sell",
                        quantity=5, order_type="market", reference_price=100, notes="bot:x:close_fallback"))
    assert len(broker.submits) == 1
    assert approval_queue.list_items() == []


def test_unreadable_limits_block_every_order(_isolated_home):
    target = _isolated_home / "trading_safety"
    target.mkdir(parents=True, exist_ok=True)
    (target / "risk_limits.json").write_text("garbage", encoding="utf-8")
    broker = FakeBroker()
    with pytest.raises(RiskRejected) as exc:
        _run(guarded_submit(broker, origin="manual", symbol="BTC", side="buy", quantity=1,
                            order_type="limit", limit_price=100))
    assert exc.value.rule == "limits_unreadable"
    assert broker.submits == []


def test_broker_failure_is_recorded_and_reraised():
    class Boom(FakeBroker):
        async def submit_order(self, **kwargs: Any) -> Order:
            raise RuntimeError("network down")

    with pytest.raises(RuntimeError):
        _run(guarded_submit(Boom(), origin="manual", symbol="BTC", side="buy", quantity=1,
                            order_type="limit", limit_price=100))
    assert TRACKER.recent(broker="fakeexch")[0]["outcome"] == "failed"


def test_latency_stats_only_count_round_trips():
    broker = FakeBroker()
    for _ in range(3):
        _run(guarded_submit(broker, origin="manual", symbol="BTC", side="buy", quantity=1,
                            order_type="limit", limit_price=100))
    stats = TRACKER.stats(24)["fakeexch"]
    assert stats["count"] == 3
    assert stats["p50_ms"] is not None and stats["p95_ms"] >= stats["p50_ms"]
    assert "round-trip" in stats["basis"]


# ── approval queue ──────────────────────────────────────────────────────────


def _queue_one(expiry: int = 300) -> dict[str, Any]:
    return approval_queue.enqueue(
        broker="fakeexch", origin="bot", symbol="BTC", side="buy", quantity=1.0,
        order_type="market", time_in_force="ioc", limit_price=None, stop_price=None,
        notes="bot:1", reference_price=100.0, expiry_seconds=expiry,
    )


def test_queue_claim_is_exclusive_and_finish_is_recorded():
    item = _queue_one()
    claimed = approval_queue.claim(item["id"])
    assert claimed["status"] == "approving"
    with pytest.raises(approval_queue.QueueConflict):
        approval_queue.claim(item["id"])
    done = approval_queue.finish(item["id"], "approved", order_id="o9")
    assert done["status"] == "approved" and done["order_id"] == "o9"


def test_queue_items_expire_before_they_can_be_approved():
    item = _queue_one(expiry=30)
    rows = approval_queue._load()
    rows[-1]["expires_at"] = "2000-01-01T00:00:00+00:00"
    approval_queue._save(rows)
    assert approval_queue.get(item["id"])["status"] == "expired"
    with pytest.raises(approval_queue.QueueConflict):
        approval_queue.claim(item["id"])


def test_reject_all_pending_is_scoped_to_one_broker():
    mine = _queue_one()
    other = approval_queue.enqueue(
        broker="otherexch", origin="agent", symbol="ETH", side="sell", quantity=1.0,
        order_type="limit", time_in_force="day", limit_price=5.0, stop_price=None, notes="",
        reference_price=5.0, expiry_seconds=300,
    )
    ids = approval_queue.reject_all_pending("fakeexch", "kill")
    assert ids == [mine["id"]]
    assert approval_queue.get(other["id"])["status"] == "pending"


# ── routes ──────────────────────────────────────────────────────────────────


@pytest.fixture
def client(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", "test-token")
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    fakes: dict[str, FakeBroker] = {"fakeexch": FakeBroker(), "otherexch": FakeBroker("otherexch")}

    import showme.brokers as brokers_pkg

    def _get_broker(name: str | None = None):
        if name in fakes:
            return fakes[name]
        raise KeyError(f"unknown broker {name}")

    monkeypatch.setattr(brokers_pkg, "get_broker", _get_broker)

    async def _quote(symbol: str):
        return {"last": fake_price["value"]}

    fake_price = {"value": 100.0}
    import showme.quotes as quotes_mod
    monkeypatch.setattr(quotes_mod, "fetch_quote_snapshot", _quote)
    app = build_app(engine_root=None)
    tc = TestClient(app, headers={"X-ShowMe-Token": "test-token"})
    tc.fakes = fakes  # type: ignore[attr-defined]
    tc.fake_price = fake_price  # type: ignore[attr-defined]
    return tc


def test_route_rejects_with_precise_reason(client):
    client.put("/api/trading/risk-limits", json={"max_order_notional": 50})
    r = client.post("/api/broker/orders", json={
        "broker": "fakeexch", "symbol": "BTC", "side": "buy", "quantity": 1,
        "order_type": "limit", "limit_price": 100, "confirmation_token": "fakeexch",
    })
    assert r.status_code == 422
    assert "max_order_notional" in r.json()["detail"]
    assert client.fakes["fakeexch"].submits == []


def test_route_queues_agent_order_and_returns_202(client):
    client.put("/api/trading/risk-limits", json={"max_order_notional": 10_000, "queue_automated_orders": True})
    r = client.post("/api/broker/orders", json={
        "broker": "fakeexch", "symbol": "BTC", "side": "buy", "quantity": 1,
        "order_type": "limit", "limit_price": 100, "origin": "agent",
        "confirmation_token": "fakeexch",
    })
    assert r.status_code == 202
    assert r.json()["queued"]["status"] == "pending"
    assert client.fakes["fakeexch"].submits == []


def test_route_rejects_unknown_origin(client):
    r = client.post("/api/broker/orders", json={
        "broker": "fakeexch", "symbol": "BTC", "side": "buy", "quantity": 1,
        "order_type": "limit", "limit_price": 100, "origin": "cron", "confirmation_token": "fakeexch",
    })
    assert r.status_code == 400


def test_approve_still_requires_the_typed_label(client):
    client.put("/api/trading/risk-limits", json={"queue_automated_orders": True})
    queued = client.post("/api/broker/orders", json={
        "broker": "fakeexch", "symbol": "BTC", "side": "buy", "quantity": 1,
        "order_type": "limit", "limit_price": 100, "origin": "bot", "confirmation_token": "fakeexch",
    }).json()["queued"]
    r = client.post(f"/api/trading/queue/{queued['id']}/approve", json={})
    assert r.status_code == 400
    assert client.fakes["fakeexch"].submits == []


def test_approve_submits_through_the_normal_path(client):
    client.put("/api/trading/risk-limits", json={"queue_automated_orders": True})
    queued = client.post("/api/broker/orders", json={
        "broker": "fakeexch", "symbol": "BTC", "side": "buy", "quantity": 1,
        "order_type": "limit", "limit_price": 100, "origin": "bot", "confirmation_token": "fakeexch",
    }).json()["queued"]
    r = client.post(f"/api/trading/queue/{queued['id']}/approve", json={"confirmation_token": "fakeexch"})
    assert r.status_code == 200, r.text
    assert r.json()["item"]["status"] == "approved"
    assert len(client.fakes["fakeexch"].submits) == 1
    again = client.post(f"/api/trading/queue/{queued['id']}/approve", json={"confirmation_token": "fakeexch"})
    assert again.status_code == 409
    assert len(client.fakes["fakeexch"].submits) == 1


def test_market_approval_refuses_when_price_drifted(client):
    client.put("/api/trading/risk-limits", json={"approval_price_tolerance_pct": 1.0, "queue_automated_orders": True})
    queued = client.post("/api/broker/orders", json={
        "broker": "fakeexch", "symbol": "BTC", "side": "buy", "quantity": 1,
        "order_type": "market", "origin": "workflow", "confirmation_token": "fakeexch",
    }).json()["queued"]
    assert queued["reference_price"] == 100.0
    client.fake_price["value"] = 105.0
    r = client.post(f"/api/trading/queue/{queued['id']}/approve", json={"confirmation_token": "fakeexch"})
    assert r.status_code == 409
    assert "tolerance" in r.json()["detail"]
    assert client.fakes["fakeexch"].submits == []
    assert client.get("/api/trading/queue?status=pending").json()["count"] == 1


def test_reject_requires_reason_and_is_terminal(client):
    client.put("/api/trading/risk-limits", json={"queue_automated_orders": True})
    queued = client.post("/api/broker/orders", json={
        "broker": "fakeexch", "symbol": "BTC", "side": "buy", "quantity": 1,
        "order_type": "limit", "limit_price": 100, "origin": "bot", "confirmation_token": "fakeexch",
    }).json()["queued"]
    assert client.post(f"/api/trading/queue/{queued['id']}/reject", json={"reason": "x"}).status_code == 400
    r = client.post(f"/api/trading/queue/{queued['id']}/reject", json={"reason": "stale signal"})
    assert r.status_code == 200 and r.json()["item"]["status"] == "rejected"
    assert client.post(f"/api/trading/queue/{queued['id']}/reject", json={"reason": "again"}).status_code == 409


def test_kill_switch_needs_kill_and_every_label(client):
    body = {"accounts": ["fakeexch"], "confirmation": "KILL"}
    assert client.post("/api/trading/kill-switch", json={**body, "confirmation": "yes"}).status_code == 400
    assert client.post("/api/trading/kill-switch", json=body).status_code == 400
    assert client.post("/api/trading/kill-switch", json={**body, "account_labels": {"fakeexch": "wrong"}}).status_code == 400


def test_kill_switch_cancels_rejects_and_reports_each_step(client):
    client.put("/api/trading/risk-limits", json={"queue_automated_orders": True})
    broker = client.fakes["fakeexch"]
    queued = client.post("/api/broker/orders", json={
        "broker": "fakeexch", "symbol": "BTC", "side": "buy", "quantity": 1,
        "order_type": "limit", "limit_price": 100, "origin": "bot", "confirmation_token": "fakeexch",
    }).json()["queued"]
    client.post("/api/broker/orders", json={
        "broker": "fakeexch", "symbol": "ETH", "side": "buy", "quantity": 1,
        "order_type": "limit", "limit_price": 50, "confirmation_token": "fakeexch",
    })
    assert len(broker.orders) == 1
    broker.positions = [Position(symbol="ETH", side=OrderSide.BUY, quantity=1)]
    r = client.post("/api/trading/kill-switch", json={
        "accounts": ["fakeexch"], "confirmation": "KILL", "flatten": True,
        "account_labels": {"fakeexch": "fakeexch"},
    })
    assert r.status_code == 200, r.text
    steps = {s["step"]: s for s in r.json()["accounts"][0]["steps"]}
    assert steps["reject_queue"]["count"] == 1
    assert steps["cancel_open_orders"]["status"] == "ok"
    assert steps["flatten"]["status"] == "ok"
    assert broker.closed == ["ETH"]
    assert approval_queue.get(queued["id"])["status"] == "rejected"
    # The resting limit order was cancelled; the flatten market order came after.
    assert broker.orders["o1"].status == OrderStatus.CANCELLED


def test_kill_switch_reports_a_failed_flatten_without_aborting(client):
    broker = client.fakes["fakeexch"]
    broker.positions = [Position(symbol="BROKEN", side=OrderSide.BUY, quantity=1)]
    r = client.post("/api/trading/kill-switch", json={
        "accounts": ["fakeexch"], "confirmation": "KILL", "flatten": True,
        "account_labels": {"fakeexch": "fakeexch"},
    })
    assert r.status_code == 200
    flatten = [s for s in r.json()["accounts"][0]["steps"] if s["step"] == "flatten"][0]
    assert flatten["status"] == "failed"
    assert "exchange refused" in flatten["detail"]


def test_kill_switch_skips_flatten_on_paper_accounts(client):
    paper = FakeBroker("paper")
    paper.positions = [Position(symbol="BTC", side=OrderSide.BUY, quantity=1)]
    client.fakes["paper"] = paper
    r = client.post("/api/trading/kill-switch", json={
        "accounts": ["paper"], "confirmation": "KILL", "flatten": True,
        "account_labels": {"paper": "paper"},
    })
    assert r.status_code == 200
    flatten = [s for s in r.json()["accounts"][0]["steps"] if s["step"] == "flatten"][0]
    assert flatten["status"] == "skipped"
    assert paper.closed == []


def test_latency_and_events_routes(client):
    client.post("/api/broker/orders", json={
        "broker": "fakeexch", "symbol": "BTC", "side": "buy", "quantity": 1,
        "order_type": "limit", "limit_price": 100, "confirmation_token": "fakeexch",
    })
    lat = client.get("/api/trading/latency").json()
    assert lat["stats"]["fakeexch"]["count"] >= 1
    assert lat["recent"][0]["stages"]["acknowledged"] >= lat["recent"][0]["stages"]["sent"]
    kinds = [e["kind"] for e in client.get("/api/trading/events").json()["events"]]
    assert "submitted" in kinds


def test_limits_route_rejects_bad_payload(client):
    assert client.put("/api/trading/risk-limits", json={"max_daily_loss": -1}).status_code == 422
    got = client.get("/api/trading/risk-limits").json()
    assert got["limits"]["max_order_notional"] is None


# ── review fixes: duplicate queue rows, post-submit bookkeeping, bot queued reason ──


def test_identical_pending_bot_order_is_queued_once():
    save_limits(_limits(max_order_notional=10_000, queue_automated_orders=True))
    broker = FakeBroker()
    kwargs: dict[str, Any] = dict(origin="bot", symbol="BTC", side="buy", quantity=1,
                                  order_type="limit", limit_price=100, notes="bot:b1")
    with pytest.raises(OrderQueued) as first:
        _run(guarded_submit(broker, **kwargs))
    with pytest.raises(OrderQueued) as second:
        _run(guarded_submit(broker, **kwargs))
    assert first.value.created is True
    assert second.value.created is False
    assert second.value.item["id"] == first.value.item["id"]
    assert len(approval_queue.list_items()) == 1
    assert broker.submits == []


def test_a_different_quantity_is_a_separate_queue_item():
    save_limits(_limits(max_order_notional=10_000, queue_automated_orders=True))
    broker = FakeBroker()
    base: dict[str, Any] = dict(origin="bot", symbol="BTC", side="buy",
                                order_type="limit", limit_price=100, notes="bot:b1")
    with pytest.raises(OrderQueued):
        _run(guarded_submit(broker, quantity=1, **base))
    with pytest.raises(OrderQueued) as other:
        _run(guarded_submit(broker, quantity=2, **base))
    assert other.value.created is True
    assert len(approval_queue.list_items()) == 2


def test_a_decided_item_does_not_block_a_new_identical_order():
    first, created_first = approval_queue.enqueue_or_existing(
        broker="fakeexch", origin="bot", symbol="BTC", side="buy", quantity=1.0,
        order_type="limit", time_in_force="day", limit_price=100.0, stop_price=None,
        notes="bot:1", reference_price=100.0, expiry_seconds=300,
    )
    assert created_first is True
    approval_queue.reject_pending(first["id"], "not now")
    again, created = approval_queue.enqueue_or_existing(
        broker="fakeexch", origin="bot", symbol="BTC", side="buy", quantity=1.0,
        order_type="limit", time_in_force="day", limit_price=100.0, stop_price=None,
        notes="bot:1", reference_price=100.0, expiry_seconds=300,
    )
    assert created is True
    assert again["id"] != first["id"]


def test_event_log_failure_after_a_placed_order_does_not_fail_the_order(monkeypatch):
    def _boom(*_args: Any, **_kwargs: Any) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(events, "record_event", _boom)
    broker = FakeBroker()
    order = _run(guarded_submit(broker, origin="manual", symbol="BTC", side="buy", quantity=1,
                                order_type="limit", limit_price=100))
    assert order.id == "o1"
    assert len(broker.submits) == 1
    assert TRACKER.recent(broker="fakeexch")[0]["outcome"] == "submitted"


def test_bot_order_held_for_approval_is_reported_as_queued_not_as_a_failure():
    from types import SimpleNamespace

    from showme.bots.runner import BotRunner

    async def _dispatch(**_kwargs: Any) -> Any:
        raise OrderQueued({"id": "q1"})

    fake_runner = SimpleNamespace(_dispatch_live_order=_dispatch)
    action, order_id, error, filled, avg = _run(BotRunner._submit_live_and_audit(
        fake_runner, bot_id="b1", broker=None, spec=None, rec=None, event=None, df=None,
    ))
    assert action == "skipped"
    assert order_id is None
    assert error == "queued for approval (id=q1)"


def test_approval_refuses_when_the_limits_file_is_unreadable(client):
    from showme.trading_safety.store import safety_dir

    client.put("/api/trading/risk-limits", json={"queue_automated_orders": True})
    queued = client.post("/api/broker/orders", json={
        "broker": "fakeexch", "symbol": "BTC", "side": "buy", "quantity": 1,
        "order_type": "market", "origin": "workflow", "confirmation_token": "fakeexch",
    }).json()["queued"]
    (safety_dir() / "risk_limits.json").write_text("{not json", encoding="utf-8")
    r = client.post(f"/api/trading/queue/{queued['id']}/approve", json={"confirmation_token": "fakeexch"})
    assert r.status_code == 503
    assert "fail closed" in r.json()["detail"]
    assert client.fakes["fakeexch"].submits == []
    assert client.get("/api/trading/queue?status=pending").json()["count"] == 1


# ---------------------------------------------------------------------------
# Kill-switch preview (position counts before the KILL word), halt reasons.
# ---------------------------------------------------------------------------


def test_kill_preview_counts_positions_bots_and_pending_orders(client):
    client.put("/api/trading/risk-limits", json={"queue_automated_orders": True})
    broker = client.fakes["fakeexch"]
    broker.positions = [
        Position(symbol="ETH", side=OrderSide.BUY, quantity=1),
        Position(symbol="SOL", side=OrderSide.BUY, quantity=2),
    ]
    client.post("/api/broker/orders", json={
        "broker": "fakeexch", "symbol": "BTC", "side": "buy", "quantity": 1,
        "order_type": "limit", "limit_price": 100, "origin": "bot", "confirmation_token": "fakeexch",
    })
    r = client.get("/api/trading/kill-switch/preview", params={"accounts": ["fakeexch"]})
    assert r.status_code == 200, r.text
    body = r.json()
    row = body["accounts"][0]
    assert row["account"] == "fakeexch"
    assert row["paper"] is False
    assert row["positions"] == 2 and row["will_close"] == 2
    assert row["pending_orders"] == 1
    assert body["positions_to_close"] == 2
    assert body["as_of"]
    # The preview is read-only: nothing was closed or cancelled.
    assert broker.closed == []


def test_kill_preview_never_counts_paper_positions_as_closable(client):
    paper = FakeBroker("paper")
    paper.positions = [Position(symbol="BTC", side=OrderSide.BUY, quantity=1)]
    client.fakes["paper"] = paper
    body = client.get("/api/trading/kill-switch/preview", params={"accounts": ["paper"]}).json()
    row = body["accounts"][0]
    assert row["paper"] is True
    assert row["positions"] == 1
    assert row["will_close"] == 0
    assert body["positions_to_close"] == 0


def test_kill_preview_reports_unknown_count_as_null_not_zero(client):
    broker = client.fakes["fakeexch"]

    async def _boom() -> list:
        raise RuntimeError("positions feed down")

    broker.list_positions = _boom  # type: ignore[method-assign]
    body = client.get("/api/trading/kill-switch/preview", params={"accounts": ["fakeexch"]}).json()
    row = body["accounts"][0]
    assert row["positions"] is None and row["will_close"] is None
    assert "positions feed down" in row["error"]
    assert body["positions_to_close"] is None


def test_kill_preview_total_adds_accounts_and_refuses_unknown(client):
    client.fakes["fakeexch"].positions = [Position(symbol="ETH", side=OrderSide.BUY, quantity=1)]
    client.fakes["otherexch"].positions = [
        Position(symbol="SOL", side=OrderSide.BUY, quantity=1),
        Position(symbol="ADA", side=OrderSide.BUY, quantity=1),
    ]
    body = client.get(
        "/api/trading/kill-switch/preview",
        params={"accounts": ["fakeexch", "otherexch"]},
    ).json()
    assert body["positions_to_close"] == 3
    assert [r["account"] for r in body["accounts"]] == ["fakeexch", "otherexch"]
    assert client.get("/api/trading/kill-switch/preview").status_code == 400
    assert client.get("/api/trading/kill-switch/preview", params={"accounts": ["nope"]}).status_code == 404


def test_kill_switch_records_halt_reason_on_stopped_bots(client, tmp_path):
    from showme.bots.record import BotRecord
    from showme.bots.store import BotStore

    store = BotStore.fresh()
    bot = store.save(BotRecord(
        strategy_id="strat-kill", credential_id="fakeexch", exchange_id="fakeexch",
        symbol="BTC/USDT", enabled=True, mode="shadow",
    ))
    r = client.post("/api/trading/kill-switch", json={
        "accounts": ["fakeexch"], "confirmation": "KILL", "account_labels": {"fakeexch": "fakeexch"},
    })
    assert r.status_code == 200, r.text
    assert bot.id in r.json()["bots"]["stopped"]
    stored = BotStore.fresh().get(bot.id)
    assert stored.enabled is False
    assert stored.halt_reason == "kill switch: operator request"


def test_enable_clears_the_halt_reason(monkeypatch, tmp_path):
    from showme.bots.record import BotRecord
    from showme.bots.runner import BotRunner
    from showme.bots.store import BotStore

    store = BotStore(tmp_path / "bots")
    bot = store.save(BotRecord(
        strategy_id="strat-halt", credential_id="c1", exchange_id="binance",
        symbol="BTC/USDT", enabled=True, mode="shadow",
    ))
    runner = BotRunner()
    rec = asyncio.run(runner.disable(bot.id, store, halt_reason="kill switch: test"))
    assert rec.enabled is False and rec.halt_reason == "kill switch: test"
    # No loop may start in a unit test: keep the spawn offline.
    monkeypatch.setattr(runner, "_spawn", lambda *a, **k: None)
    monkeypatch.setattr(runner, "is_running", lambda *a, **k: True)
    rec = asyncio.run(runner.enable(bot.id, store))
    assert rec.enabled is True and rec.halt_reason is None
    assert store.get(bot.id).halt_reason is None


def test_disable_without_reason_leaves_an_existing_halt_reason(tmp_path):
    from showme.bots.record import BotRecord
    from showme.bots.runner import BotRunner
    from showme.bots.store import BotStore

    store = BotStore(tmp_path / "bots")
    bot = store.save(BotRecord(
        strategy_id="strat-plain", credential_id="c1", exchange_id="binance",
        symbol="BTC/USDT", enabled=True, mode="shadow", halt_reason="kill switch: earlier",
    ))
    rec = asyncio.run(BotRunner().disable(bot.id, store))
    assert rec.enabled is False
    assert rec.halt_reason == "kill switch: earlier"


def test_kill_preview_bot_count_is_store_wide_not_matched_by_account_name(client):
    # _stop_bots disables every enabled bot, whatever account it trades on. The preview
    # must count them all, even though a bot's exchange:credential never equals a broker name.
    from showme.bots.record import BotRecord
    from showme.bots.store import BotStore

    store = BotStore.fresh()
    for cred in ("other-a", "other-b"):
        store.save(BotRecord(
            strategy_id=f"strat-{cred}", credential_id=cred, exchange_id="binance",
            symbol="BTC/USDT", enabled=True, mode="shadow",
        ))
    store.save(BotRecord(
        strategy_id="strat-off", credential_id="other-c", exchange_id="binance",
        symbol="BTC/USDT", enabled=False, mode="shadow",
    ))
    body = client.get("/api/trading/kill-switch/preview", params={"accounts": ["fakeexch"]}).json()
    assert body["bots_to_stop"] == 2
    assert body["bots_error"] is None
    assert "bots_enabled" not in body["accounts"][0]


def test_kill_preview_reports_unknown_bot_count_as_null_when_store_unreadable(client, monkeypatch):
    from showme.bots import store as bot_store_module

    def _broken() -> None:
        raise OSError("bot store locked")

    monkeypatch.setattr(bot_store_module.BotStore, "fresh", classmethod(lambda cls: _broken()))
    body = client.get("/api/trading/kill-switch/preview", params={"accounts": ["fakeexch"]}).json()
    assert body["bots_to_stop"] is None
    assert "bot store locked" in body["bots_error"]
