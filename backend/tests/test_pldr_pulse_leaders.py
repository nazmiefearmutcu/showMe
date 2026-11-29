"""PLDR market pulse leaders: registration, honest ranking, and outage behaviour (network mocked)."""

from __future__ import annotations

import asyncio
from typing import Any

import showme.engine.functions.screen.pulse_leaders  # noqa: F401 - import registers PLDR
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.functions.screen.pulse_leaders import (
    PulseLeadersFunction,
    load_universe,
    normalize_row,
    rank_board,
    venue_of,
)
from showme.manifest.registry import REGISTRY
from showme.manifest.seeds import load_seeds


class FakeYahooBatch:
    def __init__(self, payload: dict[str, dict[str, Any]] | None = None, raises: Exception | None = None):
        self.payload = payload or {}
        self.raises = raises
        self.calls: list[list[str]] = []

    async def fetch_refdata_batch(self, symbols, **_: Any) -> dict[str, dict[str, Any]]:
        self.calls.append(list(symbols))
        if self.raises is not None:
            raise self.raises
        return self.payload


def _quote(cap: float | None, exchange: str, price: float | None = 100.0, change: float | None = 0.5) -> dict[str, Any]:
    return {
        "shortName": f"Co {exchange}",
        "fullExchangeName": exchange,
        "regularMarketPrice": price,
        "regularMarketChangePercent": change,
        "marketCap": cap,
        "currency": "USD",
        "regularMarketTime": 1_765_000_000,
    }


def _run(fn: PulseLeadersFunction) -> Any:
    return asyncio.run(fn.execute(None))


def test_registration_and_manifest_are_present():
    assert FunctionRegistry.get("PLDR") is PulseLeadersFunction
    load_seeds()
    manifest = REGISTRY.get("PLDR")
    assert manifest.code == "PLDR"
    assert manifest.inputs == []
    assert PulseLeadersFunction.description


def test_outer_timeout_covers_the_chunked_batch():
    # 503 names at 250 per chunk is three sequential chunks, each allowed 8 s by the adapter.
    from showme.engine.functions.screen import pulse_leaders as pl

    assert pl._FETCH_TIMEOUT_SECONDS >= 3 * 8.0
    assert len(load_universe()) > 250 * 2


def test_universe_is_the_bundled_sp500_snapshot():
    universe = load_universe()
    assert len(universe) > 480
    assert len(set(universe)) == len(universe)
    assert "AAPL" in universe


def test_venue_classification_separates_nyse_and_nasdaq_and_skips_arca():
    assert venue_of("NYSE") == "NYSE"
    assert venue_of("NasdaqGS") == "NASDAQ"
    assert venue_of("NasdaqGM") == "NASDAQ"
    assert venue_of("NYSEArca") is None
    assert venue_of("NYSE American") is None
    assert venue_of("NYSE Texas") is None
    assert venue_of("") is None
    assert venue_of(None) is None


def test_missing_values_stay_null_and_never_become_zero():
    row = normalize_row("XYZ", {"fullExchangeName": "NYSE", "regularMarketPrice": "n/a"})
    assert row["price"] is None
    assert row["market_cap"] is None
    assert row["change_pct"] is None
    assert row["as_of"] is None
    assert row["venue"] == "NYSE"


def test_rank_board_excludes_unpriced_and_uncapped_names():
    rows = [
        normalize_row("A", _quote(300.0, "NYSE")),
        normalize_row("B", _quote(None, "NYSE")),
        normalize_row("C", _quote(900.0, "NYSE", price=None)),
        normalize_row("D", _quote(0.0, "NYSE")),
        normalize_row("E", _quote(200.0, "NYSE")),
    ]
    assert [r["symbol"] for r in rank_board(rows, None, 20)] == ["A", "E"]


def test_rank_board_filters_by_venue_and_caps_length_largest_first():
    rows = [
        normalize_row("N1", _quote(500.0, "NYSE")),
        normalize_row("Q1", _quote(700.0, "NasdaqGS")),
        normalize_row("Q2", _quote(100.0, "NasdaqGS")),
        normalize_row("Q3", _quote(50.0, "NasdaqGM")),
    ]
    nasdaq = rank_board(rows, "NASDAQ", 2)
    assert [r["symbol"] for r in nasdaq] == ["Q1", "Q2"]
    assert [r["symbol"] for r in rank_board(rows, "NYSE", 20)] == ["N1"]


def test_execute_ranks_boards_from_the_batch_and_reports_coverage():
    universe = load_universe()
    payload = {
        universe[0]: _quote(3_000.0, "NasdaqGS"),
        universe[1]: _quote(2_000.0, "NYSE"),
        universe[2]: _quote(None, "NYSE"),
    }
    fake = FakeYahooBatch(payload)
    result = _run(PulseLeadersFunction(FunctionDeps(yfinance=fake)))
    data = result.data
    assert data["status"] == "ok"
    assert data["universe_size"] == len(universe)
    assert data["quoted"] == 3
    assert data["capped"] == 2
    assert data["boards"]["sp500"]["rows"][0]["symbol"] == universe[0]
    assert [r["symbol"] for r in data["boards"]["nyse"]["rows"]] == [universe[1]]
    assert [r["symbol"] for r in data["boards"]["nasdaq"]["rows"]] == [universe[0]]
    assert data["boards"]["nyse"]["eligible"] == 1
    assert data["as_of"] is not None
    assert result.sources == ["yfinance"]
    assert fake.calls and fake.calls[0] == universe


def test_provider_exception_is_an_honest_outage_with_no_rows():
    fake = FakeYahooBatch(raises=RuntimeError("network down"))
    result = _run(PulseLeadersFunction(FunctionDeps(yfinance=fake)))
    assert result.data["status"] == "provider_unavailable"
    assert result.data["boards"] == {}
    assert "RuntimeError" in result.data["reason"]


def test_empty_batch_is_an_outage_not_a_zero_board():
    result = _run(PulseLeadersFunction(FunctionDeps(yfinance=FakeYahooBatch({}))))
    assert result.data["status"] == "provider_unavailable"
    assert result.data["boards"] == {}


def test_missing_provider_is_reported_not_faked():
    result = _run(PulseLeadersFunction(FunctionDeps(yfinance=None)))
    assert result.data["status"] == "provider_unavailable"
    assert "not configured" in result.data["reason"]
