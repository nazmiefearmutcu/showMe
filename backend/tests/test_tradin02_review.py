"""Adversarial-review regressions for the trading finish pass (wave 4).

* A vendor payload that is not a row list is an error, never a silent empty
  book (the brief forbids empty positions when the vendor did not answer).
* MFI follows the textbook definition: no negative money flow in the window is
  100, a flat window has no ratio and is a gap.

All network traffic goes through httpx.MockTransport; nothing reaches the network.
"""
from __future__ import annotations

import asyncio
from typing import Any

import httpx
import numpy as np
import pandas as pd
import pytest

from showme.brokers.angel_one import AngelOneBroker
from showme.brokers.base import BrokerError
from showme.brokers.dhan import DhanBroker
from showme.brokers.rest_base import expect_rows
from showme.engine.indicators.mfi import mfi_series

DHAN = {"client_id": "1000000001", "access_token": "test-token"}
ANGEL = {"api_key": "test-key", "access_token": "test-token"}


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


def _fixed(body: Any) -> httpx.MockTransport:
    return httpx.MockTransport(lambda request: httpx.Response(200, json=body))


# ── expect_rows ──────────────────────────────────────────────────────────


def test_expect_rows_empty_payloads_are_an_empty_book():
    assert expect_rows(None, "x") == []
    assert expect_rows({}, "x") == []
    assert expect_rows("", "x") == []


def test_expect_rows_keeps_dict_rows_and_drops_stray_scalars():
    assert expect_rows([{"a": 1}, "junk", 3, {"b": 2}], "x") == [{"a": 1}, {"b": 2}]


def test_expect_rows_rejects_an_error_object_instead_of_returning_no_rows():
    with pytest.raises(BrokerError, match="unexpected payload"):
        expect_rows({"error": "Not authenticated"}, "ibkr positions")


# ── adapters: vendor error object is an error, not an empty book ────────


def test_dhan_positions_error_object_raises_instead_of_empty_positions():
    broker = DhanBroker(secrets=DHAN, transport=_fixed({"errorCode": "DH-901", "errorMessage": "bad token"}))
    with pytest.raises(BrokerError):
        _run(broker.list_positions())


def test_dhan_positions_empty_list_is_still_an_empty_book():
    broker = DhanBroker(secrets=DHAN, transport=_fixed([]))
    assert _run(broker.list_positions()) == []


def test_dhan_orders_error_object_raises_instead_of_empty_orders():
    broker = DhanBroker(secrets=DHAN, transport=_fixed({"message": "rate limited"}))
    with pytest.raises(BrokerError):
        _run(broker.list_orders())


def test_angel_positions_error_data_object_raises_instead_of_empty_positions():
    broker = AngelOneBroker(secrets=ANGEL, transport=_fixed({"status": True, "data": {"error": "x"}}))
    with pytest.raises(BrokerError):
        _run(broker.list_positions())


# ── MFI: textbook behaviour at the edges ────────────────────────────────


def _bars(closes: list[float]) -> pd.DataFrame:
    close = pd.Series(closes, dtype=float)
    return pd.DataFrame({"high": close, "low": close, "close": close, "volume": 1.0})


def test_mfi_with_only_rising_typical_prices_is_100_not_a_gap():
    out = mfi_series(_bars([10.0 + i for i in range(30)]), 14)
    assert out.iloc[-1] == pytest.approx(100.0)
    assert out.iloc[20:].notna().all()


def test_mfi_with_only_falling_typical_prices_is_0():
    out = mfi_series(_bars([100.0 - i for i in range(30)]), 14)
    assert out.iloc[-1] == pytest.approx(0.0)


def test_mfi_flat_window_has_no_ratio_and_stays_a_gap():
    out = mfi_series(_bars([50.0] * 30), 14)
    assert out.iloc[-1] != out.iloc[-1]  # NaN


def test_mfi_mixed_window_matches_the_textbook_formula():
    closes = [10.0, 11.0, 10.5, 12.0, 11.0, 13.0, 12.5, 14.0, 13.0, 15.0, 14.5, 16.0, 15.0, 17.0, 16.0]
    df = _bars(closes)
    tp = df["close"]
    flow = tp * df["volume"]
    diff = tp.diff()
    pos = flow.where(diff > 0, 0.0).rolling(5).sum()
    neg = flow.where(diff < 0, 0.0).rolling(5).sum()
    expected = 100.0 - 100.0 / (1.0 + pos.iloc[-1] / neg.iloc[-1])
    assert mfi_series(df, 5).iloc[-1] == pytest.approx(expected)
    assert np.isfinite(mfi_series(df, 5).dropna()).all()


# ── order price guard: an unpriced LIMIT/STOP is never sent as 0 ───────


def _recording(sent: list[httpx.Request]) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(200, json={"orderId": "1"})

    return httpx.MockTransport(handler)


def test_limit_order_without_a_price_is_refused_before_any_request_is_sent():
    from showme.brokers.base import OrderSide, OrderType
    from showme.brokers.rest_base import check_prices

    sent: list[httpx.Request] = []
    broker = DhanBroker(secrets=DHAN, permissions=("trade",), transport=_recording(sent))
    with pytest.raises(BrokerError, match="positive limit price"):
        _run(broker.submit_order(symbol="NSE_EQ:1333", side=OrderSide.BUY, quantity=1,
                                 order_type=OrderType.LIMIT, limit_price=None))
    assert sent == []
    with pytest.raises(BrokerError, match="positive limit price"):
        check_prices(OrderType.LIMIT, 0.0, None)
    with pytest.raises(BrokerError, match="positive stop price"):
        check_prices(OrderType.STOP, 10.0, None)
    check_prices(OrderType.MARKET, None, None)  # market needs no price


def test_trade_permission_is_checked_before_the_price_guard():
    from showme.brokers.base import NotSupported, OrderSide, OrderType

    broker = DhanBroker(secrets=DHAN, permissions=("read",), transport=_recording([]))
    with pytest.raises(NotSupported):
        _run(broker.submit_order(symbol="NSE_EQ:1333", side=OrderSide.BUY, quantity=1,
                                 order_type=OrderType.LIMIT, limit_price=None))
