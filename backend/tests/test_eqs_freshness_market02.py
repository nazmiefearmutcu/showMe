"""EQS freshness: provider as-of and cache age on every response path.

Also covers the exchange and country fields the visual builder filters on, and
the facet lists the region and exchange pickers are built from.
No network: the batch and REFDATA providers are in-test fakes.
"""

from __future__ import annotations

import asyncio
import time
from datetime import datetime
from types import SimpleNamespace

import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.functions.equity import eqs as eqs_mod

_UNIVERSE = ["FR1", "FR2", "FR3"]


@pytest.fixture(autouse=True)
def _isolate_module_state(monkeypatch):
    eqs_mod._EQS_BATCH_CACHE.clear()
    eqs_mod._EQS_REFDATA_CACHE.clear()
    eqs_mod._EQS_BATCH_FETCHED_AT.clear()
    eqs_mod._EQS_REFDATA_FETCHED_AT.clear()
    eqs_mod._SECURITY_MASTER_INDEX = {}
    monkeypatch.setattr(eqs_mod, "_EQS_REFDATA_CURSOR", 0)
    monkeypatch.setattr(eqs_mod, "_EQS_REFDATA_ATTEMPTED", {}, raising=False)
    yield
    eqs_mod._EQS_BATCH_CACHE.clear()
    eqs_mod._EQS_REFDATA_CACHE.clear()
    eqs_mod._EQS_BATCH_FETCHED_AT.clear()
    eqs_mod._EQS_REFDATA_FETCHED_AT.clear()


class _Batch:
    """Batch provider returning one raw v7-style record per requested symbol."""

    def __init__(self, records: dict[str, dict]) -> None:
        self._records = records
        self.requested: list[str] = []

    async def fetch_refdata_batch(self, symbols, **_kwargs):
        self.requested.extend(symbols)
        return {str(s).upper(): dict(self._records[str(s).upper()])
                for s in symbols if str(s).upper() in self._records}

    async def fetch(self, request):
        raise RuntimeError("refdata unavailable")


class _Down:
    async def fetch_refdata_batch(self, symbols, **_kwargs):
        return {}

    async def fetch(self, request):
        raise RuntimeError("provider down")


class _PerSymbol:
    """No batch support: the legacy per-symbol REFDATA path."""

    def __init__(self, raws: dict[str, dict]) -> None:
        self._raws = raws

    async def fetch(self, request):
        symbol = request.instrument.symbol
        raw = self._raws[symbol]
        return SimpleNamespace(
            sector=raw.get("sector"),
            industry=None,
            market_cap=raw.get("marketCap"),
            country=raw.get("country"),
            extras={"raw": raw},
        )


_RECORDS = {
    "FR1": {"marketCap": 1.0e9, "trailingPE": 10.0, "fullExchangeName": "NYSE",
            "country": "United States", "sector": "Technology", "beta": 1.1},
    "FR2": {"marketCap": 2.0e9, "trailingPE": 12.0, "fullExchangeName": "NasdaqGS",
            "country": "United States", "sector": "Healthcare", "beta": 0.8},
    "FR3": {"marketCap": 3.0e9, "trailingPE": 14.0, "exchange": "PAR",
            "country": "France", "sector": "Technology", "beta": 1.0},
}


def _scan(provider, query="marketCap > 0", universe=_UNIVERSE, live=True):
    fn = eqs_mod.EQSFunction(deps=FunctionDeps(yfinance=provider))
    return asyncio.run(fn.execute(
        instrument=None,
        query=query,
        live_screen=live,
        universe=list(universe),
        refdata_screen_timeout=1.0,
    ))


def _parse(iso: str) -> float:
    return datetime.fromisoformat(iso).timestamp()


_FRESHNESS_KEYS = ("as_of", "as_of_newest", "cache_age_s", "as_of_rows")


def test_batch_scan_reports_as_of_and_cache_age() -> None:
    before = time.time()
    result = _scan(_Batch(_RECORDS))
    after = time.time()
    meta = result.metadata
    for key in _FRESHNESS_KEYS:
        assert key in meta
    assert meta["as_of_rows"] == len(_UNIVERSE)
    assert before - 1 <= _parse(meta["as_of"]) <= after + 1
    assert meta["cache_age_s"] is not None and 0 <= meta["cache_age_s"] < 60


def test_as_of_is_the_oldest_contributing_fetch_and_cache_age_follows_it() -> None:
    # FR1 was fetched ten minutes ago and is still inside the batch TTL, so the
    # scan reads it from cache instead of refetching.
    old = time.time() - 600
    eqs_mod._EQS_BATCH_CACHE["FR1"] = (time.monotonic() + 300, dict(_RECORDS["FR1"]))
    eqs_mod._EQS_BATCH_FETCHED_AT["FR1"] = old
    provider = _Batch(_RECORDS)
    result = _scan(provider)
    assert "FR1" not in provider.requested
    meta = result.metadata
    assert _parse(meta["as_of"]) == pytest.approx(old, abs=1.0)
    assert meta["cache_age_s"] >= 600
    assert _parse(meta["as_of_newest"]) > _parse(meta["as_of"])


def test_per_symbol_scan_reports_the_fetch_start_as_as_of() -> None:
    before = time.time()
    raws = {k: v for k, v in _RECORDS.items()}
    result = _scan(_PerSymbol(raws))
    after = time.time()
    meta = result.metadata
    assert meta["as_of_rows"] == len(_UNIVERSE)
    assert before - 1 <= _parse(meta["as_of"]) <= after + 1


def test_provider_unavailable_keeps_freshness_keys_null() -> None:
    result = _scan(_Down())
    assert result.data["status"] == "provider_unavailable"
    meta = result.metadata
    assert meta["as_of"] is None
    assert meta["as_of_newest"] is None
    assert meta["cache_age_s"] is None
    assert meta["as_of_rows"] == 0


def test_template_mode_has_no_provider_as_of() -> None:
    result = _scan(None, live=False)
    meta = result.metadata
    assert meta["as_of"] is None
    assert meta["cache_age_s"] is None
    assert meta["facets"] == {"country": [], "exchange": [], "sector": []}


def test_no_matches_path_carries_the_same_freshness_keys() -> None:
    result = _scan(_Batch(_RECORDS), query='marketCap > 1000000000000000')
    assert result.data["status"] == "no_matches"
    assert result.metadata["as_of"] is not None
    assert result.metadata["as_of_rows"] == len(_UNIVERSE)


def test_dsl_error_path_carries_freshness_keys() -> None:
    result = _scan(_Batch(_RECORDS), query="marketCap >")
    assert result.data["status"] == "dsl_parse_error"
    for key in _FRESHNESS_KEYS:
        assert key in result.metadata


def test_exchange_and_country_are_row_fields_the_dsl_can_filter_on() -> None:
    result = _scan(_Batch(_RECORDS), query='exchange = "NYSE" AND country = "United States"')
    symbols = [r["symbol"] for r in result.data.to_dict(orient="records")]
    assert symbols == ["FR1"]


def test_exchange_code_from_quote_record_is_used_when_no_full_name() -> None:
    result = _scan(_Batch(_RECORDS), query='exchange = "PAR"')
    rows = result.data.to_dict(orient="records")
    assert [r["symbol"] for r in rows] == ["FR3"]
    assert rows[0]["country"] == "France"


def test_facets_list_distinct_countries_exchanges_and_sectors() -> None:
    result = _scan(_Batch(_RECORDS))
    facets = result.metadata["facets"]
    assert facets["country"] == ["France", "United States"]
    # Wave 5: one venue label per exchange ("NasdaqGS" is canonicalised to NASDAQ).
    assert facets["exchange"] == ["NASDAQ", "NYSE", "PAR"]
    assert facets["sector"] == ["Healthcare", "Technology"]


def test_missing_exchange_stays_null_not_invented() -> None:
    records = {"FR1": {"marketCap": 1.0e9, "trailingPE": 10.0, "country": "United States"}}
    result = _scan(_Batch(records), universe=["FR1"])
    rows = result.data.to_dict(orient="records")
    assert rows[0]["exchange"] is None
    assert result.metadata["facets"]["exchange"] == []


def test_function_is_registered() -> None:
    assert FunctionRegistry.get("EQS") is not None
