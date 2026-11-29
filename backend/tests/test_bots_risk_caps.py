"""Per-bot risk caps: max_daily_loss (with a local-day latch) and max_order_value.

Network-free. The store is an in-memory fake, the broker is never touched
(the order-size resolver is patched), and the clock is the real local clock
so the day boundary is read the same way the runner reads it.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from showme.bots import runner as runner_mod
from showme.bots.record import BotRecord, ClosedTrade
from showme.bots.runner import BotRunner, daily_realized_net_pnl


def _rec(**overrides) -> BotRecord:
    base = dict(
        strategy_id="strat-1",
        credential_id="cred-1",
        exchange_id="binance",
        symbol="BTCUSDT",
        timeframe="1h",
    )
    base.update(overrides)
    return BotRecord(**base)


def _trade(exit_at: datetime, *, net: float | None, gross: float = 0.0,
           commission: float = 0.0, funding: float = 0.0) -> ClosedTrade:
    ts = exit_at.isoformat()
    return ClosedTrade(
        entry_timestamp=ts, exit_timestamp=ts, entry_price=100.0, exit_price=99.0,
        qty=1.0, pnl=gross, bar_index_entry=0, bar_index_exit=1,
        commission_paid=commission, funding_paid=funding, net_pnl=net,
    )


class _FakeStore:
    def __init__(self, rec: BotRecord) -> None:
        self.rec = rec
        self.saves: list[BotRecord] = []

    def get(self, bot_id: str) -> BotRecord:
        return self.rec

    def save(self, rec: BotRecord) -> BotRecord:
        self.rec = rec
        self.saves.append(rec)
        return rec


def _entry_event(price: float = 100.0) -> SimpleNamespace:
    return SimpleNamespace(bar_index=5, bar_time="2026-11-28T10:00:00+00:00",
                           kind="entry", price=price, reason=None)


def _guard(rec: BotRecord, store: _FakeStore, price: float = 100.0):
    return asyncio.run(BotRunner()._entry_risk_guard(
        bot_id="b", store=store, rec=rec, spec=None, df=None,
        broker=None, last_event=_entry_event(price=price),
    ))


# ── record fields ───────────────────────────────────────────────────────────


def test_caps_default_to_none_and_no_latch():
    rec = _rec()
    assert rec.max_daily_loss is None
    assert rec.max_order_value is None
    assert rec.risk_halt_date is None


@pytest.mark.parametrize("field", ["max_daily_loss", "max_order_value"])
@pytest.mark.parametrize("bad", [0, -5.0])
def test_caps_must_be_positive_when_set(field, bad):
    with pytest.raises(ValidationError):
        _rec(**{field: bad})


def test_caps_round_trip_through_json():
    rec = _rec(max_daily_loss=250.0, max_order_value=1000.0)
    back = BotRecord.from_json(rec.to_json())
    assert back.max_daily_loss == 250.0
    assert back.max_order_value == 1000.0


# ── daily realised PnL ─────────────────────────────────────────────────────


def test_daily_pnl_counts_only_trades_exited_today_local():
    today = datetime.now().astimezone()
    yesterday = today - timedelta(days=1)
    rec = _rec(closed_trades_log=[
        _trade(today, net=-120.0),
        _trade(today, net=-40.0),
        _trade(yesterday, net=-999.0),
    ])
    assert daily_realized_net_pnl(rec, today.date()) == pytest.approx(-160.0)


def test_daily_pnl_derives_net_for_legacy_rows_without_net_pnl():
    today = datetime.now().astimezone()
    rec = _rec(closed_trades_log=[
        _trade(today, net=None, gross=-50.0, commission=2.0, funding=1.0),
    ])
    assert daily_realized_net_pnl(rec, today.date()) == pytest.approx(-53.0)


def test_daily_pnl_is_zero_without_trades():
    assert daily_realized_net_pnl(_rec(), datetime.now().astimezone().date()) == 0.0


# ── entry guard ────────────────────────────────────────────────────────────


def test_guard_passes_when_no_caps_are_set():
    rec = _rec()
    store = _FakeStore(rec)
    assert _guard(rec, store) is None
    assert store.saves == []


def test_daily_loss_cap_halts_entries_and_latches_today():
    today = datetime.now().astimezone()
    rec = _rec(max_daily_loss=100.0, closed_trades_log=[_trade(today, net=-150.0)])
    store = _FakeStore(rec)
    reason = _guard(rec, store)
    assert reason is not None and "daily loss cap reached" in reason
    assert store.rec.risk_halt_date == today.date().isoformat()


def test_latched_bot_stays_halted_even_if_pnl_recovers():
    today = datetime.now().astimezone()
    rec = _rec(max_daily_loss=100.0, risk_halt_date=today.date().isoformat(),
               closed_trades_log=[])
    reason = _guard(rec, _FakeStore(rec))
    assert reason is not None and "halted until the next local day" in reason


def test_latch_from_a_previous_day_does_not_halt():
    yesterday = datetime.now().astimezone() - timedelta(days=1)
    rec = _rec(max_daily_loss=100.0, risk_halt_date=yesterday.date().isoformat())
    assert _guard(rec, _FakeStore(rec)) is None


def test_loss_inside_the_cap_does_not_halt():
    today = datetime.now().astimezone()
    rec = _rec(max_daily_loss=100.0, closed_trades_log=[_trade(today, net=-99.99)])
    assert _guard(rec, _FakeStore(rec)) is None


def test_order_value_cap_refuses_oversized_entry(monkeypatch):
    async def fake_qty(spec, df, broker, leverage=1.0, equity_override=None, symbol=None):
        return 12.0

    monkeypatch.setattr(runner_mod, "_resolve_quantity_async", fake_qty)
    rec = _rec(max_order_value=1000.0)
    reason = _guard(rec, _FakeStore(rec), price=100.0)
    assert reason is not None
    assert "1200.00 exceeds max_order_value 1000.00" in reason


def test_order_value_cap_allows_order_within_limit(monkeypatch):
    async def fake_qty(spec, df, broker, leverage=1.0, equity_override=None, symbol=None):
        return 9.5

    monkeypatch.setattr(runner_mod, "_resolve_quantity_async", fake_qty)
    rec = _rec(max_order_value=1000.0)
    assert _guard(rec, _FakeStore(rec), price=100.0) is None


def test_unresolvable_order_size_is_refused_not_passed(monkeypatch):
    async def broken(spec, df, broker, leverage=1.0, equity_override=None, symbol=None):
        raise RuntimeError("no equity")

    monkeypatch.setattr(runner_mod, "_resolve_quantity_async", broken)
    rec = _rec(max_order_value=1000.0)
    reason = _guard(rec, _FakeStore(rec))
    assert reason is not None and "cannot be verified" in reason


def test_risk_halt_date_is_server_owned_on_put():
    from showme.server_routes import bots as bots_routes

    assert "risk_halt_date" in bots_routes._PUT_STRIPPED_FIELDS

def test_put_keeps_stored_caps_when_omitted_and_clears_on_explicit_null():
    from types import SimpleNamespace
    from showme.server_routes.bots import _carry_stored_risk_state

    existing = SimpleNamespace(
        max_daily_loss=250.0, max_order_value=1000.0, risk_halt_date="2026-11-28",
    )
    omitted: dict = {"symbol": "BTCUSDT"}
    _carry_stored_risk_state(omitted, existing)
    assert omitted["max_daily_loss"] == 250.0
    assert omitted["max_order_value"] == 1000.0
    assert omitted["risk_halt_date"] == "2026-11-28"

    cleared: dict = {"max_daily_loss": None, "risk_halt_date": "2030-01-01"}
    _carry_stored_risk_state(cleared, existing)
    assert cleared["max_daily_loss"] is None
    assert cleared["max_order_value"] == 1000.0
    assert cleared["risk_halt_date"] == "2026-11-28"
