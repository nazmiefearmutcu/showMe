"""IMFX: IMF DataMapper indicator explorer, offline.

Requests go through the real request code and an httpx.MockTransport that
serves the recorded fixture in tests/fixtures/macro_w4. Any unexpected URL
fails the test. The network is never touched.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro import imf_adapter
from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer.common import ProviderError
from showme.engine.functions.macro import imfx as imfx_module
from showme.engine.functions.macro.imfx import IMFXFunction, parse_countries, parse_year
from showme.manifest.registry import REGISTRY
from showme.manifest.seeds import load_seeds
from showme.manifest.seeds.imfx_seed import imfx as imfx_manifest

FIX = Path(__file__).resolve().parent.parent / "fixtures" / "macro_w4"
PAYLOAD = json.loads((FIX / "imf_datamapper.json").read_text(encoding="utf-8"))


async def _no_pace(host: str, min_gap_s: float) -> None:  # noqa: ARG001
    return None


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    common.clear_cache()
    monkeypatch.setattr(common, "_pace", _no_pace)
    monkeypatch.setattr(common, "_TRANSPORT", None)
    yield
    common.clear_cache()


def _serve(monkeypatch, responder=None) -> list[httpx.Request]:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        path = request.url.path
        if responder is not None:
            return responder(request)
        if path.endswith("/indicators"):
            body: Any = PAYLOAD
        elif path.endswith("/countries"):
            body = PAYLOAD
        elif "/NGDP_RPCH/" in path:
            body = PAYLOAD
        else:
            return httpx.Response(404, json={"error": "not found"})
        return httpx.Response(200, content=json.dumps(body).encode("utf-8"),
                              headers={"content-type": "application/json"})

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(handler))
    return seen


def _run(coro):
    return asyncio.run(coro)


def _run_fn(**params):
    return asyncio.run(IMFXFunction().execute(None, **params))


# ---------------------------------------------------------------- registration


def test_imfx_is_registered_for_lookup_by_code():
    assert FunctionRegistry.get("IMFX") is IMFXFunction


def test_imfx_has_a_one_line_description():
    assert IMFXFunction.description
    assert "\n" not in IMFXFunction.description


def test_imfx_seed_is_registered_and_reads_all_its_inputs():
    load_seeds()
    assert REGISTRY.get("IMFX") is imfx_manifest
    src = Path(imfx_module.__file__).read_text(encoding="utf-8")
    unread = [spec.name for spec in imfx_manifest.inputs if f'"{spec.name}"' not in src]
    assert unread == []


# ---------------------------------------------------------------- parsing


def test_countries_are_iso3_and_deduplicated_in_order():
    assert parse_countries("usa, GBR  usa;DEU") == ["USA", "GBR", "DEU"]


def test_a_country_name_is_refused_not_guessed():
    with pytest.raises(ValueError):
        parse_countries("United States")


def test_year_outside_the_supported_range_is_refused():
    with pytest.raises(ValueError):
        parse_year("1800", "start year", None)
    assert parse_year("", "end year", 2030) == 2030


# ---------------------------------------------------------------- adapter


def test_indicator_catalogue_carries_unit_and_scale_only_when_stated(monkeypatch):
    _serve(monkeypatch)
    rows = {row["code"]: row for row in _run(imf_adapter.list_indicators())}
    assert rows["NGDP_RPCH"]["unit"] == "Percent change"
    assert rows["NGDP_RPCH"]["scale"] is None
    assert rows["PCPIPCH"]["unit"] is None
    assert rows["LUR"]["scale"] == "Units"


def test_indicator_search_matches_every_token_across_code_label_and_description(monkeypatch):
    _serve(monkeypatch)
    hits = _run(imf_adapter.search_indicators("consumer prices"))
    assert [row["code"] for row in hits] == ["PCPIPCH"]
    assert [row["code"] for row in _run(imf_adapter.search_indicators("labour"))] == ["LUR"]


def test_values_keep_missing_years_as_gaps_and_never_zero(monkeypatch):
    seen = _serve(monkeypatch)
    result = _run(imf_adapter.fetch_values("NGDP_RPCH", ["USA"], start_year=None, end_year=None))
    usa = result["series"][0]
    assert usa["iso3"] == "USA"
    assert [item["date"] for item in usa["observations"]] == ["2021-01-01", "2022-01-01", "2024-01-01"]
    assert [item["value"] for item in usa["observations"]] == [5.9, 1.9, 2.8]
    assert usa["has_values"] is True
    assert any(req.url.path.endswith("/NGDP_RPCH/USA") for req in seen)


def test_a_country_without_published_values_is_an_empty_series_not_zeros(monkeypatch):
    _serve(monkeypatch)
    result = _run(imf_adapter.fetch_values("NGDP_RPCH", ["DEU"], start_year=None, end_year=None))
    assert result["series"][0]["observations"] == []
    assert result["series"][0]["has_values"] is False


def test_year_window_is_applied_to_the_values(monkeypatch):
    _serve(monkeypatch)
    result = _run(imf_adapter.fetch_values("NGDP_RPCH", ["USA", "GBR"], start_year=2022, end_year=2023))
    usa, gbr = result["series"]
    assert [item["date"][:4] for item in usa["observations"]] == ["2022"]
    assert [item["date"][:4] for item in gbr["observations"]] == ["2022", "2023"]


def test_more_than_twelve_countries_is_refused_before_any_request(monkeypatch):
    seen = _serve(monkeypatch)
    codes = ["USA", "GBR", "DEU", "FRA", "ITA", "ESP", "JPN", "CHN", "IND", "BRA", "CAN", "AUS", "MEX"]
    with pytest.raises(ProviderError) as info:
        _run(imf_adapter.fetch_values("NGDP_RPCH", codes, start_year=None, end_year=None))
    assert info.value.state == "input_error"
    assert seen == []


def test_an_indicator_code_with_path_characters_is_refused(monkeypatch):
    _serve(monkeypatch)
    with pytest.raises(ProviderError) as info:
        _run(imf_adapter.fetch_values("../admin", ["USA"], start_year=None, end_year=None))
    assert info.value.state == "input_error"


def test_http_429_is_rate_limited(monkeypatch):
    _serve(monkeypatch, responder=lambda request: httpx.Response(429))
    result = _run_fn(mode="data", indicator="NGDP_RPCH", countries="USA")
    assert result.data["data_state"] == "rate_limited"
    assert result.data["status"] == "provider_unavailable"


# ---------------------------------------------------------------- handler


def test_data_mode_returns_series_unit_gaps_and_as_of(monkeypatch):
    _serve(monkeypatch)
    result = _run_fn(mode="data", indicator="NGDP_RPCH", countries="USA, GBR, DEU", start_year=2021)
    data = result.data
    assert data["status"] == "ok"
    assert data["source"] == imf_adapter.SOURCE
    assert data["unit"] == "Percent change"
    assert data["as_of"] == "2024-01-01"
    by_iso = {row["iso3"]: row for row in data["countries"]}
    assert by_iso["DEU"]["state"] == "empty"
    assert by_iso["GBR"]["latest"] == {"date": "2023-01-01", "value": 0.4}
    assert any("DEU" in warning for warning in result.warnings)


def test_data_mode_with_no_values_anywhere_is_an_empty_named_state(monkeypatch):
    _serve(monkeypatch)
    result = _run_fn(mode="data", indicator="NGDP_RPCH", countries="DEU")
    assert result.data["data_state"] == "empty"
    assert result.data["countries"] == []
    assert result.data["next_actions"]


def test_data_mode_refuses_missing_countries_and_bad_years(monkeypatch):
    _serve(monkeypatch)
    assert _run_fn(mode="data", indicator="NGDP_RPCH", countries="").data["data_state"] == "input_error"
    assert _run_fn(mode="data", indicator="NGDP_RPCH", countries="USA", start_year="soon").data["data_state"] == "input_error"
    assert _run_fn(mode="data", indicator="NGDP_RPCH", countries="USA", start_year=2024, end_year=2020).data["data_state"] == "input_error"
    assert _run_fn(mode="data", indicator="", countries="USA").data["data_state"] == "input_error"


def test_default_window_starts_twenty_years_back(monkeypatch):
    _serve(monkeypatch)
    result = _run_fn(mode="data", indicator="NGDP_RPCH", countries="USA")
    assert result.data["window"]["start_year"] == dt.date.today().year - 20


def test_indicators_mode_filters_the_catalogue(monkeypatch):
    _serve(monkeypatch)
    result = _run_fn(mode="indicators", query="inflation")
    assert [row["code"] for row in result.data["results"]] == ["PCPIPCH"]
    assert result.data["status"] == "ok"


def test_countries_mode_lists_iso3_names(monkeypatch):
    _serve(monkeypatch)
    result = _run_fn(mode="countries")
    names = {row["iso3"]: row["name"] for row in result.data["results"]}
    assert names["GBR"] == "United Kingdom"


def test_unknown_mode_is_an_input_error():
    result = _run_fn(mode="chart")
    assert result.data["data_state"] == "input_error"
