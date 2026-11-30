"""EUST: Eurostat indicators by country. Served, honest, one request per country.

The Eurostat call is replaced by a fake that answers the same FetchResult shape
the adapter returns, so no test touches the network.
"""

from __future__ import annotations

import asyncio
import importlib
import pkgutil
from pathlib import Path

import pytest

import showme.engine.functions as functions_pkg
from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro.explorer import eurostat
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError
from showme.engine.functions.macro import eust as eust_module
from showme.engine.functions.macro.eust import EUSTFunction, dataset_filter, parse_geos
from showme.manifest.registry import REGISTRY
from showme.manifest.seeds import load_seeds
from showme.manifest.seeds.eust_seed import eust as eust_manifest


def _import_all_functions() -> None:
    for mod in pkgutil.walk_packages(functions_pkg.__path__, functions_pkg.__name__ + "."):
        importlib.import_module(mod.name)


def _series(observations, unit: str = "Percentage") -> dict:
    return {
        "id": "x",
        "title": "x",
        "unit": unit,
        "frequency": None,
        "source": eurostat.SOURCE,
        "observations": [{"date": d, "value": v} for d, v in observations],
    }


def _fake_fetch(answers: dict):
    """An async fetch_dataset that answers one canned series (or raises) per geo filter."""
    calls: list = []

    async def fake(dataset: str, filters: dict) -> FetchResult:
        calls.append((dataset, dict(filters)))
        answer = answers[filters["geo"]]
        if isinstance(answer, Exception):
            raise answer
        return FetchResult(series=answer, dropped_rows=0, source=eurostat.SOURCE,
                           endpoint=f"{eurostat.BASE}/{dataset}", from_cache=False)

    return fake, calls


def test_eust_is_registered_for_lookup_by_code():
    _import_all_functions()
    assert FunctionRegistry.get("EUST") is not None
    assert FunctionRegistry.get("EUST") is EUSTFunction


def test_eust_has_a_one_line_description():
    assert EUSTFunction.description
    assert "\n" not in EUSTFunction.description


def test_eust_seed_is_registered_and_every_input_is_read_by_the_handler():
    load_seeds()
    assert REGISTRY.get("EUST") is eust_manifest
    src = Path(eust_module.__file__).read_text(encoding="utf-8")
    unread = [spec.name for spec in eust_manifest.inputs if f'"{spec.name}"' not in src]
    assert unread == [], f"seed declares inputs the handler never reads: {unread}"


def test_parse_geos_upper_cases_dedupes_and_keeps_order():
    assert parse_geos(" de, fr ,DE,,ea21 ") == ["DE", "FR", "EA21"]
    assert parse_geos(["pl", "PL"]) == ["PL"]
    assert parse_geos("  ,  ") == []


def test_dataset_filter_maps_each_indicator_and_frequency():
    assert dataset_filter("gdp_growth", "Q", "DE") == (
        "namq_10_gdp", "s_adj=SCA,unit=CLV_PCH_PRE,na_item=B1GQ,geo=DE")
    assert dataset_filter("unemployment", "M", "EU27_2020") == (
        "une_rt_m", "s_adj=SA,age=TOTAL,sex=T,unit=PC_ACT,geo=EU27_2020")
    assert dataset_filter("population", "A", "FR") == (
        "demo_pjan", "freq=A,unit=NR,sex=T,age=TOTAL,geo=FR")


def test_hicp_euro_area_uses_the_ea20_aggregate_and_other_indicators_keep_ea21():
    assert dataset_filter("hicp", "M", "EA21") == ("prc_hicp_manr", "coicop=CP00,unit=RCH_A,geo=EA20")
    assert dataset_filter("unemployment", "M", "EA21")[1].endswith("geo=EA21")


def test_every_offered_filter_string_parses_through_the_eurostat_parser():
    for indicator, spec in eust_module.INDICATORS.items():
        for freq in spec["frequencies"]:
            _, text = dataset_filter(indicator, freq, "DE")
            assert eurostat.parse_filters(text)["geo"] == "DE"


def test_default_request_returns_one_series_per_country_with_dataset_and_filter(monkeypatch):
    fake, calls = _fake_fetch({
        "DE": _series([("2025-01-01", 0.2), ("2025-04-01", None)]),
        "EU27_2020": _series([("2025-01-01", 1.4), ("2025-04-01", 0.3)]),
    })
    monkeypatch.setattr(eurostat, "fetch_dataset", fake)
    result = asyncio.run(EUSTFunction().execute(indicator="gdp_growth", freq="Q", geos="EU27_2020,DE", date_range="MAX"))
    data = result.data
    assert data["status"] == "ok" and data["data_state"] == "ok"
    assert [item["geo"] for item in data["series"]] == ["EU27_2020", "DE"]
    assert {dataset for dataset, _ in calls} == {"namq_10_gdp"}
    de = data["series"][1]
    assert de["dataset"] == "namq_10_gdp"
    assert de["filter_string"] == "s_adj=SCA,unit=CLV_PCH_PRE,na_item=B1GQ,geo=DE"
    assert de["state"] == "ok"
    assert de["as_of"] == "2025-01-01"
    assert de["observations"][1] == {"date": "2025-04-01", "value": None}
    assert data["as_of"] == "2025-04-01"  # latest numeric period across the countries
    assert result.sources == [eurostat.SOURCE]


def test_a_failing_country_keeps_the_others_and_is_named_not_zero(monkeypatch):
    fake, _ = _fake_fetch({
        "DE": _series([("2025-01-01", 2.0)]),
        "XX": ProviderError("not_found", "Eurostat has no dataset for XX", "Check the geo code."),
    })
    monkeypatch.setattr(eurostat, "fetch_dataset", fake)
    result = asyncio.run(EUSTFunction().execute(indicator="hicp", freq="M", geos="DE,XX", date_range="MAX"))
    states = {item["geo"]: item["state"] for item in result.data["series"]}
    assert states == {"DE": "ok", "XX": "not_found"}
    failed = next(item for item in result.data["series"] if item["geo"] == "XX")
    assert failed["observations"] == []
    assert failed["as_of"] is None
    assert result.data["status"] == "ok"
    assert any("EUST XX" in warning for warning in result.warnings)


def test_all_countries_failing_is_a_provider_state_with_no_values(monkeypatch):
    fake, _ = _fake_fetch({
        "DE": ProviderError("rate_limited", "Eurostat is rate limiting", "Try again later."),
        "FR": ProviderError("rate_limited", "Eurostat is rate limiting", "Try again later."),
    })
    monkeypatch.setattr(eurostat, "fetch_dataset", fake)
    result = asyncio.run(EUSTFunction().execute(indicator="unemployment", geos="DE,FR", date_range="MAX"))
    assert result.data["status"] == "provider_unavailable"
    assert result.data["data_state"] == "rate_limited"
    assert result.sources == []
    assert result.data["next_actions"] == ["Try again later."]


def test_hicp_ea21_request_reports_the_ea20_aggregate_note(monkeypatch):
    seen: list = []

    async def fake(dataset: str, filters: dict) -> FetchResult:
        seen.append(filters["geo"])
        return FetchResult(series=_series([("2025-01-01", 2.1)], unit="Annual average rate of change"),
                           dropped_rows=0, source=eurostat.SOURCE, endpoint="x")

    monkeypatch.setattr(eurostat, "fetch_dataset", fake)
    result = asyncio.run(EUSTFunction().execute(indicator="hicp", freq="A", geos="EA21", date_range="MAX"))
    assert seen == ["EA20"]
    assert result.data["series"][0]["dataset"] == "prc_hicp_aind"
    assert result.data["series"][0]["filter_string"].endswith("geo=EA20")
    assert any("EA20" in warning for warning in result.warnings)


def test_window_with_no_numeric_values_is_empty_for_that_country(monkeypatch):
    fake, _ = _fake_fetch({"DE": _series([("2001-01-01", 1.0)])})
    monkeypatch.setattr(eurostat, "fetch_dataset", fake)
    result = asyncio.run(EUSTFunction().execute(indicator="gdp_growth", freq="A", geos="DE", date_range="1Y"))
    assert result.data["series"][0]["state"] == "empty"
    assert result.data["status"] == "empty"


@pytest.mark.parametrize(
    ("params", "fragment"),
    [
        ({"indicator": "gdp"}, "unknown indicator"),
        ({"indicator": "population", "freq": "M"}, "published"),
        ({"indicator": "gdp_growth", "geos": "DE,FR,IT,ES,NL,PL"}, "at most 5"),
        ({"indicator": "gdp_growth", "geos": " , "}, "no country given"),
        ({"indicator": "gdp_growth", "date_range": "7W"}, "unsupported date_range"),
    ],
)
def test_bad_inputs_are_named_input_errors_and_never_call_eurostat(monkeypatch, params, fragment):
    async def boom(dataset, filters):  # pragma: no cover - must not be reached
        raise AssertionError("no network call for an input error")

    monkeypatch.setattr(eurostat, "fetch_dataset", boom)
    result = asyncio.run(EUSTFunction().execute(**params))
    assert result.data["status"] == "input_error"
    assert fragment in result.data["reason"]
    assert result.data["series"] == []


def test_seasonal_adjustment_is_read_from_the_filter_and_not_guessed():
    from showme.engine.functions.macro.eust import seasonal_adjustment

    assert seasonal_adjustment("gdp_growth", "s_adj=SCA,unit=CLV_PCH_PRE,na_item=B1GQ,geo=DE") == "seasonally and calendar adjusted"
    assert seasonal_adjustment("unemployment", "s_adj=SA,age=TOTAL,sex=T,unit=PC_ACT,geo=DE") == "seasonally adjusted"
    assert seasonal_adjustment("unemployment", "age=Y15-74,sex=T,unit=PC_ACT,geo=DE") == "not stated in the filter"
    assert seasonal_adjustment("hicp", "coicop=CP00,unit=RCH_A,geo=DE") == "not applicable"
    assert seasonal_adjustment("population", "freq=A,unit=NR,sex=T,age=TOTAL,geo=DE") == "not applicable"


def test_each_series_reports_its_seasonal_adjustment(monkeypatch):
    fake, _ = _fake_fetch({"DE": _series([("2025-01-01", 0.2)])})
    monkeypatch.setattr(eurostat, "fetch_dataset", fake)
    result = asyncio.run(EUSTFunction().execute(indicator="gdp_growth", freq="Q", geos="DE", date_range="MAX"))
    assert result.data["series"][0]["seasonal_adjustment"] == "seasonally and calendar adjusted"
