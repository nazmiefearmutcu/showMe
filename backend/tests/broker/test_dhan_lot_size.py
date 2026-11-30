"""Dhan lot sizes from the public security master. Network-free: httpx.MockTransport only."""

from __future__ import annotations

import asyncio

import httpx
import pytest
from fastapi import HTTPException

from showme.brokers import dhan as dhan_mod
from showme.brokers.base import BrokerError
from showme.server_routes.broker import _enforce_venue_lot_size

MASTER = (
    "SEM_EXM_EXCH_ID,SEM_SEGMENT,SEM_SMST_SECURITY_ID,SEM_TRADING_SYMBOL,SEM_LOT_UNITS\n"
    "NSE,E,1333,HDFCBANK,1\n"
    "NSE,D,35000,NIFTY,75\n"
    "NSE,E,2222,ZEROLOT,0\n"
    "BSE,E,500180,HDFCBANK,1\n"
)


@pytest.fixture(autouse=True)
def _reset_cache():
    dhan_mod._scrip_cache.update(at=0.0, rows=None)
    yield
    dhan_mod._scrip_cache.update(at=0.0, rows=None)


def _transport(status: int = 200, body: str = MASTER, calls: list | None = None):
    def handler(request: httpx.Request) -> httpx.Response:
        if calls is not None:
            calls.append(str(request.url))
        return httpx.Response(status, text=body)

    return httpx.MockTransport(handler)


def _broker(transport):
    return dhan_mod.DhanBroker(secrets={"client_id": "c", "access_token": "t"}, transport=transport)


def test_instrument_meta_reads_the_lot_size_for_a_listed_equity():
    meta = asyncio.run(_broker(_transport()).instrument_meta("NSE_EQ:1333"))
    assert meta["lot_size"] == 1.0
    assert meta["trading_symbol"] == "HDFCBANK"
    assert meta["source"].startswith("dhan public security master")


def test_derivative_segment_reads_its_own_lot_size():
    meta = asyncio.run(_broker(_transport()).instrument_meta("NSE_FNO:35000"))
    assert meta["lot_size"] == 75.0


def test_the_master_is_fetched_once_and_cached_for_the_day():
    calls: list[str] = []
    broker = _broker(_transport(calls=calls))
    asyncio.run(broker.instrument_meta("NSE_EQ:1333"))
    asyncio.run(broker.instrument_meta("NSE_FNO:35000"))
    assert calls == [dhan_mod.SCRIP_MASTER_URL]


def test_an_instrument_absent_from_the_master_fails_closed():
    with pytest.raises(BrokerError, match="not in the instrument master"):
        asyncio.run(_broker(_transport()).instrument_meta("NSE_EQ:9999"))


def test_a_row_without_a_lot_size_is_refused_not_passed():
    with pytest.raises(BrokerError, match="no lot size"):
        asyncio.run(_broker(_transport()).instrument_meta("NSE_EQ:2222"))


def test_exchange_is_part_of_the_key():
    with pytest.raises(BrokerError):
        asyncio.run(_broker(_transport()).instrument_meta("NSE_EQ:500180"))
    meta = asyncio.run(_broker(_transport()).instrument_meta("BSE_EQ:500180"))
    assert meta["lot_size"] == 1.0


def test_unknown_segment_and_bad_symbol_are_refused():
    with pytest.raises(BrokerError, match="unknown exchange segment"):
        asyncio.run(_broker(_transport()).instrument_meta("NSE_XYZ:1333"))
    with pytest.raises(BrokerError, match="EXCHANGE_SEGMENT"):
        asyncio.run(_broker(_transport()).instrument_meta("1333"))


def test_unexpected_master_layout_is_refused():
    with pytest.raises(BrokerError, match="unexpected layout"):
        asyncio.run(_broker(_transport(body="FOO,BAR\n1,2\n")).instrument_meta("NSE_EQ:1333"))


def test_http_error_from_the_master_is_refused():
    with pytest.raises(BrokerError, match="HTTP 500"):
        asyncio.run(_broker(_transport(status=500)).instrument_meta("NSE_EQ:1333"))


def test_gate_refuses_a_derivative_quantity_off_the_dhan_lot():
    broker = _broker(_transport())
    with pytest.raises(HTTPException) as exc:
        asyncio.run(_enforce_venue_lot_size(broker, "NSE_FNO:35000", 50))
    assert exc.value.status_code == 400
    assert "lot size 75" in str(exc.value.detail)


def test_gate_passes_a_lot_multiple_and_reports_checked():
    broker = _broker(_transport())
    assert asyncio.run(_enforce_venue_lot_size(broker, "NSE_FNO:35000", 150)) is True


def test_gate_fails_closed_when_the_master_cannot_be_read():
    broker = _broker(_transport(status=503))
    with pytest.raises(HTTPException) as exc:
        asyncio.run(_enforce_venue_lot_size(broker, "NSE_EQ:1333", 1))
    assert exc.value.status_code == 503


def test_a_byte_order_mark_on_the_master_still_indexes():
    meta = asyncio.run(_broker(_transport(body="\ufeff" + MASTER)).instrument_meta("NSE_EQ:1333"))
    assert meta["lot_size"] == 1.0


def test_a_malformed_dhan_symbol_is_a_value_error_not_a_broker_outage():
    with pytest.raises(ValueError):
        asyncio.run(_broker(_transport()).instrument_meta("1333"))


def test_gate_reports_a_malformed_dhan_symbol_as_a_bad_request():
    with pytest.raises(HTTPException) as exc:
        asyncio.run(_enforce_venue_lot_size(_broker(_transport()), "1333", 1))
    assert exc.value.status_code == 400


def test_gate_does_not_claim_verified_for_a_record_without_an_increment():
    class EmptyRecord:
        name = "fake"

        async def instrument_meta(self, symbol):
            return {"lot_size": None, "min_order_size": None}

    assert asyncio.run(_enforce_venue_lot_size(EmptyRecord(), "X", 3)) is False


def test_gate_reports_verified_for_a_published_increment():
    class Published:
        name = "fake"

        async def instrument_meta(self, symbol):
            return {"lot_size": 5.0, "min_order_size": None}

    assert asyncio.run(_enforce_venue_lot_size(Published(), "X", 10)) is True
