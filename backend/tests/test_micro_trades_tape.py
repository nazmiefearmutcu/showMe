"""MICRO Time & Sales mode (mode=trades) — Binance aggTrades, network mocked.

Pins: side mapping (buyer-is-maker -> taker sell), malformed rows dropped
(never zero-filled), limit clamping, honest provider_unavailable states, and
that the trades mode never requests the depth or klines endpoints.
"""
from __future__ import annotations

import asyncio
from typing import Any

import pytest

from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.screen import micro as micro_mod


class _Resp:
    def __init__(self, status: int = 200, payload: Any = None) -> None:
        self.status_code = status
        self._payload = payload

    def json(self) -> Any:
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload


class _FakeClient:
    """Routes by URL; records every GET so tests can assert which endpoints ran."""

    behaviour: dict[str, Any] = {}
    calls: list[tuple[str, dict[str, Any]]] = []

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        pass

    async def __aenter__(self) -> "_FakeClient":
        return self

    async def __aexit__(self, *exc: Any) -> None:
        return None

    async def get(self, url: str, params: dict[str, Any] | None = None) -> Any:
        _FakeClient.calls.append((url, dict(params or {})))
        outcome = _FakeClient.behaviour.get(url)
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome if outcome is not None else _Resp(200, [])


@pytest.fixture(autouse=True)
def _patch(monkeypatch: pytest.MonkeyPatch) -> None:
    _FakeClient.behaviour = {}
    _FakeClient.calls = []
    monkeypatch.setattr(micro_mod.httpx, "AsyncClient", _FakeClient)


def _run(symbol: str = "BTCUSDT", asset: AssetClass = AssetClass.CRYPTO, **params: Any) -> Any:
    handler = micro_mod.MICROFunction(deps=None)
    instrument = Instrument(symbol=symbol, asset_class=asset)
    return asyncio.run(handler.execute(instrument=instrument, mode="trades", **params))


def _row(agg_id: int, t: int, price: str, qty: str, maker: bool) -> dict[str, Any]:
    return {"a": agg_id, "p": price, "q": qty, "f": agg_id, "l": agg_id, "T": t, "m": maker}


def test_parse_agg_trades_maps_taker_side_and_sorts() -> None:
    rows = [
        _row(12, 2_000, "100.5", "0.25", True),
        _row(11, 1_000, "100.4", "1.5", False),
    ]
    trades = micro_mod.parse_agg_trades(rows)
    assert [t["id"] for t in trades] == ["11", "12"]
    assert trades[0] == {"id": "11", "t": 1_000, "price": 100.4, "size": 1.5, "side": "buy"}
    assert trades[1]["side"] == "sell"


def test_parse_agg_trades_drops_malformed_rows_never_zero_fills() -> None:
    rows = [
        _row(1, 1_000, "abc", "1", False),  # non-numeric price
        _row(2, 1_001, "100", "0", False),  # zero size
        _row(3, 1_002, "-5", "1", True),  # negative price
        {"a": 4, "p": "100"},  # missing keys
        "not-a-row",
        _row(5, 1_003, "100", "2", False),  # valid
    ]
    trades = micro_mod.parse_agg_trades(rows)
    assert [t["id"] for t in trades] == ["5"]
    assert micro_mod.parse_agg_trades(None) == []


def test_normalize_trades_limit_clamps() -> None:
    assert micro_mod._normalize_trades_limit(None) == 500
    assert micro_mod._normalize_trades_limit("abc") == 500
    assert micro_mod._normalize_trades_limit(0) == 1
    assert micro_mod._normalize_trades_limit(5000) == 1000


def test_trades_mode_returns_live_prints_and_only_calls_aggtrades() -> None:
    _FakeClient.behaviour[micro_mod._SPOT_AGG_TRADES_URL] = _Resp(
        200,
        [_row(1, 1_000, "60000", "0.5", False), _row(2, 4_000, "60001", "0.2", True)],
    )
    result = _run(trade_limit=250)
    data = result.data
    assert data["status"] == "ok"
    assert data["data_mode"] == "live_exchange"
    assert data["trade_count"] == 2
    assert data["buy_count"] == 1 and data["sell_count"] == 1
    assert data["covered_ms"] == 3_000
    assert data["oldest_trade_ms"] == 1_000 and data["newest_trade_ms"] == 4_000
    assert result.sources == ["binance"]
    urls = [url for url, _ in _FakeClient.calls]
    assert urls == [micro_mod._SPOT_AGG_TRADES_URL]
    assert _FakeClient.calls[0][1] == {"symbol": "BTCUSDT", "limit": 250}


def test_trades_mode_empty_tape_is_ok_with_zero_span() -> None:
    _FakeClient.behaviour[micro_mod._SPOT_AGG_TRADES_URL] = _Resp(200, [])
    data = _run().data
    assert data["status"] == "ok"
    assert data["trades"] == []
    assert data["covered_ms"] == 0


def test_trades_mode_http_error_is_provider_unavailable_not_zeros() -> None:
    _FakeClient.behaviour[micro_mod._SPOT_AGG_TRADES_URL] = _Resp(503, None)
    result = _run()
    assert result.data["data_mode"] == "provider_unavailable"
    assert result.data["trades"] == []
    assert "503" in result.data["reason"]


def test_trades_mode_network_exception_is_provider_unavailable() -> None:
    _FakeClient.behaviour[micro_mod._SPOT_AGG_TRADES_URL] = RuntimeError("boom")
    data = _run().data
    assert data["data_mode"] == "provider_unavailable"
    assert "boom" in data["reason"]
    assert data["trades"] == []


def test_trades_mode_unreadable_body_is_provider_unavailable() -> None:
    _FakeClient.behaviour[micro_mod._SPOT_AGG_TRADES_URL] = _Resp(200, ValueError("bad json"))
    data = _run().data
    assert data["data_mode"] == "provider_unavailable"
    assert data["trades"] == []


def test_trades_mode_equity_is_explicit_unavailable_without_http() -> None:
    data = _run(symbol="AAPL", asset=AssetClass.EQUITY).data
    assert data["data_mode"] == "explicit_unavailable"
    assert _FakeClient.calls == []


def test_parse_agg_trades_drops_non_boolean_maker_flag() -> None:
    # A string "false" is truthy in Python; the side must never be guessed from it.
    rows = [
        {"a": 1, "p": "100", "q": "1", "T": 1_000, "m": "false"},
        {"a": 2, "p": "100", "q": "1", "T": 1_001, "m": 0},
        _row(3, 1_002, "100", "1", False),
    ]
    assert [t["id"] for t in micro_mod.parse_agg_trades(rows)] == ["3"]


def test_trades_mode_non_list_body_is_provider_unavailable_not_an_empty_tape() -> None:
    _FakeClient.behaviour[micro_mod._SPOT_AGG_TRADES_URL] = _Resp(
        200, {"code": -1121, "msg": "Invalid symbol."}
    )
    data = _run().data
    assert data["data_mode"] == "provider_unavailable"
    assert data["trades"] == []
    assert "non-list" in data["reason"]


def test_trades_mode_equity_reason_names_the_tape_not_the_depth_feed() -> None:
    data = _run(symbol="AAPL", asset=AssetClass.EQUITY).data
    assert "tape" in data["reason"].lower()
    assert "depth provider" not in data["reason"].lower()
