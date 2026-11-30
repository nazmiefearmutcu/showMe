"""ECBS: ECB Data Portal series browser. Presets, FLOW/KEY, rate changes, honest states.

The SDMX call is replaced by a fake that returns the adapter's FetchResult shape,
so no test touches the network.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import importlib
import pkgutil
from pathlib import Path

import pytest

import showme.engine.functions as functions_pkg
from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro.explorer import sdmx_ecb
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError
from showme.engine.functions.macro import ecbs as ecbs_module
from showme.engine.functions.macro.ecbs import ECBSFunction, ecb_presets, rate_changes
from showme.manifest.registry import REGISTRY
from showme.manifest.seeds import load_seeds
from showme.manifest.seeds.ecbs_seed import ecbs as ecbs_manifest


def _import_all_functions() -> None:
    for mod in pkgutil.walk_packages(functions_pkg.__path__, functions_pkg.__name__ + "."):
        importlib.import_module(mod.name)


def _result(observations, series_id: str = "FM/B.U2.EUR.4F.KR.DFR.LEV") -> FetchResult:
    return FetchResult(
        series={
            "id": series_id,
            "title": "ECB deposit facility rate",
            "unit": "%",
            "frequency": None,
            "source": sdmx_ecb.SOURCE,
            "observations": [{"date": d, "value": v} for d, v in observations],
        },
        dropped_rows=0,
        source=sdmx_ecb.SOURCE,
        endpoint=f"{sdmx_ecb.BASE}/{series_id}",
        from_cache=False,
    )


def test_ecbs_is_registered_for_lookup_by_code():
    _import_all_functions()
    assert FunctionRegistry.get("ECBS") is ECBSFunction


def test_ecbs_has_a_one_line_description():
    assert ECBSFunction.description
    assert "\n" not in ECBSFunction.description


def test_ecbs_seed_is_registered_and_every_input_is_read_by_the_handler():
    load_seeds()
    assert REGISTRY.get("ECBS") is ecbs_manifest
    src = Path(ecbs_module.__file__).read_text(encoding="utf-8")
    unread = [spec.name for spec in ecbs_manifest.inputs if f'"{spec.name}"' not in src]
    assert unread == [], f"seed declares inputs the handler never reads: {unread}"


def test_the_five_labelled_ecb_presets_are_offered():
    keys = [item["key"] for item in ecb_presets()]
    assert keys == ["ecb-dfr", "ecb-mro", "ecb-hicp", "ecb-gdp-growth", "ecb-unemployment"]


def test_rate_changes_list_level_moves_and_skip_gaps():
    obs = [
        {"date": "2025-06-01", "value": 2.25},
        {"date": "2025-06-02", "value": None},
        {"date": "2025-06-11", "value": 2.0},
        {"date": "2025-06-12", "value": 2.0},
        {"date": "2025-07-01", "value": 2.25},
    ]
    moves = rate_changes(obs, None)
    assert moves == [
        {"date": "2025-06-11", "from": 2.25, "to": 2.0, "change_bp": -25.0},
        {"date": "2025-07-01", "from": 2.0, "to": 2.25, "change_bp": 25.0},
    ]
    assert rate_changes(obs, "2025-07-01") == [moves[1]]


def test_deposit_rate_preset_returns_observations_moves_and_source(monkeypatch):
    async def fake(series_id: str) -> FetchResult:
        assert series_id == "FM/B.U2.EUR.4F.KR.DFR.LEV"
        return _result([("2025-06-01", 2.25), ("2025-06-11", 2.0), ("2025-06-12", None), ("2025-06-13", 2.0)])

    monkeypatch.setattr(sdmx_ecb, "fetch_series", fake)
    result = asyncio.run(ECBSFunction().execute(preset="ecb-dfr", date_range="MAX"))
    data = result.data
    assert data["status"] == "ok"
    assert data["sdmx_key"] == "B.U2.EUR.4F.KR.DFR.LEV"
    assert data["flow"] == "FM"
    assert data["series"]["title"] == "ECB deposit facility rate"
    assert data["as_of"] == "2025-06-13"
    assert data["rate_changes"] == [{"date": "2025-06-11", "from": 2.25, "to": 2.0, "change_bp": -25.0}]
    assert data["wirp_pairing"]["available"] is False
    assert "Federal Reserve" in data["wirp_pairing"]["note"]
    assert data["series"]["observations"][2] == {"date": "2025-06-12", "value": None}
    assert result.sources == [sdmx_ecb.SOURCE]


def test_typed_market_rate_is_not_flagged_as_a_policy_rate(monkeypatch):
    async def fake(series_id: str) -> FetchResult:
        return _result([("2025-01-01", 2.1), ("2025-02-01", 2.4)], series_id=series_id)

    monkeypatch.setattr(sdmx_ecb, "fetch_series", fake)
    euribor = asyncio.run(ECBSFunction().execute(series_id="FM/M.U2.EUR.RT.MM.EURIBOR3MD_.HSTA", date_range="MAX"))
    assert euribor.data["rate_changes"] == []
    assert euribor.data["rate_changes_note"] is None
    typed_key_rate = asyncio.run(ECBSFunction().execute(series_id="FM/B.U2.EUR.4F.KR.MRR_FR.LEV", date_range="MAX"))
    assert typed_key_rate.data["rate_changes_note"] is not None
    assert typed_key_rate.data["rate_changes"] == [{"date": "2025-02-01", "from": 2.1, "to": 2.4, "change_bp": 30.0}]


def test_non_policy_preset_has_no_rate_change_list(monkeypatch):
    async def fake(series_id: str) -> FetchResult:
        return _result([("2025-01-01", 2.1), ("2025-02-01", 2.4)], series_id="ICP/M.U2.N.000000.4.ANR")

    monkeypatch.setattr(sdmx_ecb, "fetch_series", fake)
    result = asyncio.run(ECBSFunction().execute(preset="ecb-hicp", date_range="MAX"))
    assert result.data["status"] == "ok"
    assert result.data["rate_changes"] == []
    assert result.data["rate_changes_note"] is None


def test_typed_flow_key_series_is_fetched_as_given(monkeypatch):
    async def fake(series_id: str) -> FetchResult:
        assert series_id == "FM/B.U2.EUR.4F.KR.MRR_FR.LEV"
        return _result([("2025-01-01", 2.4)], series_id=series_id)

    monkeypatch.setattr(sdmx_ecb, "fetch_series", fake)
    result = asyncio.run(ECBSFunction().execute(series_id="FM/B.U2.EUR.4F.KR.MRR_FR.LEV", date_range="MAX"))
    assert result.data["status"] == "ok"
    assert result.data["preset"] is None
    assert result.data["rate_changes"] == []


def test_a_key_matching_several_series_returns_the_candidates_and_no_series(monkeypatch):
    async def fake(series_id: str) -> FetchResult:
        raise ProviderError(
            "input_error",
            f"the SDMX key {series_id!r} matches 2 series",
            "Fill more dimensions of the key.",
            details={"candidates": ["B.U2.EUR.4F.KR.DFR.LEV", "B.U2.EUR.4F.KR.MRR_FR.LEV"], "series_count": 2},
        )

    monkeypatch.setattr(sdmx_ecb, "fetch_series", fake)
    result = asyncio.run(ECBSFunction().execute(series_id="FM/B.U2.EUR.4F.KR"))
    assert result.data["status"] == "input_error"
    assert result.data["data_state"] == "input_error"
    assert result.data["series"] is None
    assert result.data["candidates"] == ["B.U2.EUR.4F.KR.DFR.LEV", "B.U2.EUR.4F.KR.MRR_FR.LEV"]


def test_unreachable_ecb_is_provider_unavailable_with_no_values(monkeypatch):
    async def fake(series_id: str) -> FetchResult:
        raise ProviderError("provider_unavailable", "data-api.ecb.europa.eu is unreachable", "Retry later.")

    monkeypatch.setattr(sdmx_ecb, "fetch_series", fake)
    result = asyncio.run(ECBSFunction().execute(preset="ecb-dfr"))
    assert result.data["status"] == "provider_unavailable"
    assert result.data["data_state"] == "provider_unavailable"
    assert result.data["series"] is None
    assert result.sources == []


def test_window_without_numeric_values_is_empty(monkeypatch):
    async def fake(series_id: str) -> FetchResult:
        return _result([("2001-01-01", 2.1)], series_id="ICP/M.U2.N.000000.4.ANR")

    monkeypatch.setattr(sdmx_ecb, "fetch_series", fake)
    result = asyncio.run(ECBSFunction().execute(preset="ecb-hicp", date_range="1Y"))
    assert result.data["status"] == "empty"
    assert result.data["series"] is None


def test_policy_rate_in_force_at_window_start_is_carried_and_held_to_today(monkeypatch):
    """ECB publishes a rate only on move days: the level in force in a stable year is shown, not an empty window."""

    async def fake(series_id: str) -> FetchResult:
        return _result([("2001-01-01", 4.0), ("2025-06-11", 2.0)])

    monkeypatch.setattr(sdmx_ecb, "fetch_series", fake)
    result = asyncio.run(ECBSFunction().execute(preset="ecb-dfr", date_range="1Y"))
    data = result.data
    today = dt.date.today()
    window_start = today.replace(year=today.year - 1).isoformat()
    assert data["status"] == "ok"
    assert data["chart_kind"] == "step"
    assert data["level_carried_from"] == "2025-06-11"
    assert data["as_of"] == "2025-06-11"
    assert data["rate_changes"] == []
    chart = data["series"]["observations"]
    assert chart[0] == {"date": window_start, "value": 2.0}
    assert chart[-1] == {"date": today.isoformat(), "value": 2.0}
    assert data["rows"] == []  # the move itself is before the window; the level is carried in the chart


def test_chart_levels_of_a_full_window_are_not_extended_and_a_gap_stays_a_gap(monkeypatch):
    async def fake(series_id: str) -> FetchResult:
        return _result([("2025-06-01", 2.25), ("2025-06-11", 2.0), ("2025-06-12", None)])

    monkeypatch.setattr(sdmx_ecb, "fetch_series", fake)
    result = asyncio.run(ECBSFunction().execute(preset="ecb-dfr", date_range="MAX"))
    chart = result.data["series"]["observations"]
    assert chart[2] == {"date": "2025-06-12", "value": None}
    assert result.data["level_carried_from"] is None


@pytest.mark.parametrize(
    ("params", "fragment"),
    [
        ({"preset": "fred-dff"}, "unknown ECB preset"),
        ({}, "no ECB series chosen"),
        ({"preset": "ecb-dfr", "date_range": "7W"}, "unsupported date_range"),
    ],
)
def test_bad_inputs_are_named_input_errors_without_a_network_call(monkeypatch, params, fragment):
    async def boom(series_id):  # pragma: no cover - must not be reached
        raise AssertionError("no network call for an input error")

    monkeypatch.setattr(sdmx_ecb, "fetch_series", boom)
    result = asyncio.run(ECBSFunction().execute(**params))
    assert result.data["status"] == "input_error"
    assert fragment in result.data["reason"]


def test_policy_rate_series_is_not_seasonally_adjusted_by_definition(monkeypatch):
    async def fake(series_id: str) -> FetchResult:
        return _result([("2025-06-01", 2.25)])

    monkeypatch.setattr(sdmx_ecb, "fetch_series", fake)
    result = asyncio.run(ECBSFunction().execute(preset="ecb-dfr", date_range="MAX"))
    assert result.data["seasonal_adjustment"] == "not applicable"
