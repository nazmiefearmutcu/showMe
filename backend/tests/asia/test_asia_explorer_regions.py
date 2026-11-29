"""ASIA explorer: the Historical category, the region filter and its honest limits (adapter faked, no network)."""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.asia.symbols import region_of
from showme.engine.functions.screen.asia import CATALOG, EXPLORER_REGIONS, ASIAFunction
from showme.manifest import load_seeds


class _Adapter:
    """Serves one canned answer per call name; records the calls made."""

    def __init__(self, **answers: list[dict[str, Any]]) -> None:
        self.answers = answers
        self.calls: list[str] = []

    def _take(self, name: str) -> list[dict[str, Any]]:
        self.calls.append(name)
        return [dict(row) for row in self.answers.get(name, [])]

    async def spot_board(self, market: str, *, sort: str = "turnover", limit: int = 50) -> list[dict[str, Any]]:
        return self._take("spot_board")

    async def hsgt_daily(self, *, days: int = 20) -> list[dict[str, Any]]:
        return self._take("hsgt_daily")

    async def kline_daily(self, sym: Any, *, days: int = 120) -> list[dict[str, Any]]:
        self.calls.append(f"kline:{sym.symbol}:{days}")
        return [dict(row) for row in self.answers.get("kline_daily", [])]

    async def hot_rank(self, *, limit: int = 50) -> list[dict[str, Any]]:
        return self._take("hot_rank")


def _run(adapter: _Adapter, **params: Any) -> dict[str, Any]:
    fn = ASIAFunction()
    fn._adapter = adapter  # type: ignore[assignment]
    return asyncio.run(fn.execute(view="explorer", **params)).data


@pytest.fixture(autouse=True)
def _seeds():
    load_seeds()
    yield


def test_asia_is_registered_so_the_app_can_answer_it() -> None:
    assert FunctionRegistry.get("ASIA") is not None


def test_catalogue_has_eight_categories_including_historical() -> None:
    categories = list(dict.fromkeys(entry["category"] for entry in CATALOG))
    assert len(categories) == 8
    assert "Historical" in categories
    assert [e["id"] for e in CATALOG if e["category"] == "Historical"] == ["kline_daily"]


def test_region_options_are_all_plus_the_four_listing_regions() -> None:
    assert EXPLORER_REGIONS == ("ALL", "CN A", "CN B", "HK", "US")


@pytest.mark.parametrize(
    ("raw", "region"),
    [
        ("600519.SS", "CN A"),
        ("000001.SZ", "CN A"),
        ("430047.BJ", "CN A"),
        ("900901.SS", "CN B"),
        ("200002.SZ", "CN B"),
        ("0700.HK", "HK"),
        ("AAPL", "US"),
        ("BRK-B", "US"),
        ("7203.T", None),
        ("005930.KS", None),
        ("999999", None),
        ("", None),
    ],
)
def test_region_of_reads_the_exchange_suffix(raw: str, region: str | None) -> None:
    assert region_of(raw) == region


def test_cn_b_filter_keeps_only_b_shares() -> None:
    rows = [
        {"symbol": "600519.SS", "last": 1.0},
        {"symbol": "900901.SS", "last": 0.5},
        {"symbol": "200002.SZ", "last": 0.4},
        {"symbol": "0700.HK", "last": 300.0},
    ]
    data = _run(_Adapter(spot_board=rows), endpoint="cn_spot", region="CN B")
    assert [r["symbol"] for r in data["rows"]] == ["900901.SS", "200002.SZ"]
    assert data["summary"]["region"] == "CN B"
    assert data["warnings"] == []


def test_hk_filter_on_a_ranking_keeps_hong_kong_rows_only() -> None:
    rows = [{"symbol": "600519.SS"}, {"symbol": "0700.HK"}, {"symbol": "0005.HK"}]
    data = _run(_Adapter(spot_board=rows), endpoint="hk_spot", region="HK")
    assert [r["symbol"] for r in data["rows"]] == ["0700.HK", "0005.HK"]
    assert data["status"] == "ok"


def test_region_with_no_matching_listing_is_empty_with_a_reason() -> None:
    data = _run(_Adapter(hot_rank=[{"symbol": "600519.SS"}]), endpoint="hot_rank", region="US")
    assert data["rows"] == []
    assert data["status"] == "empty"
    assert data["warnings"] == ["No listing in this result sits in US."]


def test_region_is_not_applied_to_rows_without_symbols_and_says_so() -> None:
    hsgt = [{"date": "2026-11-27", "north_total_turnover": 1.0}]
    data = _run(_Adapter(hsgt_daily=hsgt), endpoint="hsgt_daily", days=5, region="HK")
    assert data["rows"] == hsgt
    assert data["status"] == "ok"
    assert data["warnings"] and "not applied" in data["warnings"][0]


def test_all_regions_keeps_every_row_without_a_note() -> None:
    rows = [{"symbol": "600519.SS"}, {"symbol": "0700.HK"}]
    data = _run(_Adapter(spot_board=rows), endpoint="cn_spot", region="ALL")
    assert len(data["rows"]) == 2
    assert data["warnings"] == []
    assert data["endpoint_params"]["region"] == "ALL"


def test_unknown_region_falls_back_to_all() -> None:
    rows = [{"symbol": "600519.SS"}, {"symbol": "0700.HK"}]
    data = _run(_Adapter(spot_board=rows), endpoint="cn_spot", region="MARS")
    assert len(data["rows"]) == 2


def test_kline_executes_for_a_bare_code_and_names_the_resolved_symbol() -> None:
    candles = [{"date": "2026-11-27", "symbol": "600519.SS", "close": 1700.0}]
    adapter = _Adapter(kline_daily=candles)
    data = _run(adapter, endpoint="kline_daily", symbol="600519", days=60)
    assert adapter.calls == ["kline:600519.SS:60"]
    assert data["rows"][0]["close"] == 1700.0
    assert data["endpoint_title"] == "Daily candles"
    assert data["endpoint_params"]["symbol"] == "600519.SS"


def test_kline_refuses_a_missing_or_unplaceable_symbol_without_a_call() -> None:
    adapter = _Adapter(kline_daily=[{"date": "2026-11-27"}])
    data = _run(adapter, endpoint="kline_daily", symbol="")
    assert data["status"] == "input_error"
    assert adapter.calls == []
