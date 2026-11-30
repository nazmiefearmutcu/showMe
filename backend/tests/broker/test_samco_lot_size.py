"""Samco lot size from Samco's public scrip master. Network-free: httpx.MockTransport only.

The master is a keyless CSV (exchange, tradingSymbol, lotSize). An order names
EXCHANGE:TRADINGSYMBOL, so the lot size is looked up by that pair. A master that cannot be
read or a symbol it does not list fails closed: the gate refuses the quantity.
"""

from __future__ import annotations

import asyncio

import httpx
import pytest
from fastapi import HTTPException

from showme.brokers import public_master
from showme.brokers.base import BrokerError
from showme.brokers.public_master import MasterSymbolError
from showme.brokers.samco import SCRIP_MASTER_URL, SamcoBroker
from showme.server_routes.broker import _enforce_venue_lot_size, _equity_order_gate

SAMCO_SECRETS = {"session_token": "t"}

MASTER_CSV = (
    "exchange,exchangeSegment,symbolCode,tradingSymbol,name,lastPrice,instrument,lotSize,strikePrice,expiryDate,tickSize\n"
    "NSE,nse_cm,3045_NSE,SBIN-EQ,SBIN,800.00,EQ,1,,,0.05\n"
    "NFO,nse_fo,35000_NFO,NIFTY25JANFUT,NIFTY,22000.00,FUTIDX,75,,30-JAN-2025,0.05\n"
    "NSE,nse_cm,9999_NSE,ZEROLOT-EQ,ZERO,10.00,EQ,0,,,0.05\n"
    "NSE,nse_cm,8888_NSE,BLANKLOT-EQ,BLANK,10.00,EQ,,,,0.05\n"
    "BSE,bse_cm,500_BSE,SBIN-EQ,SBIN,800.00,EQ,1,,,0.05\n"
)


@pytest.fixture(autouse=True)
def _reset_master_cache():
    public_master.clear_master_cache()
    yield
    public_master.clear_master_cache()


def _transport(body: bytes | str, status: int = 200, calls: list[str] | None = None):
    payload = body.encode("utf-8") if isinstance(body, str) else body

    def handler(request: httpx.Request) -> httpx.Response:
        if calls is not None:
            calls.append(str(request.url))
        return httpx.Response(status, content=payload)

    return httpx.MockTransport(handler)


def _samco(body: bytes | str = MASTER_CSV, status: int = 200, calls: list[str] | None = None) -> SamcoBroker:
    return SamcoBroker(secrets=SAMCO_SECRETS, transport=_transport(body, status, calls))


def test_samco_master_url_is_the_published_scrip_master():
    assert SCRIP_MASTER_URL == "https://developers.stocknote.com/doc/ScripMaster.csv"


def test_samco_reads_the_lot_size_by_exchange_and_trading_symbol():
    meta = asyncio.run(_samco().instrument_meta("NFO:NIFTY25JANFUT"))
    assert meta["lot_size"] == 75.0
    assert meta["symbol"] == "NFO:NIFTY25JANFUT"
    assert meta["trading_symbol"] == "NIFTY25JANFUT"
    assert meta["source"].startswith("samco public scrip master")


def test_samco_same_trading_symbol_on_another_exchange_is_its_own_record():
    meta = asyncio.run(_samco().instrument_meta("BSE:SBIN-EQ"))
    assert meta["lot_size"] == 1.0
    assert meta["symbol"] == "BSE:SBIN-EQ"


def test_samco_symbol_match_is_case_insensitive_and_trims_spaces():
    meta = asyncio.run(_samco().instrument_meta(" nse : sbin-eq "))
    assert meta["symbol"] == "NSE:SBIN-EQ"
    assert meta["lot_size"] == 1.0


def test_samco_master_is_fetched_once_for_the_day():
    calls: list[str] = []
    broker = _samco(calls=calls)
    asyncio.run(broker.instrument_meta("NSE:SBIN-EQ"))
    asyncio.run(broker.instrument_meta("NFO:NIFTY25JANFUT"))
    assert calls == [SCRIP_MASTER_URL]


def test_samco_symbol_listed_nowhere_fails_closed():
    with pytest.raises(BrokerError, match="not in the instrument master"):
        asyncio.run(_samco().instrument_meta("NSE:NOTLISTED-EQ"))


def test_samco_symbol_without_an_exchange_is_a_bad_request():
    with pytest.raises(MasterSymbolError):
        asyncio.run(_samco().instrument_meta("SBIN-EQ"))
    with pytest.raises(MasterSymbolError):
        asyncio.run(_samco().instrument_meta(":SBIN-EQ"))


def test_samco_zero_or_blank_lot_size_is_refused():
    with pytest.raises(BrokerError, match="no lot size"):
        asyncio.run(_samco().instrument_meta("NSE:ZEROLOT-EQ"))
    with pytest.raises(BrokerError, match="no lot size"):
        asyncio.run(_samco().instrument_meta("NSE:BLANKLOT-EQ"))


def test_samco_master_http_error_is_refused():
    with pytest.raises(BrokerError, match="HTTP 503"):
        asyncio.run(_samco(status=503).instrument_meta("NSE:SBIN-EQ"))


def test_samco_master_with_an_unexpected_layout_is_refused():
    with pytest.raises(BrokerError, match="unexpected layout"):
        asyncio.run(_samco("symbol,price\nSBIN,1\n").instrument_meta("NSE:SBIN-EQ"))


def test_samco_master_that_is_not_text_is_refused():
    with pytest.raises(BrokerError, match="not readable text"):
        asyncio.run(_samco(b"\xff\xfe\x00garbage").instrument_meta("NSE:SBIN-EQ"))


def test_samco_gate_refuses_an_off_lot_derivative_quantity():
    with pytest.raises(HTTPException) as exc:
        asyncio.run(_enforce_venue_lot_size(_samco(), "NFO:NIFTY25JANFUT", 50))
    assert exc.value.status_code == 400
    assert "lot size 75" in str(exc.value.detail)


def test_samco_gate_passes_a_lot_multiple_and_reports_checked():
    assert asyncio.run(_enforce_venue_lot_size(_samco(), "NFO:NIFTY25JANFUT", 150)) is True


def test_samco_gate_fails_closed_when_the_master_is_unreachable():
    with pytest.raises(HTTPException) as exc:
        asyncio.run(_enforce_venue_lot_size(_samco(status=500), "NSE:SBIN-EQ", 1))
    assert exc.value.status_code == 503


def test_samco_gate_refuses_an_unlisted_symbol_instead_of_passing_it():
    with pytest.raises(HTTPException) as exc:
        asyncio.run(_enforce_venue_lot_size(_samco(), "NSE:NOTLISTED-EQ", 1))
    assert exc.value.status_code == 503


def test_samco_submit_gate_marks_verified_when_the_master_publishes_the_lot():
    lot_check: dict[str, str] = {}
    asyncio.run(_equity_order_gate(_samco(), "NFO:NIFTY25JANFUT", 75, "intraday", lot_check))
    assert lot_check == {"lot_size_check": "verified"}
