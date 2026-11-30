"""Lot sizes for Upstox, Fyers, Angel One and Kotak. Network-free: httpx.MockTransport only.

Each venue's public instrument master gives the lot size. A master that cannot be read
or a symbol it does not list fails closed (the gate refuses the quantity). Kotak's master
is served only inside its signed session, so its lot size is reported not_published with
that reason rather than guessed.
"""

from __future__ import annotations

import asyncio
import gzip
import json

import httpx
import pytest
from fastapi import HTTPException

from showme.brokers import angel_one as angel_mod
from showme.brokers import fyers as fyers_mod
from showme.brokers import public_master
from showme.brokers import upstox as upstox_mod
from showme.brokers.angel_one import AngelOneBroker
from showme.brokers.base import BrokerError, NotSupported
from showme.brokers.fyers import FyersBroker
from showme.brokers.kotak import KotakBroker
from showme.brokers.public_master import MasterSymbolError
from showme.brokers.upstox import UpstoxBroker
from showme.server_routes.broker import _enforce_venue_lot_size, _equity_order_gate

UPSTOX_ROWS = [
    {"instrument_key": "NSE_EQ|INE062A01020", "lot_size": 1, "trading_symbol": "SBIN"},
    {"instrument_key": "NSE_FO|35000", "lot_size": 75, "trading_symbol": "NIFTY FUT"},
    {"instrument_key": "NSE_EQ|INE000ZERO01", "lot_size": 0, "trading_symbol": "ZEROLOT"},
]
FYERS_CM = {
    "NSE:SBIN-EQ": {"minLotSize": 1, "exSymbol": "SBIN"},
    "BSE:SENSEX-INDEX": {"minLotSize": 10, "exSymbol": "SENSEX"},
}
FYERS_FO = {"NSE:NIFTY25JANFUT": {"minLotSize": 75, "exSymbol": "NIFTY"}}
ANGEL_ROWS = [
    {"token": "3045", "symbol": "SBIN-EQ", "name": "SBIN", "exch_seg": "NSE", "lotsize": "1"},
    {"token": "35000", "symbol": "NIFTY25JANFUT", "name": "NIFTY", "exch_seg": "NFO", "lotsize": "75"},
    {"token": "9999", "symbol": "ZEROLOT", "name": "ZERO", "exch_seg": "NSE", "lotsize": "0"},
]


@pytest.fixture(autouse=True)
def _reset_master_cache():
    public_master.clear_master_cache()
    yield
    public_master.clear_master_cache()


def _route(routes: dict[str, tuple[int, bytes]], calls: list[str] | None = None):
    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if calls is not None:
            calls.append(url)
        status, body = routes.get(url, (404, b"not found"))
        return httpx.Response(status, content=body)

    return httpx.MockTransport(handler)


def _gz(obj) -> bytes:
    return gzip.compress(json.dumps(obj).encode("utf-8"))


def _raw(obj) -> bytes:
    return json.dumps(obj).encode("utf-8")


# ── Upstox ───────────────────────────────────────────────────────────────────


def _upstox(routes, calls=None) -> UpstoxBroker:
    return UpstoxBroker(secrets={"access_token": "t"}, transport=_route(routes, calls))


UPSTOX_ROUTES = {upstox_mod.INSTRUMENT_MASTER_URL: (200, _gz(UPSTOX_ROWS))}


def test_upstox_reads_the_lot_size_from_the_gzipped_public_master():
    meta = asyncio.run(_upstox(UPSTOX_ROUTES).instrument_meta("NSE_FO|35000"))
    assert meta["lot_size"] == 75.0
    assert meta["trading_symbol"] == "NIFTY FUT"
    assert meta["source"].startswith("upstox public instrument master")


def test_upstox_accepts_a_plain_json_master_too():
    routes = {upstox_mod.INSTRUMENT_MASTER_URL: (200, _raw(UPSTOX_ROWS))}
    assert asyncio.run(_upstox(routes).instrument_meta("NSE_EQ|INE062A01020"))["lot_size"] == 1.0


def test_upstox_master_is_fetched_once_for_the_day():
    calls: list[str] = []
    broker = _upstox(UPSTOX_ROUTES, calls)
    asyncio.run(broker.instrument_meta("NSE_EQ|INE062A01020"))
    asyncio.run(broker.instrument_meta("NSE_FO|35000"))
    assert calls == [upstox_mod.INSTRUMENT_MASTER_URL]


def test_upstox_key_not_in_the_master_fails_closed():
    with pytest.raises(BrokerError, match="not in the instrument master"):
        asyncio.run(_upstox(UPSTOX_ROUTES).instrument_meta("NSE_EQ|NOPE"))


def test_upstox_row_without_a_lot_size_is_refused():
    with pytest.raises(BrokerError, match="no lot size"):
        asyncio.run(_upstox(UPSTOX_ROUTES).instrument_meta("NSE_EQ|INE000ZERO01"))


def test_upstox_symbol_without_a_pipe_is_a_bad_request_not_an_outage():
    with pytest.raises(MasterSymbolError):
        asyncio.run(_upstox(UPSTOX_ROUTES).instrument_meta("SBIN"))
    assert issubclass(MasterSymbolError, ValueError)


def test_upstox_master_http_error_is_refused():
    routes = {upstox_mod.INSTRUMENT_MASTER_URL: (503, b"down")}
    with pytest.raises(BrokerError, match="HTTP 503"):
        asyncio.run(_upstox(routes).instrument_meta("NSE_EQ|INE062A01020"))


def test_upstox_unexpected_layout_is_refused():
    routes = {upstox_mod.INSTRUMENT_MASTER_URL: (200, _gz([{"foo": 1}]))}
    with pytest.raises(BrokerError, match="unexpected layout"):
        asyncio.run(_upstox(routes).instrument_meta("NSE_EQ|INE062A01020"))


def test_upstox_corrupt_gzip_is_refused():
    routes = {upstox_mod.INSTRUMENT_MASTER_URL: (200, b"\x1f\x8bnot-really-gzip")}
    with pytest.raises(BrokerError):
        asyncio.run(_upstox(routes).instrument_meta("NSE_EQ|INE062A01020"))


def test_upstox_gate_refuses_an_off_lot_quantity():
    with pytest.raises(HTTPException) as exc:
        asyncio.run(_enforce_venue_lot_size(_upstox(UPSTOX_ROUTES), "NSE_FO|35000", 50))
    assert exc.value.status_code == 400
    assert "lot size 75" in str(exc.value.detail)


def test_upstox_gate_passes_a_lot_multiple_and_reports_checked():
    assert asyncio.run(_enforce_venue_lot_size(_upstox(UPSTOX_ROUTES), "NSE_FO|35000", 150)) is True


def test_upstox_gate_fails_closed_when_the_master_is_unreachable():
    routes = {upstox_mod.INSTRUMENT_MASTER_URL: (500, b"")}
    with pytest.raises(HTTPException) as exc:
        asyncio.run(_enforce_venue_lot_size(_upstox(routes), "NSE_EQ|INE062A01020", 1))
    assert exc.value.status_code == 503


# ── Fyers ────────────────────────────────────────────────────────────────────


def _fyers(routes, calls=None) -> FyersBroker:
    return FyersBroker(secrets={"app_id": "A-100", "access_token": "t"}, transport=_route(routes, calls))


FYERS_ROUTES = {
    fyers_mod.SYMBOL_MASTER_BASE + "NSE_CM_sym_master.json": (200, _raw(FYERS_CM)),
    fyers_mod.SYMBOL_MASTER_BASE + "NSE_FO_sym_master.json": (200, _raw(FYERS_FO)),
    fyers_mod.SYMBOL_MASTER_BASE + "BSE_CM_sym_master.json": (200, _raw(FYERS_CM)),
}


def test_fyers_reads_minlotsize_from_the_equity_segment_file():
    meta = asyncio.run(_fyers(FYERS_ROUTES).instrument_meta("NSE:SBIN-EQ"))
    assert meta["lot_size"] == 1.0
    assert meta["trading_symbol"] == "SBIN"
    assert meta["source"].startswith("fyers public symbol master")


def test_fyers_derivative_is_found_in_the_fo_file_after_cm_misses():
    calls: list[str] = []
    meta = asyncio.run(_fyers(FYERS_ROUTES, calls).instrument_meta("NSE:NIFTY25JANFUT"))
    assert meta["lot_size"] == 75.0
    assert calls == [
        fyers_mod.SYMBOL_MASTER_BASE + "NSE_CM_sym_master.json",
        fyers_mod.SYMBOL_MASTER_BASE + "NSE_FO_sym_master.json",
    ]


def test_fyers_bse_symbol_reads_the_bse_file():
    calls: list[str] = []
    meta = asyncio.run(_fyers(FYERS_ROUTES, calls).instrument_meta("BSE:SENSEX-INDEX"))
    assert meta["lot_size"] == 10.0
    assert calls == [fyers_mod.SYMBOL_MASTER_BASE + "BSE_CM_sym_master.json"]


def test_fyers_masters_are_cached_per_segment_file():
    calls: list[str] = []
    broker = _fyers(FYERS_ROUTES, calls)
    asyncio.run(broker.instrument_meta("NSE:SBIN-EQ"))
    asyncio.run(broker.instrument_meta("NSE:SBIN-EQ"))
    assert calls == [fyers_mod.SYMBOL_MASTER_BASE + "NSE_CM_sym_master.json"]


def test_fyers_symbol_listed_nowhere_fails_closed():
    with pytest.raises(BrokerError, match="not in the instrument master"):
        asyncio.run(_fyers(FYERS_ROUTES).instrument_meta("NSE:NOPE-EQ"))


def test_fyers_unknown_exchange_or_bare_symbol_is_a_bad_request():
    with pytest.raises(MasterSymbolError):
        asyncio.run(_fyers(FYERS_ROUTES).instrument_meta("NYSE:AAPL"))
    with pytest.raises(MasterSymbolError):
        asyncio.run(_fyers(FYERS_ROUTES).instrument_meta("SBIN-EQ"))


def test_fyers_row_without_a_lot_size_is_refused():
    routes = {fyers_mod.SYMBOL_MASTER_BASE + "NSE_CM_sym_master.json": (200, _raw({"NSE:ZERO-EQ": {"minLotSize": 0}}))}
    with pytest.raises(BrokerError, match="no lot size"):
        asyncio.run(_fyers(routes).instrument_meta("NSE:ZERO-EQ"))


def test_fyers_layout_without_minlotsize_is_refused():
    routes = {fyers_mod.SYMBOL_MASTER_BASE + "NSE_CM_sym_master.json": (200, _raw({"NSE:SBIN-EQ": {"lot": 1}}))}
    with pytest.raises(BrokerError, match="unexpected layout"):
        asyncio.run(_fyers(routes).instrument_meta("NSE:SBIN-EQ"))


def test_fyers_missing_segment_file_fails_closed():
    with pytest.raises(BrokerError, match="HTTP 404"):
        asyncio.run(_fyers({}).instrument_meta("NSE:SBIN-EQ"))


def test_fyers_gate_refuses_an_off_lot_derivative_quantity():
    with pytest.raises(HTTPException) as exc:
        asyncio.run(_enforce_venue_lot_size(_fyers(FYERS_ROUTES), "NSE:NIFTY25JANFUT", 100))
    assert exc.value.status_code == 400


# ── Angel One ────────────────────────────────────────────────────────────────


def _angel(routes, calls=None) -> AngelOneBroker:
    return AngelOneBroker(secrets={"api_key": "k", "access_token": "t"}, transport=_route(routes, calls))


ANGEL_ROUTES = {angel_mod.SCRIP_MASTER_URL: (200, _raw(ANGEL_ROWS))}


def test_angel_one_reads_lotsize_by_exchange_token_and_symbol():
    meta = asyncio.run(_angel(ANGEL_ROUTES).instrument_meta("NSE|3045|SBIN-EQ"))
    assert meta["lot_size"] == 1.0
    assert meta["symbol"] == "NSE|3045|SBIN-EQ"
    assert meta["source"].startswith("angel one public scrip master")


def test_angel_one_derivative_uses_its_own_lot_size():
    meta = asyncio.run(_angel(ANGEL_ROUTES).instrument_meta("NFO|35000|NIFTY25JANFUT"))
    assert meta["lot_size"] == 75.0


def test_angel_one_all_three_parts_must_match():
    with pytest.raises(BrokerError, match="not in the instrument master"):
        asyncio.run(_angel(ANGEL_ROUTES).instrument_meta("NSE|9999|SBIN-EQ"))
    with pytest.raises(BrokerError, match="not in the instrument master"):
        asyncio.run(_angel(ANGEL_ROUTES).instrument_meta("BSE|3045|SBIN-EQ"))


def test_angel_one_master_is_fetched_once_for_the_day():
    calls: list[str] = []
    broker = _angel(ANGEL_ROUTES, calls)
    asyncio.run(broker.instrument_meta("NSE|3045|SBIN-EQ"))
    asyncio.run(broker.instrument_meta("NFO|35000|NIFTY25JANFUT"))
    assert calls == [angel_mod.SCRIP_MASTER_URL]


def test_angel_one_malformed_key_is_a_bad_request():
    with pytest.raises(MasterSymbolError):
        asyncio.run(_angel(ANGEL_ROUTES).instrument_meta("NSE|3045"))
    with pytest.raises(MasterSymbolError):
        asyncio.run(_angel(ANGEL_ROUTES).instrument_meta("NSE||SBIN-EQ"))


def test_angel_one_zero_lot_is_refused():
    with pytest.raises(BrokerError, match="no lot size"):
        asyncio.run(_angel(ANGEL_ROUTES).instrument_meta("NSE|9999|ZEROLOT"))


def test_angel_one_unexpected_layout_is_refused():
    routes = {angel_mod.SCRIP_MASTER_URL: (200, _raw([{"token": "1"}]))}
    with pytest.raises(BrokerError, match="unexpected layout"):
        asyncio.run(_angel(routes).instrument_meta("NSE|1|X"))


def test_angel_one_matches_a_mixed_case_master_symbol_against_the_upper_cased_order_key():
    # The submit route upper-cases the order symbol; the master spells some symbols in lower case.
    routes = {angel_mod.SCRIP_MASTER_URL: (200, _raw([
        {"token": "1234", "symbol": "Abc-Eq", "name": "ABC", "exch_seg": "NSE", "lotsize": "5"},
    ]))}
    meta = asyncio.run(_angel(routes).instrument_meta("NSE|1234|ABC-EQ"))
    assert meta["lot_size"] == 5.0


def test_shared_master_loader_parses_off_the_event_loop_thread():
    import threading

    seen: list[str] = []

    def parse(body: bytes):
        seen.append(threading.current_thread().name)
        return {"ok": True}

    routes = {"https://masters.test/x.json": (200, b"{}")}
    index = asyncio.run(
        public_master.load_master("test:offloop", "https://masters.test/x.json", parse, label="t",
                                  transport=_route(routes))
    )
    assert index == {"ok": True}
    assert seen and seen[0] != threading.current_thread().name


def test_angel_one_master_unreachable_fails_closed_in_the_gate():
    with pytest.raises(HTTPException) as exc:
        asyncio.run(_enforce_venue_lot_size(_angel({}), "NSE|3045|SBIN-EQ", 1))
    assert exc.value.status_code == 503


def test_angel_one_gate_refuses_an_off_lot_derivative_quantity():
    with pytest.raises(HTTPException) as exc:
        asyncio.run(_enforce_venue_lot_size(_angel(ANGEL_ROUTES), "NFO|35000|NIFTY25JANFUT", 60))
    assert exc.value.status_code == 400
    assert "lot size 75" in str(exc.value.detail)


# ── Kotak (session-gated master: not_published with the reason) ─────────────


def _kotak() -> KotakBroker:
    return KotakBroker(secrets={"auth_token": "t", "sid": "s", "base_url": "https://kotak.example"})


def test_kotak_publishes_no_lot_size_to_the_adapter():
    with pytest.raises(NotSupported, match="signed Kotak Neo session"):
        asyncio.run(_kotak().instrument_meta("NSE:11536"))


def test_kotak_gate_reports_not_published_with_the_reason_and_does_not_guess():
    reason: dict[str, str] = {}
    assert asyncio.run(_enforce_venue_lot_size(_kotak(), "NSE:11536", 3, reason)) is False
    assert "signed Kotak Neo session" in reason["lot_size_reason"]


def test_kotak_submit_gate_marks_the_quantity_not_published_not_verified():
    lot_check: dict[str, str] = {}
    asyncio.run(_equity_order_gate(_kotak(), "NSE:11536", 3, "delivery", lot_check))
    assert lot_check["lot_size_check"] == "not_published"
    assert "signed Kotak Neo session" in lot_check["lot_size_reason"]


def test_upstox_submit_gate_marks_verified_when_the_master_publishes_the_lot():
    lot_check: dict[str, str] = {}
    asyncio.run(_equity_order_gate(_upstox(UPSTOX_ROUTES), "NSE_FO|35000", 75, "delivery", lot_check))
    assert lot_check == {"lot_size_check": "verified"}
