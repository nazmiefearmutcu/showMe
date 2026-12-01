"""WATCH quote columns: name, open, high, low, bid and ask on the snapshot.

No network: requests.get and the Yahoo v7 session are replaced with fakes.
Field names mirror the provider keys already read by the yfinance adapter and
des.py (chart meta regularMarketOpen/DayHigh/DayLow, shortName) and the v7 quote
response keys. The chart keys are checked against a recorded live response
(tests/fixtures/yahoo/chart_aapl_1d.json); the v7 keys against existing consumers. A missing field must stay None, never zero.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

import showme.quotes as quotes
from showme.quotes import fetch_equity_quote_sync, normalized_snapshot


class _Resp:
    def __init__(self, payload: Any) -> None:
        self._payload = payload
        self.text = ""

    def raise_for_status(self) -> None:
        return None

    def json(self) -> Any:
        return self._payload


def _chart_payload(meta: dict[str, Any]) -> dict[str, Any]:
    return {
        "chart": {
            "result": [
                {
                    "meta": meta,
                    "indicators": {"quote": [{"close": [190.0, 195.0, 200.0], "volume": [1, 2, 3]}]},
                }
            ]
        }
    }


def _no_v7(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(quotes, "_yahoo_v7_session", lambda: (None, None))


def test_normalized_snapshot_defaults_new_fields_to_none() -> None:
    snap = normalized_snapshot(
        symbol="AAPL",
        asset_class="EQUITY",
        last=10.0,
        previous_close=9.0,
        change_pct=None,
        volume=None,
        bid=None,
        ask=None,
        source="unit",
        provider_symbol="AAPL",
        currency="USD",
        raw={},
    )
    for key in ("open", "high", "low", "name"):
        assert key in snap
        assert snap[key] is None


def test_chart_quote_carries_open_high_low_and_name_from_meta(monkeypatch: pytest.MonkeyPatch) -> None:
    meta = {
        "regularMarketPrice": 200.0,
        "previousClose": 195.0,
        "regularMarketVolume": 10_000_000,
        "currency": "USD",
        "regularMarketOpen": 196.5,
        "regularMarketDayHigh": 201.25,
        "regularMarketDayLow": 195.1,
        "shortName": "Apple Inc.",
    }
    monkeypatch.setattr(quotes.requests, "get", lambda *a, **k: _Resp(_chart_payload(meta)))
    _no_v7(monkeypatch)
    out = fetch_equity_quote_sync("AAPL")
    assert out["open"] == 196.5
    assert out["high"] == 201.25
    assert out["low"] == 195.1
    assert out["name"] == "Apple Inc."


def test_missing_meta_fields_stay_null_not_zero(monkeypatch: pytest.MonkeyPatch) -> None:
    meta = {"regularMarketPrice": 200.0, "previousClose": 195.0, "currency": "USD"}
    monkeypatch.setattr(quotes.requests, "get", lambda *a, **k: _Resp(_chart_payload(meta)))
    _no_v7(monkeypatch)
    out = fetch_equity_quote_sync("AAPL")
    assert out["open"] is None
    assert out["high"] is None
    assert out["low"] is None
    assert out["name"] is None
    assert out["bid"] is None
    assert out["ask"] is None


def test_v7_quote_fills_missing_bid_ask_open_high_low_and_name(monkeypatch: pytest.MonkeyPatch) -> None:
    meta = {"regularMarketPrice": 200.0, "previousClose": 195.0, "currency": "USD"}
    monkeypatch.setattr(quotes.requests, "get", lambda *a, **k: _Resp(_chart_payload(meta)))
    v7_result = {
        "symbol": "AAPL",
        "bid": 199.9,
        "ask": 200.1,
        "regularMarketOpen": 196.5,
        "regularMarketDayHigh": 201.25,
        "regularMarketDayLow": 0,
        "shortName": "  Apple Inc. ",
    }

    class _Session:
        def get(self, url: str, params: dict[str, Any], **_k: Any) -> _Resp:
            assert "regularMarketOpen" in params["fields"]
            assert "shortName" in params["fields"]
            assert "regularMarketDayLow" in params["fields"]
            return _Resp({"quoteResponse": {"result": [v7_result]}})

    monkeypatch.setattr(quotes, "_yahoo_v7_session", lambda: (_Session(), "crumb"))
    out = fetch_equity_quote_sync("AAPL")
    assert out["bid"] == 199.9
    assert out["ask"] == 200.1
    assert out["open"] == 196.5
    assert out["high"] == 201.25
    # A 0 day low is a placeholder Yahoo returns when no range exists, not a
    # price: it becomes a gap, never a zero shown as market data (review fix).
    assert out["low"] is None
    assert out["name"] == "Apple Inc."


def test_zero_bid_ask_and_day_range_are_gaps_not_prices(monkeypatch: pytest.MonkeyPatch) -> None:
    meta = {
        "regularMarketPrice": 200.0,
        "previousClose": 195.0,
        "currency": "USD",
        "bid": 0,
        "ask": 0,
        "regularMarketDayHigh": 0,
        "regularMarketDayLow": 0,
        "regularMarketOpen": 0,
    }
    monkeypatch.setattr(quotes.requests, "get", lambda *a, **k: _Resp(_chart_payload(meta)))
    _no_v7(monkeypatch)
    out = fetch_equity_quote_sync("AAPL")
    for key in ("bid", "ask", "open", "high", "low"):
        assert out[key] is None, key


def test_v7_bbo_drops_zero_placeholders(monkeypatch: pytest.MonkeyPatch) -> None:
    class _Session:
        def get(self, *_a: Any, **_k: Any) -> _Resp:
            return _Resp({"quoteResponse": {"result": [{"bid": 0, "ask": 0, "regularMarketOpen": 0}]}})

    monkeypatch.setattr(quotes, "_yahoo_v7_session", lambda: (_Session(), "crumb"))
    assert quotes._fetch_yahoo_v7_bbo("AAPL") == {}


def test_binance_24h_open_is_not_offered_as_the_session_open(monkeypatch: pytest.MonkeyPatch) -> None:
    payload = {
        "symbol": "BTCUSDT",
        "lastPrice": "60000.00",
        "openPrice": "59000.00",
        "highPrice": "61000.00",
        "lowPrice": "58000.00",
        "priceChangePercent": "1.69",
        "volume": "100",
        "quoteVolume": "6000000",
        "bidPrice": "59999.00",
        "askPrice": "60001.00",
    }
    monkeypatch.setattr(quotes.requests, "get", lambda *a, **k: _Resp(payload))
    out = quotes._fetch_binance_quote("BTCUSDT")
    assert out["open"] is None
    assert out["high"] == 61000.0
    assert out["low"] == 58000.0
    assert out["bid"] == 59999.0
    assert out["previous_close"] == 59000.0


def test_v7_failure_leaves_fields_null(monkeypatch: pytest.MonkeyPatch) -> None:
    meta = {"regularMarketPrice": 200.0, "previousClose": 195.0, "currency": "USD"}
    monkeypatch.setattr(quotes.requests, "get", lambda *a, **k: _Resp(_chart_payload(meta)))

    class _Broken:
        def get(self, *_a: Any, **_k: Any) -> None:
            raise RuntimeError("network down")

    monkeypatch.setattr(quotes, "_yahoo_v7_session", lambda: (_Broken(), "crumb"))
    out = fetch_equity_quote_sync("AAPL")
    assert out["last"] == 200.0
    assert out["bid"] is None and out["ask"] is None
    assert out["name"] is None


def test_v7_bbo_returns_only_provider_supplied_keys(monkeypatch: pytest.MonkeyPatch) -> None:
    class _Session:
        def get(self, *_a: Any, **_k: Any) -> _Resp:
            return _Resp({"quoteResponse": {"result": [{"bid": None, "regularMarketDayHigh": 3.5}]}})

    monkeypatch.setattr(quotes, "_yahoo_v7_session", lambda: (_Session(), "crumb"))
    assert quotes._fetch_yahoo_v7_bbo("AAPL") == {"high": 3.5}


_RECORDED_CHART = Path(__file__).parent / "fixtures" / "yahoo" / "chart_aapl_1d.json"


def test_recorded_yahoo_chart_response_fills_open_high_low_and_name(monkeypatch: pytest.MonkeyPatch) -> None:
    """Field names checked against a stored live v8 chart response (AAPL, range=1d).

    The recorded meta has regularMarketDayHigh/Low and shortName but no
    regularMarketOpen, so the open comes from the current session bar, whose
    timestamp equals currentTradingPeriod.regular.start.
    """
    recorded = json.loads(_RECORDED_CHART.read_text(encoding="utf-8"))
    monkeypatch.setattr(quotes.requests, "get", lambda *a, **k: _Resp(recorded))
    _no_v7(monkeypatch)
    out = quotes._fetch_yahoo_chart_quote("AAPL")
    assert out["last"] == 358.54
    assert out["high"] == 359.5
    assert out["low"] == 355.64
    assert out["name"] == "Apple Inc."
    assert out["open"] == pytest.approx(358.21, abs=0.01)


def test_chart_open_is_null_when_session_bar_cannot_be_identified(monkeypatch: pytest.MonkeyPatch) -> None:
    """A bar from an earlier session is never used as today's open."""
    meta = {
        "regularMarketPrice": 200.0,
        "currency": "USD",
        "currentTradingPeriod": {"regular": {"start": 2000}},
    }
    payload = {
        "chart": {
            "result": [
                {
                    "meta": meta,
                    "timestamp": [1000, 1500],
                    "indicators": {"quote": [{"close": [190.0, 195.0], "open": [188.0, 191.0], "volume": [1, 2]}]},
                }
            ]
        }
    }
    monkeypatch.setattr(quotes.requests, "get", lambda *a, **k: _Resp(payload))
    _no_v7(monkeypatch)
    out = quotes._fetch_yahoo_chart_quote("AAPL")
    assert out["open"] is None
