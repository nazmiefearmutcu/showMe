"""PaperBroker fee and slippage extension: defaults unchanged, friction applied when set."""
from __future__ import annotations

import asyncio

import pytest

from showme.brokers.base import BrokerError, OrderSide, OrderType
from showme.brokers.paper import PaperBroker


def _run(coro):
    return asyncio.run(coro)


def test_default_broker_stays_frictionless():
    broker = PaperBroker(10_000.0)
    order = _run(
        broker.submit_order(symbol="BTC-USD", side=OrderSide.BUY, quantity=2, order_type=OrderType.MARKET, notes="last:100")
    )
    assert order.avg_fill_price == 100.0
    assert broker.cash == pytest.approx(9_800.0)
    assert broker.fees_paid == 0.0


def test_buy_pays_slippage_above_reference_and_fee_on_notional():
    broker = PaperBroker(10_000.0, fee_bps=10, slippage_bps=50)
    order = _run(
        broker.submit_order(symbol="ETH-USD", side=OrderSide.BUY, quantity=10, order_type=OrderType.MARKET, notes="last:100")
    )
    assert order.avg_fill_price == pytest.approx(100.5)
    notional = 10 * 100.5
    fee = notional * 10 / 10_000
    assert broker.fees_paid == pytest.approx(fee)
    assert broker.cash == pytest.approx(10_000 - notional - fee)


def test_sell_slippage_is_adverse_below_reference():
    broker = PaperBroker(10_000.0, slippage_bps=100)
    _run(broker.submit_order(symbol="X", side=OrderSide.BUY, quantity=10, order_type=OrderType.MARKET, notes="last:100"))
    order = _run(broker.submit_order(symbol="X", side=OrderSide.SELL, quantity=10, order_type=OrderType.MARKET, notes="last:100"))
    assert order.avg_fill_price == pytest.approx(99.0)


def test_negative_friction_is_rejected():
    with pytest.raises(BrokerError):
        PaperBroker(1_000.0, fee_bps=-1)
