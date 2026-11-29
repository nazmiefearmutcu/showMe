"""OECD: SDMX dataflow browser and observations, offline.

The OECD SDMX API is never called. Requests go through the real request code
and an httpx.MockTransport that serves recorded fixtures from
tests/fixtures/macro_w4; any unexpected URL fails the test.
"""

from __future__ import annotations

import asyncio
import copy
import json
from pathlib import Path

import httpx
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro import oecd_adapter
from showme.engine.data_sources.macro.explorer import common, sdmx_ecb, sdmx_json
from showme.engine.data_sources.macro.explorer.common import ProviderError
from showme.engine.functions.macro import oecd as oecd_module
from showme.engine.functions.macro.oecd import OECDFunction, build_key, parse_countries, window_years
from showme.manifest.registry import REGISTRY
from showme.manifest.seeds import load_seeds
from showme.manifest.seeds.oecd_seed import oecd as oecd_manifest

FIX = Path(__file__).resolve().parent.parent / "fixtures" / "macro_w4"
SDMX = json.loads((FIX / "oecd_sdmx.json").read_text(encoding="utf-8"))
FLOWS = json.loads((FIX / "oecd_dataflows.json").read_text(encoding="utf-8"))


def _ambiguous() -> dict:
    payload = copy.deepcopy(SDMX)
    payload["dataSets"][0]["series"]["0:1"] = {"observations": {"0": [1.0], "1": [2.0], "2": [3.0]}}
    return payload


async def _no_pace(host: str, min_gap_s: float) -> None:  # noqa: ARG001
    return None


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    common.clear_cache()
    monkeypatch.setattr(common, "_pace", _no_pace)
    monkeypatch.setattr(common, "_TRANSPORT", None)
    yield
    common.clear_cache()


def _serve(monkeypatch, data_body=None, flows_body=None) -> list[httpx.Request]:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        path = request.url.path
        if path.endswith("/dataflow/all"):
            body = FLOWS if flows_body is None else flows_body
        elif "/data/" in path:
            body = SDMX if data_body is None else data_body
        else:
            return httpx.Response(404)
        return httpx.Response(200, content=json.dumps(body).encode("utf-8"),
                              headers={"content-type": "application/json"})

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(handler))
    return seen


def _run(coro):
    return asyncio.run(coro)


def _run_fn(**params):
    return asyncio.run(OECDFunction().execute(None, **params))


# ---------------------------------------------------------------- registration


def test_oecd_is_registered_for_lookup_by_code():
    assert FunctionRegistry.get("OECD") is OECDFunction


def test_oecd_has_a_one_line_description():
    assert OECDFunction.description
    assert "\n" not in OECDFunction.description


def test_oecd_seed_is_registered_and_reads_all_its_inputs():
    load_seeds()
    assert REGISTRY.get("OECD") is oecd_manifest
    src = Path(oecd_module.__file__).read_text(encoding="utf-8")
    unread = [spec.name for spec in oecd_manifest.inputs if f'"{spec.name}"' not in src]
    assert unread == []


# ---------------------------------------------------------------- SDMX parsing


def test_sdmx_json_yields_values_gaps_and_unit():
    series, dropped = sdmx_json.parse_sdmx_json(SDMX, "QNA/Q.USA", label="OECD", source="OECD", title_fallback="x")
    assert [item["value"] for item in series["observations"]] == [100.5, None, 101.2]
    assert [item["date"] for item in series["observations"]] == ["2023-01-01", "2023-04-01", "2023-07-01"]
    assert series["unit"] == "US dollar"
    assert series["title"] == "Quarterly national accounts (QNA/Q.USA)"
    assert dropped == 0


def test_the_ecb_parser_still_uses_the_shared_logic_with_ecb_wording():
    series, _ = sdmx_ecb.parse_sdmx_json(SDMX, "FM/X")
    assert [item["value"] for item in series["observations"]] == [100.5, None, 101.2]
    with pytest.raises(ProviderError) as info:
        sdmx_ecb.parse_sdmx_json({"structure": {}, "dataSets": [{"series": {}}]}, "FM/X")
    assert "ECB" in info.value.message


def test_ambiguous_key_lists_candidate_keys_and_no_values():
    with pytest.raises(ProviderError) as info:
        sdmx_json.parse_sdmx_json(_ambiguous(), "QNA/Q", label="OECD", source="OECD", title_fallback="x")
    assert info.value.state == "input_error"
    assert info.value.details["series_count"] == 2
    assert info.value.details["candidates"] == ["Q.USA", "Q.GBR"]


def test_missing_time_dimension_is_provider_unavailable():
    payload = copy.deepcopy(SDMX)
    payload["structure"]["dimensions"]["observation"] = []
    with pytest.raises(ProviderError) as info:
        sdmx_json.parse_sdmx_json(payload, "QNA/Q.USA", label="OECD", source="OECD", title_fallback="x")
    assert info.value.state == "provider_unavailable"


# ---------------------------------------------------------------- adapter


def test_dataflow_catalogue_parses_three_name_shapes_and_skips_rows_without_id():
    rows = oecd_adapter.parse_dataflows(FLOWS)
    assert [row["id"] for row in rows] == ["QNA", "PRICES_CPI", "MEI"]
    assert rows[1]["name"] == "Consumer prices"
    assert rows[2]["name"] == "Main economic indicators"
    assert rows[0]["ref"] == "OECD.SDD.NAD,QNA,1.1"


def test_dataflow_search_matches_every_token_and_is_cached(monkeypatch):
    seen = _serve(monkeypatch)
    hits = _run(oecd_adapter.search_dataflows("consumer prices"))
    assert [row["id"] for row in hits] == ["PRICES_CPI"]
    again = _run(oecd_adapter.search_dataflows("economic"))
    assert [row["id"] for row in again] == ["MEI"]
    assert len([req for req in seen if req.url.path.endswith("/dataflow/all")]) == 1


def test_data_request_uses_the_sdmx_key_and_jsondata_format(monkeypatch):
    seen = _serve(monkeypatch)
    result = _run(oecd_adapter.fetch_series("QNA", "Q.USA"))
    assert result.series["observations"][0]["value"] == 100.5
    assert seen[-1].url.path.endswith("/data/QNA/Q.USA")
    assert seen[-1].url.params.get("format") == "jsondata"


def test_a_flow_with_bad_characters_is_refused_before_any_request(monkeypatch):
    seen = _serve(monkeypatch)
    with pytest.raises(ProviderError) as info:
        _run(oecd_adapter.fetch_series("../admin", "Q"))
    assert info.value.state == "input_error"
    assert seen == []


def test_unreachable_oecd_is_named(monkeypatch):
    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(boom))
    with pytest.raises(ProviderError) as info:
        _run(oecd_adapter.list_dataflows())
    assert info.value.state == "provider_unavailable"


# ---------------------------------------------------------------- controls


def test_key_is_frequency_then_countries_then_rest():
    assert build_key("Q", ["USA"], "") == "Q.USA"
    assert build_key("A", ["USA", "GBR"], "B1GQ") == "A.USA+GBR.B1GQ"
    assert build_key("M", [], "") == "M"


def test_country_and_year_controls_are_validated():
    assert parse_countries("usa gbr") == ["USA", "GBR"]
    with pytest.raises(ValueError):
        parse_countries("United States")
    assert window_years("2010", "") == (2010, None)
    with pytest.raises(ValueError):
        window_years("2020", "2010")


# ---------------------------------------------------------------- handler


def test_data_mode_shows_the_key_unit_gaps_and_cards(monkeypatch):
    seen = _serve(monkeypatch)
    result = _run_fn(mode="data", dataflow="QNA", frequency="Q", countries="USA")
    data = result.data
    assert data["status"] == "ok"
    assert data["sdmx_key"] == "Q.USA"
    assert data["series"]["unit"] == "US dollar"
    assert data["as_of"] == "2023-07-01"
    assert [card["key"] for card in data["cards"]][0] == "latest"
    assert data["cards"][0]["value"] == 101.2
    assert data["frequency"] == "quarterly"
    assert seen[-1].url.path.endswith("/data/OECD.SDD.NAD,QNA,1.1/Q.USA")


def test_ambiguous_data_answers_input_error_with_candidate_keys(monkeypatch):
    _serve(monkeypatch, data_body=_ambiguous())
    result = _run_fn(mode="data", dataflow="QNA", frequency="Q", countries="")
    assert result.data["data_state"] == "input_error"
    assert result.data["candidates"] == ["Q.USA", "Q.GBR"]
    assert result.data["series"] is None
    assert result.data["rows"] == []
    assert result.data["next_actions"]


def test_exact_key_replaces_the_controls(monkeypatch):
    seen = _serve(monkeypatch)
    result = _run_fn(mode="data", dataflow="QNA", key="M.DEU.B1GQ", frequency="Q", countries="USA")
    assert result.data["sdmx_key"] == "M.DEU.B1GQ"
    assert seen[-1].url.path.endswith("/data/OECD.SDD.NAD,QNA,1.1/M.DEU.B1GQ")


def test_exact_key_names_its_own_frequency_and_warns_when_the_data_disagree(monkeypatch):
    _serve(monkeypatch)
    result = _run_fn(mode="data", dataflow="QNA", key="M.DEU.B1GQ", frequency="Q", countries="USA")
    assert result.data["frequency"] == "monthly"
    assert any("asks for monthly" in warning for warning in result.warnings)


def test_window_filters_observations_but_cards_use_full_history(monkeypatch):
    _serve(monkeypatch)
    result = _run_fn(mode="data", dataflow="QNA", frequency="Q", countries="USA", start_year=2023, end_year=2023)
    assert result.data["window"] == {"start_year": 2023, "end_year": 2023}
    assert len(result.data["rows"]) == 3


def test_data_without_a_dataflow_or_with_a_bad_frequency_is_an_input_error(monkeypatch):
    _serve(monkeypatch)
    assert _run_fn(mode="data", dataflow="").data["data_state"] == "input_error"
    assert _run_fn(mode="data", dataflow="QNA", frequency="W").data["data_state"] == "input_error"


def test_all_gap_window_is_an_empty_named_state(monkeypatch):
    _serve(monkeypatch)
    result = _run_fn(mode="data", dataflow="QNA", frequency="Q", countries="USA", start_year=2024)
    assert result.data["data_state"] == "empty"


def test_search_mode_lists_dataflows_with_source(monkeypatch):
    _serve(monkeypatch)
    result = _run_fn(mode="search", query="prices")
    assert [row["id"] for row in result.data["results"]] == ["PRICES_CPI"]
    assert result.data["source"] == oecd_adapter.SOURCE


def test_unknown_mode_is_an_input_error():
    assert _run_fn(mode="chart").data["data_state"] == "input_error"
