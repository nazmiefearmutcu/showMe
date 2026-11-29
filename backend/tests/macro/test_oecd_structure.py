"""OECD keys follow each dataflow's own dimension order (read from its data structure).

The current OECD API refuses ``format=`` on structure queries (HTTP 406) and answers them only for
the SDMX structure JSON media type; national accounts flows put ADJUSTMENT between FREQ and REF_AREA,
so a key that assumes FREQ.REF_AREA first asks for nothing. Offline: an httpx.MockTransport serves
the catalogue, one data structure and one data message.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import httpx
import pytest

from showme.engine.data_sources.macro import oecd_adapter
from showme.engine.data_sources.macro.explorer import common
from showme.engine.functions.macro.oecd import OECDFunction, parse_dimension_values

FIX = Path(__file__).resolve().parent.parent / "fixtures" / "macro_w4"
SDMX = json.loads((FIX / "oecd_sdmx.json").read_text(encoding="utf-8"))

REF = "OECD.SDD.NAD,DSD_NAMAIN1@DF_QNA_EXPENDITURE_GROWTH_OECD,1.1"
DIMS = [
    "FREQ", "ADJUSTMENT", "REF_AREA", "SECTOR", "COUNTERPART_SECTOR", "TRANSACTION", "INSTR_ASSET",
    "ACTIVITY", "EXPENDITURE", "UNIT_MEASURE", "PRICE_BASE", "TRANSFORMATION", "TABLE_IDENTIFIER",
]
CATALOGUE = {
    "data": {
        "dataflows": [
            {"id": "DSD_NAMAIN1@DF_QNA", "agencyID": "OECD.SDD.NAD", "version": "1.1",
             "name": "Quarterly National Accounts"},
            {"id": "DSD_NAMAIN1@DF_QNA_EXPENDITURE_GROWTH_OECD", "agencyID": "OECD.SDD.NAD", "version": "1.1",
             "name": "Quarterly real GDP growth - OECD countries"},
            {"id": "DSD_PRICES@DF_PRICES_ALL", "agencyID": "OECD.SDD.TPS", "version": "1.0",
             "name": "Consumer price indices"},
        ]
    }
}
# Positions deliberately out of list order: the parser must sort by position.
STRUCTURE = {
    "data": {
        "dataStructures": [{
            "id": "DSD_NAMAIN1",
            "dataStructureComponents": {
                "dimensionList": {
                    "dimensions": [{"id": d, "position": i} for i, d in reversed(list(enumerate(DIMS)))],
                },
            },
        }],
    }
}


async def _no_pace(host: str, min_gap_s: float) -> None:  # noqa: ARG001
    return None


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    common.clear_cache()
    monkeypatch.setattr(common, "_pace", _no_pace)
    monkeypatch.setattr(common, "_TRANSPORT", None)
    yield
    common.clear_cache()


def _serve(monkeypatch) -> list[httpx.Request]:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        path = request.url.path
        if path.endswith("/dataflow/all"):
            body = CATALOGUE
        elif "/dataflow/OECD.SDD.NAD/" in path:
            body = STRUCTURE
        elif "/data/" in path:
            body = SDMX
        else:
            return httpx.Response(404)
        return httpx.Response(200, content=json.dumps(body).encode("utf-8"),
                              headers={"content-type": "application/json"})

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(handler))
    return seen


def _run_fn(**params):
    return asyncio.run(OECDFunction().execute(None, **params))


def test_structure_queries_send_the_structure_json_accept_header_and_no_format(monkeypatch):
    seen = _serve(monkeypatch)
    rows = asyncio.run(oecd_adapter.list_dataflows())
    assert any(row["ref"] == REF for row in rows)
    catalogue = [req for req in seen if req.url.path.endswith("/dataflow/all")][0]
    assert "structure+json" in catalogue.headers.get("accept", "")
    assert catalogue.url.params.get("format") is None


def test_dimensions_are_read_in_position_order(monkeypatch):
    seen = _serve(monkeypatch)
    assert asyncio.run(oecd_adapter.flow_dimensions(REF)) == DIMS
    structure = [req for req in seen if "/dataflow/OECD.SDD.NAD/" in req.url.path][0]
    assert structure.url.params.get("references") == "datastructure"
    assert "structure+json" in structure.headers.get("accept", "")


def test_a_bare_id_has_no_structure_to_ask_for():
    assert asyncio.run(oecd_adapter.flow_dimensions("QNA")) == []


def test_key_places_frequency_and_countries_at_their_own_positions():
    key = oecd_adapter.compose_key_for(DIMS, "Q", ["USA", "GBR"], {"TRANSACTION": "B1GQ", "TRANSFORMATION": "G1"})
    assert key == "Q..USA+GBR...B1GQ......G1."
    assert len(key.split(".")) == len(DIMS)


def test_dimension_pairs_parse_and_bad_pairs_are_refused():
    assert parse_dimension_values("transaction=B1GQ, TRANSFORMATION=G1") == {"TRANSACTION": "B1GQ", "TRANSFORMATION": "G1"}
    assert parse_dimension_values("B1GQ..G1") is None
    with pytest.raises(ValueError):
        parse_dimension_values("TRANSACTION=B1GQ,G1")


def test_data_mode_builds_the_key_from_the_flow_structure(monkeypatch):
    seen = _serve(monkeypatch)
    result = _run_fn(mode="data", dataflow=REF, frequency="Q", countries="USA",
                     rest="TRANSACTION=B1GQ,TRANSFORMATION=G1")
    assert result.data["status"] == "ok"
    assert result.data["sdmx_key"] == "Q..USA...B1GQ......G1."
    assert result.data["dimensions"] == DIMS
    data_req = [req for req in seen if "/data/" in req.url.path][-1]
    assert data_req.url.path.endswith(f"/data/{REF}/Q..USA...B1GQ......G1.")


def test_a_legacy_bare_id_maps_to_the_current_flow_and_says_so(monkeypatch):
    seen = _serve(monkeypatch)
    result = _run_fn(mode="data", dataflow="QNA", frequency="Q", countries="USA")
    assert result.data["dataflow"] == "OECD.SDD.NAD,DSD_NAMAIN1@DF_QNA,1.1"
    assert any("resolved to OECD.SDD.NAD,DSD_NAMAIN1@DF_QNA,1.1" in w for w in result.warnings)
    data_req = [req for req in seen if "/data/" in req.url.path][-1]
    assert "/data/OECD.SDD.NAD,DSD_NAMAIN1@DF_QNA,1.1/Q..USA" in data_req.url.path


def test_an_unknown_dimension_is_an_input_error_that_lists_the_dimensions(monkeypatch):
    _serve(monkeypatch)
    result = _run_fn(mode="data", dataflow=REF, frequency="Q", countries="USA", rest="NOPE=1")
    assert result.data["status"] == "input_error"
    assert "NOPE" in result.data["reason"]
    assert result.data["dimensions"] == DIMS


def test_the_current_api_data_envelope_is_unwrapped(monkeypatch):
    """sdmx.oecd.org answers data as {"meta", "data": {"dataSets", "structure"}, "errors"}."""
    wrapped = {"meta": {"schema": "sdmx-json"}, "data": SDMX, "errors": []}

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=json.dumps(wrapped).encode("utf-8"),
                              headers={"content-type": "application/json"})

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(handler))
    result = asyncio.run(oecd_adapter.fetch_series(REF, "Q.USA"))
    assert result.series["observations"]


def test_unit_comes_from_the_unit_measure_dimension_when_no_attribute_names_it(monkeypatch):
    import copy

    message = copy.deepcopy(SDMX)
    structure = message.get("structure") or message["structures"][0]
    for attrs in (structure.get("attributes") or {}).values():
        if isinstance(attrs, list):
            attrs[:] = [a for a in attrs if a.get("id") not in ("UNIT", "UNIT_MEASURE", "UNIT_MULT")]
    structure["dimensions"]["series"].append(
        {"id": "UNIT_MEASURE", "values": [{"id": "PC", "name": "Percentage change"}]}
    )

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=json.dumps(message).encode("utf-8"),
                              headers={"content-type": "application/json"})

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(handler))
    result = asyncio.run(oecd_adapter.fetch_series(REF, "Q.USA"))
    assert result.series["unit"] == "Percentage change"
