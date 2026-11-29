"""Eastmoney adapter: daily candles, batched hot-rank names and their honest fallbacks (network mocked)."""

from __future__ import annotations

import asyncio
from typing import Any, Callable

import httpx
import pytest

from showme.engine.data_sources.asia import eastmoney
from showme.engine.data_sources.asia.eastmoney import EastmoneyAsiaAdapter
from showme.engine.data_sources.asia.symbols import normalise_symbol
from showme.engine.data_sources.macro.explorer import common


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path / "home"))
    monkeypatch.setattr(eastmoney, "MIN_GAP_S", 0.0)
    yield


def _serve(monkeypatch, routes: list[tuple[str, Callable[[httpx.Request], httpx.Response]]]) -> list[str]:
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        for needle, responder in routes:
            if needle in str(request.url):
                return responder(request)
        return httpx.Response(404, json={})

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(handler))
    return seen


def _ok(payload: Any) -> Callable[[httpx.Request], httpx.Response]:
    return lambda _request: httpx.Response(200, json=payload)


def _run(coro):
    return asyncio.run(coro)


def test_kline_parses_candles_newest_first_with_the_resolved_symbol(monkeypatch) -> None:
    lines = [
        "2026-11-26,1690.0,1700.0,1710.0,1685.0,31000,5.2e9,1.5,0.6,10.0,0.4",
        "2026-11-27,1700.0,1720.5,1725.0,1698.0,33000,5.6e9,1.6,1.2,20.5,0.5",
    ]
    seen = _serve(monkeypatch, [("stock/kline/get", _ok({"data": {"klines": lines}}))])
    rows = _run(EastmoneyAsiaAdapter(use_cache=False).kline_daily(normalise_symbol("600519"), days=2))
    assert [r["date"] for r in rows] == ["2026-11-27", "2026-11-26"]
    assert rows[0]["close"] == 1720.5
    assert rows[0]["change_pct"] == 1.2
    assert rows[0]["symbol"] == "600519.SS"
    assert "secid=1.600519" in seen[0] and "fqt=1" in seen[0]


def test_kline_with_no_candle_list_is_a_named_provider_failure(monkeypatch) -> None:
    _serve(monkeypatch, [("stock/kline/get", _ok({"data": None}))])
    with pytest.raises(common.ProviderError) as info:
        _run(EastmoneyAsiaAdapter(use_cache=False).kline_daily(normalise_symbol("0700"), days=5))
    assert info.value.state == "provider_unavailable"


def test_hot_rank_fills_names_from_one_batched_quote_call(monkeypatch) -> None:
    ranking = {"status": 0, "code": 0, "data": [{"sc": "SZ000158", "rk": 1}, {"sc": "SH600519", "rk": 2}]}
    quotes = {
        "data": {
            "diff": [
                {"f12": "000158", "f13": 0, "f14": "Changshan Resource"},
                {"f12": "600519", "f13": 1, "f14": "Kweichow Moutai"},
            ]
        }
    }
    seen = _serve(
        monkeypatch,
        [("stockrank/getAllCurrentList", _ok(ranking)), ("ulist.np/get", _ok(quotes))],
    )
    rows = _run(EastmoneyAsiaAdapter(use_cache=False).hot_rank(limit=2))
    assert [r["name"] for r in rows] == ["Changshan Resource", "Kweichow Moutai"]
    quote_calls = [url for url in seen if "ulist.np/get" in url]
    assert len(quote_calls) == 1
    assert "secids=0.000158%2C1.600519" in quote_calls[0] or "secids=0.000158,1.600519" in quote_calls[0]


def test_hot_rank_keeps_names_none_when_the_quote_lookup_fails(monkeypatch) -> None:
    ranking = {"status": 0, "code": 0, "data": [{"sc": "SZ000158", "rk": 1}]}
    _serve(
        monkeypatch,
        [
            ("stockrank/getAllCurrentList", _ok(ranking)),
            ("ulist.np/get", lambda _r: httpx.Response(503)),
        ],
    )
    rows = _run(EastmoneyAsiaAdapter(use_cache=False).hot_rank(limit=1))
    assert rows[0]["symbol"] == "000158.SZ"
    assert rows[0]["name"] is None


def test_hot_rank_ignores_quote_rows_with_a_dash_for_name(monkeypatch) -> None:
    ranking = {"status": 0, "code": 0, "data": [{"sc": "SH600519", "rk": 1}]}
    quotes = {"data": {"diff": [{"f12": "600519", "f13": 1, "f14": "-"}]}}
    _serve(monkeypatch, [("stockrank/getAllCurrentList", _ok(ranking)), ("ulist.np/get", _ok(quotes))])
    rows = _run(EastmoneyAsiaAdapter(use_cache=False).hot_rank(limit=1))
    assert rows[0]["symbol"] == "600519.SS"
    assert rows[0]["name"] is None
