"""TEYC: Trading Economics country data and yield curve, offline.

The Trading Economics HTTP calls go through an httpx.MockTransport. The key is
set on the adapter directly, so no environment or OS vault is read. No test
touches the network.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.tradingeconomics_adapter import TradingEconomicsAdapter
from showme.engine.functions.macro import teyc
from showme.engine.functions.macro.teyc import TEYCFunction

TEST_KEY = "te-test-key-value"


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    common.clear_cache()
    yield
    common.clear_cache()


def _keyless_adapter() -> TradingEconomicsAdapter:
    adapter = TradingEconomicsAdapter()
    adapter.api_key = ""
    return adapter


def _keyed_adapter(handler) -> TradingEconomicsAdapter:
    adapter = TradingEconomicsAdapter()
    adapter.api_key = TEST_KEY
    adapter._client = httpx.AsyncClient(base_url="https://api.tradingeconomics.com",
                                        transport=httpx.MockTransport(handler))
    return adapter


def _run(params: dict[str, Any], monkeypatch, adapter: TradingEconomicsAdapter | None):
    monkeypatch.setattr(teyc, "_adapter", lambda: adapter or _keyless_adapter())
    return asyncio.run(TEYCFunction().execute(**params))


COUNTRY_HISTORY = [
    {"Country": "United States", "Category": "Inflation Rate", "Date": "2026-01-31T00:00:00",
     "Value": 2.7, "Frequency": "Monthly"},
    {"Country": "United States", "Category": "Inflation Rate", "Date": "2026-02-28T00:00:00",
     "Value": None, "Frequency": "Monthly"},
    {"Country": "United States", "Category": "Inflation Rate", "Date": "2026-03-31T00:00:00",
     "Value": 3.1, "Frequency": "Monthly"},
]

BONDS = [
    {"Country": "United States", "Name": "United States 2Y", "Symbol": "USGG2YR:GOV",
     "Last": 3.6, "Previous": 3.55, "Date": "2026-11-28T00:00:00"},
    {"Country": "United States", "Name": "United States 10Y", "Symbol": "USGG10YR:GOV",
     "Last": 4.2, "Previous": 4.25, "Date": "2026-11-28T00:00:00"},
    {"Country": "United States", "Name": "United States 3M", "Symbol": "USGG3M:GOV",
     "Last": 3.9, "Previous": 3.92, "Date": "2026-11-28T00:00:00"},
    {"Country": "Germany", "Name": "Germany 10Y", "Symbol": "GDBR10:GOV",
     "Last": 2.6, "Previous": 2.58, "Date": "2026-11-28T00:00:00"},
    {"Country": "United States", "Name": "United States Index", "Symbol": "XX", "Last": 1, "Previous": 1},
]


def _json(payload: Any) -> httpx.Response:
    return httpx.Response(200, content=json.dumps(payload).encode("utf-8"),
                          headers={"content-type": "application/json"})


def test_teyc_is_registered_in_the_function_registry():
    assert FunctionRegistry.get("TEYC") is not None


def test_key_unset_is_not_configured_and_never_calls_trading_economics(monkeypatch):
    def _fail(*args, **kwargs):
        raise AssertionError("no Trading Economics call without a key")

    monkeypatch.setattr(TradingEconomicsAdapter, "country_history", _fail)
    monkeypatch.setattr(TradingEconomicsAdapter, "bond_yields", _fail)
    result = _run({"dataset": "country", "country": "united states"}, monkeypatch, None)
    assert result.data["status"] == "not_configured"
    assert result.data["data_state"] == "key_required"
    assert result.data["key_env"] == "TRADINGECONOMICS_API_KEY"
    assert "TRADINGECONOMICS_API_KEY" in result.data["next_actions"][0]
    assert result.data["rows"] == [] and result.data["curve"] == []
    assert result.sources == []


def test_guest_key_does_not_count_as_a_key(monkeypatch):
    adapter = TradingEconomicsAdapter()
    adapter.api_key = "guest:guest"
    result = _run({"dataset": "country", "country": "united states"}, monkeypatch, adapter)
    assert result.data["status"] == "not_configured"


def test_yield_curve_without_country_is_an_input_error_even_without_key(monkeypatch):
    result = _run({"dataset": "yield_curve"}, monkeypatch, None)
    assert result.data["status"] == "input_error"
    assert "country" in result.data["reason"]


def test_unknown_dataset_is_an_input_error(monkeypatch):
    result = _run({"dataset": "forecasts"}, monkeypatch, None)
    assert result.data["status"] == "input_error"


def test_country_rows_name_the_trading_economics_country_and_indicator(monkeypatch):
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return _json(COUNTRY_HISTORY)

    result = _run({"dataset": "country", "country": "United States", "indicator": "inflation rate"},
                  monkeypatch, _keyed_adapter(handler))
    assert result.data["status"] == "ok"
    row = result.data["rows"][0]
    assert row["te_country"] == "United States"
    assert row["te_indicator"] == "Inflation Rate"
    assert row["latest"] == 3.1 and row["as_of"] == "2026-03-31"
    # The null in February is a gap: the previous value is January, not zero.
    assert row["previous"] == 2.7 and row["previous_as_of"] == "2026-01-31"
    assert row["change"] == pytest.approx(0.4)
    assert seen[0].url.params.get("c") == TEST_KEY
    assert "/historical/country/united%20states/indicator/inflation%20rate" in str(seen[0].url.raw_path.decode())
    assert result.sources == [teyc.SOURCE_ID]


def test_key_is_never_in_the_result(monkeypatch):
    result = _run({"dataset": "country", "country": "united states", "indicator": "inflation rate"},
                  monkeypatch, _keyed_adapter(lambda request: _json(COUNTRY_HISTORY)))
    text = json.dumps(result.to_dict())
    assert TEST_KEY not in text


def test_country_with_no_numeric_values_is_empty_not_zero(monkeypatch):
    def handler(request):
        return _json([{"Country": "Chad", "Category": "GDP", "Date": "2026-01-01", "Value": None}])

    result = _run({"dataset": "country", "country": "chad", "indicator": "gdp"},
                  monkeypatch, _keyed_adapter(handler))
    assert result.data["status"] == "empty"
    assert result.data["rows"][0]["latest"] is None


def test_default_indicators_and_country_note_when_country_missing(monkeypatch):
    requested: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requested.append(str(request.url.raw_path.decode()))
        return _json(COUNTRY_HISTORY)

    result = _run({"dataset": "country"}, monkeypatch, _keyed_adapter(handler))
    assert result.data["indicators"] == list(teyc.DEFAULT_INDICATORS)
    assert result.data["country"] == teyc.DEFAULT_COUNTRY
    assert any("united%20states" in path for path in requested)
    assert len(requested) == len(teyc.DEFAULT_INDICATORS)
    assert any("no country given" in w for w in result.warnings)


def test_trading_economics_failure_is_provider_unavailable(monkeypatch):
    result = _run({"dataset": "country", "country": "united states", "indicator": "gdp"}, monkeypatch,
                  _keyed_adapter(lambda request: httpx.Response(500)))
    assert result.data["status"] == "provider_unavailable"
    assert TEST_KEY not in json.dumps(result.to_dict())


def test_yield_curve_orders_tenors_and_keeps_only_the_country(monkeypatch):
    result = _run({"dataset": "yield_curve", "country": "United States"}, monkeypatch,
                  _keyed_adapter(lambda request: _json(BONDS)))
    assert result.data["status"] == "ok"
    tenors = [point["tenor"] for point in result.data["curve"]]
    assert tenors == ["3M", "2Y", "10Y"]
    ten = result.data["curve"][2]
    assert ten["tenor_years"] == 10.0
    assert ten["latest"] == 4.2 and ten["previous"] == 4.25
    assert ten["te_indicator"] == "United States 10Y"
    assert all(point["te_country"] == "United States" for point in result.data["curve"])
    assert result.data["as_of"] == "2026-11-28"


def test_yield_curve_for_country_without_tenors_is_empty(monkeypatch):
    result = _run({"dataset": "yield_curve", "country": "Chad"}, monkeypatch,
                  _keyed_adapter(lambda request: _json(BONDS)))
    assert result.data["status"] == "empty"
    assert result.data["curve"] == []


def test_tenor_parser_reads_years_and_months_and_refuses_unknown_names():
    assert teyc._tenor_years("United States 10Y") == ("10Y", 10.0)
    assert teyc._tenor_years("Germany 3M") == ("3M", 0.25)
    assert teyc._tenor_years("Japan 30 Years") == ("30Y", 30.0)
    assert teyc._tenor_years("United States Index") is None


def test_indicator_parser_defaults_and_trims():
    assert teyc._parse_indicators(None) == list(teyc.DEFAULT_INDICATORS)
    assert teyc._parse_indicators(" GDP Growth , , inflation  rate ") == ["gdp growth", "inflation rate"]


def test_adapter_http_client_is_closed_after_each_call(monkeypatch):
    """Each execute opens one adapter; its HTTP client must be closed, not leaked."""
    closed: list[bool] = []
    adapter = _keyed_adapter(lambda request: _json(BONDS))
    real_aclose = adapter.aclose

    async def _spy_aclose():
        closed.append(True)
        await real_aclose()

    adapter.aclose = _spy_aclose  # type: ignore[method-assign]
    result = _run({"dataset": "yield_curve", "country": "united states"}, monkeypatch, adapter)
    assert result.data["status"] == "ok"
    assert closed == [True]
    assert adapter._client is None
