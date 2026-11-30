"""Wave 5 finish pass (macro02): live-verified provider shapes and honest key states, offline.

The recorded fixtures under ``fixtures/dexp/*_live_*`` are real answers saved on
2026-11-30 from the public, keyless endpoints (ILOSTAT SDMX, UNESCO UIS, OWID
grapher, Eurostat JSON-stat). The ECB and Eurostat preset ids were probed live
the same day. Every test here runs through the real request code and an
httpx.MockTransport; no test touches the network.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any, Callable

import httpx
import pytest

from showme.engine.data_sources.macro import explorer as dispatch
from showme.engine.data_sources.macro.explorer import common, eurostat, ilostat, owid, unesco, wto
from showme.engine.data_sources.macro.explorer.common import ProviderError
from showme.engine.data_sources.macro.explorer.presets import find as find_preset

FIX = Path(__file__).parent / "fixtures" / "dexp"


def _fx_bytes(name: str) -> bytes:
    return (FIX / name).read_bytes()


def _fx_json(name: str) -> Any:
    return json.loads(_fx_bytes(name))


async def _no_pace(host: str, min_gap_s: float) -> None:  # noqa: ARG001
    return None


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    common.clear_cache()
    monkeypatch.setattr(common, "_pace", _no_pace)
    monkeypatch.setattr(common, "_TRANSPORT", None)
    monkeypatch.delenv(wto.KEY_ENV, raising=False)
    yield
    common.clear_cache()


def _serve(monkeypatch, responder: Callable[[httpx.Request], httpx.Response]) -> list[httpx.Request]:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return responder(request)

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(handler))
    return seen


def _run(coro):
    return asyncio.run(coro)


# ---------------------------------------------------------------- ILOSTAT (live SDMX-JSON 2.0)


def test_ilostat_live_unemployment_answer_parses_to_one_series_with_title():
    rows, title, count = ilostat.parse_sdmx_json(_fx_json("ilostat_live_unemployment_usa.json"))
    assert count == 1
    assert [period for period, _ in rows] == ["2020", "2021", "2022", "2023", "2024"]
    assert rows[-1] == ("2024", 4.022)
    assert title is not None and "Unemployment rate" in title and "15+" in title


def test_ilostat_live_participation_answer_is_a_different_series_from_unemployment():
    rows, title, count = ilostat.parse_sdmx_json(_fx_json("ilostat_live_lfpr_usa.json"))
    assert count == 1 and rows[-1] == ("2024", 62.593)
    assert title is not None and "Labour force participation" in title


def test_ilostat_preset_keys_use_the_live_dataflow_codes():
    unemployment = find_preset("ilo-unemployment")
    lfpr = find_preset("ilo-lfpr")
    assert unemployment and lfpr
    assert unemployment["series_id"].startswith("DF_UNE_DEAP_SEX_AGE_RT/")
    assert lfpr["series_id"].startswith("DF_EAP_DWAP_SEX_AGE_RT/")


# ---------------------------------------------------------------- UNESCO UIS (live records answer)


def test_unesco_live_records_answer_maps_usa_primary_completion(monkeypatch):
    payload = _fx_json("unesco_live_cr1_usa.json")
    seen = _serve(monkeypatch, lambda request: httpx.Response(200, json=payload))
    result = _run(unesco.fetch_series("CR.1", country="USA", start_year=2018, end_year=2024))
    assert seen[0].url.params.get("indicator") == "CR.1"
    assert seen[0].url.params.get("geoUnit") == "USA"
    values = [item["value"] for item in result.series["observations"]]
    assert values[0] == 98.78
    assert result.series["observations"][0]["date"].startswith("2018")


def test_unesco_preset_wires_indicator_and_country_from_options():
    preset = find_preset("unesco-primary-completion")
    assert preset is not None
    assert preset["series_id"] == "CR.1" and preset["options"] == {"country": "USA"}


# ---------------------------------------------------------------- OWID (live grapher CSV)


def test_owid_live_grapher_csv_yields_usa_rows_and_value_column():
    text = _fx_bytes("owid_live_life_expectancy_usa.csv").decode("utf-8-sig")
    rows, value_column = owid.parse_grapher_csv(text, "USA")
    assert value_column == "Life expectancy"
    assert rows[0] == ("1880", "39.41")
    assert len(rows) > 100
    assert all(period.isdigit() for period, _ in rows)


def test_owid_co2_preset_uses_the_live_slug():
    preset = find_preset("owid-co2-per-capita")
    assert preset is not None and preset["series_id"] == "co-emissions-per-capita"


# ---------------------------------------------------------------- Eurostat (live JSON-stat)


def test_eurostat_live_euro_area_unemployment_uses_ea21_and_has_values(monkeypatch):
    payload = _fx_json("eurostat_live_unemployment_ea21.json")
    seen = _serve(monkeypatch, lambda request: httpx.Response(200, json=payload))
    preset = find_preset("es-unemployment")
    assert preset is not None
    filters = eurostat.parse_filters(preset["options"]["filters"])
    assert filters["geo"] == "EA21"
    result = _run(eurostat.fetch_dataset(preset["series_id"], filters))
    assert seen[0].url.params.get("geo") == "EA21"
    values = [item["value"] for item in result.series["observations"]]
    assert 6.5 in values


def test_eurostat_live_ea20_unemployment_has_no_values(monkeypatch):
    """EA20 answers no unemployment values live; the preset is EA21 for that reason."""
    payload = _fx_json("eurostat_live_unemployment_ea20_empty.json")
    assert payload["value"] == {}
    _serve(monkeypatch, lambda request: httpx.Response(200, json=payload))
    filters = {"geo": "EA20", "s_adj": "SA", "age": "TOTAL", "sex": "T", "unit": "PC_ACT"}
    result = _run(eurostat.fetch_dataset("une_rt_m", filters))
    values = [item["value"] for item in result.series["observations"]]
    assert values and all(value is None for value in values), "no EA20 values: gaps, never zeros"


def test_eurostat_live_hicp_is_published_for_ea20_not_ea21(monkeypatch):
    ea21 = _fx_json("eurostat_live_hicp_ea21_empty.json")
    assert ea21["value"] == {}
    ea20 = _fx_json("eurostat_live_hicp_ea20.json")
    assert ea20["value"]["0"] == 2.1
    preset = find_preset("es-hicp")
    assert preset is not None
    assert "geo=EA20" in preset["options"]["filters"]


def test_eurostat_live_gdp_preset_is_eu27_chain_linked_growth(monkeypatch):
    payload = _fx_json("eurostat_live_gdp_eu27.json")
    _serve(monkeypatch, lambda request: httpx.Response(200, json=payload))
    preset = find_preset("es-gdp-growth")
    assert preset is not None
    result = _run(eurostat.fetch_dataset(preset["series_id"], eurostat.parse_filters(preset["options"]["filters"])))
    assert [item["value"] for item in result.series["observations"]][-1] == 1.4


# ---------------------------------------------------------------- WTO: honest key state


def test_wto_preset_is_listed_in_its_own_group_and_names_the_key():
    preset = find_preset("wto-merchandise-trade")
    assert preset is not None
    assert preset["group"] == "WTO trade" and preset["provider"] == "wto"
    assert preset["series_id"] == "HS_M_0010/840"
    assert "WTO_API_KEY" in preset["label"]
    assert "unchecked" in preset["label"]


def test_wto_preset_without_key_answers_key_missing_with_no_request(monkeypatch):
    seen = _serve(monkeypatch, lambda request: pytest.fail("no WTO request without a key"))
    preset = find_preset("wto-merchandise-trade")
    assert preset is not None
    with pytest.raises(ProviderError) as info:
        _run(dispatch.fetch(preset["provider"], preset["series_id"], start="2019-01-01"))
    assert info.value.state == "key_missing"
    assert wto.KEY_ENV in info.value.message
    assert seen == []


def test_wto_provider_row_is_marked_key_required_and_absent_key():
    rows = {row["code"]: row for row in dispatch.provider_status()}
    assert rows["wto"]["key_required"] is True
    assert rows["wto"]["key_present"] is False


def test_wto_with_key_and_empty_answer_is_empty_never_a_number(monkeypatch):
    monkeypatch.setenv(wto.KEY_ENV, "wto-test-key-value")
    _serve(monkeypatch, lambda request: httpx.Response(200, json={"Dataset": []}))
    with pytest.raises(ProviderError) as info:
        _run(wto.fetch_series("HS_M_0010/840", start_year=2019, end_year=2021))
    assert info.value.state == "empty"


# ---------------------------------------------------------------- preset catalogue sanity


def test_every_live_checked_group_is_present_in_the_catalogue():
    groups = {preset["group"] for preset in dispatch.PRESETS}
    assert {"ECB", "Eurostat", "ILO labour", "UNESCO education", "OWID", "WB health", "WTO trade"} <= groups
