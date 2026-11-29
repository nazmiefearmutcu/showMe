"""WATCH quote columns: name, open, high, low, bid and ask on the snapshot.

No network: requests.get and the Yahoo v7 session are replaced with fakes.
Field names mirror the provider keys already read by the yfinance adapter and
des.py (chart meta regularMarketOpen/DayHigh/DayLow, shortName) and the v7 quote
response keys. No live capture is stored in the repo, so the v7 keys are checked
against those existing consumers, not against a recorded response. A missing field must stay None, never zero.
"""

from __future__ import annotations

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
    # A numeric 0 returned by the provider is kept as provider data; only an
    # absent or unparseable field becomes null.
    assert out["low"] == 0.0
    assert out["name"] == "Apple Inc."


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
