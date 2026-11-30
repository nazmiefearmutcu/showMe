"""STCA handler contract: presets, series with table and vector ids, province filter, vector finder, named states.

Network is mocked with the explorer's MockTransport seam; no test reaches statcan.gc.ca.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import httpx
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro.explorer import common, statcan_finder, statcan_vector_info
from showme.engine.functions.macro import stca as stca_module
from showme.manifest.registry import REGISTRY
from showme.manifest.seeds import load_seeds
from showme.manifest.seeds.stca_seed import stca as stca_manifest

FIX = Path(__file__).parent.parent / "fixtures" / "dexp"

_ONTARIO_COORD = "2.1.0.0.0.0.0.0.0.0"


def _fx(name: str) -> dict:
    return json.loads((FIX / name).read_text(encoding="utf-8"))


def _json_response(payload, status: int = 200) -> httpx.Response:
    return httpx.Response(status, content=json.dumps(payload).encode("utf-8"),
                          headers={"content-type": "application/json"})


async def _no_pace(host: str, min_gap_s: float) -> None:  # noqa: ARG001
    return None


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    common.clear_cache()
    monkeypatch.setattr(common, "_pace", _no_pace)
    monkeypatch.setattr(common, "_TRANSPORT", None)
    yield
    common.clear_cache()


def _route(monkeypatch, responder) -> list[httpx.Request]:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return responder(request)

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(handler))
    return seen


def _vector_payload(vector_id: int) -> list[dict]:
    """The WDS vector answer shape: two real points and one gap (null) in the middle."""
    return [{"status": "SUCCESS", "object": {
        "vectorId": vector_id,
        "vectorDataPoint": [
            {"refPer": "2024-01-01", "value": 160.1, "decimals": 1, "scalarFactorCode": 0},
            {"refPer": "2024-02-01", "value": None, "decimals": 1, "scalarFactorCode": 0},
            {"refPer": "2024-03-01", "value": 160.8, "decimals": 1, "scalarFactorCode": 0},
        ]}}]


def _info_payload(product_id: int, coordinate: str) -> list[dict]:
    return [{"status": "SUCCESS", "object": {"vectorId": 0, "productId": product_id, "coordinate": coordinate}}]


def _wds_responder(product_id: int = 18100004, coordinate: str = "1.1.0.0.0.0.0.0.0.0", *, info_ok: bool = True):
    def responder(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)[0]
        path = request.url.path
        if path.endswith("/getDataFromVectorsAndLatestNPeriods"):
            return _json_response(_vector_payload(int(body["vectorId"])))
        if path.endswith("/getSeriesInfoFromVector"):
            if not info_ok:
                return _json_response([{"status": "FAILURE", "object": None}])
            return _json_response(_info_payload(product_id, coordinate))
        if path.endswith("/getCubeMetadata"):
            return _json_response(_fx("statcan_cube.json"))
        raise AssertionError(f"unexpected URL {request.url}")
    return responder


def _stca():
    return FunctionRegistry.get("STCA")()


def _execute(**params):
    return asyncio.run(_stca().execute(None, **params))


# ---------------------------------------------------------------- registration


def test_stca_is_registered_for_lookup_by_code():
    assert FunctionRegistry.get("STCA") is not None
    assert FunctionRegistry.get("STCA") is stca_module.STCAFunction


def test_stca_has_a_one_line_description():
    assert stca_module.STCAFunction.description
    assert "\n" not in stca_module.STCAFunction.description


def test_stca_seed_is_registered_and_every_input_is_read_by_the_handler():
    load_seeds()
    assert "STCA" in REGISTRY.codes()
    assert REGISTRY.get("STCA") is stca_manifest
    src = Path(stca_module.__file__).read_text(encoding="utf-8")
    unread = [spec.name for spec in stca_manifest.inputs if f'"{spec.name}"' not in src]
    assert unread == [], f"seed declares inputs the handler never reads: {unread}"


def test_stca_seed_presets_match_the_statcan_catalogue():
    from showme.engine.data_sources.macro import explorer

    seed = next(spec for spec in stca_manifest.inputs if spec.name == "preset").options or []
    assert sorted(seed) == sorted(item["key"] for item in explorer.PRESETS if item["provider"] == "statcan")


# ---------------------------------------------------------------- presets


def test_presets_mode_lists_statcan_series_without_network(monkeypatch):
    _route(monkeypatch, lambda request: pytest.fail("presets must not touch the network"))
    result = _execute(mode="presets")
    presets = {row["key"]: row for row in result.data["presets"]}
    assert result.data["status"] == "ok"
    assert {"statcan-cpi", "statcan-gdp", "statcan-gdp-provincial", "statcan-labour-force",
            "statcan-housing-starts"} <= set(presets)
    assert presets["statcan-cpi"]["vector"] == "v41690973"
    assert "Ontario" in presets["statcan-labour-force"]["provinces"]
    assert presets["statcan-cpi"]["provinces"] == []


# ---------------------------------------------------------------- series


def test_series_returns_table_vector_coordinate_gaps_and_cards(monkeypatch):
    seen = _route(monkeypatch, _wds_responder(18100004, "1.1.0.0.0.0.0.0.0.0"))
    result = _execute(mode="series", preset="statcan-cpi", date_range="MAX")
    data = result.data
    assert data["data_state"] == "ok"
    assert data["vector"] == "v41690973"
    assert data["table"] == "18-10-0004"
    assert data["product_id"] == 18100004
    assert data["coordinate"] == "1.1.0.0.0.0.0.0.0.0"
    assert data["cube_title"] == "Gross domestic product (GDP) at basic prices, by industry, monthly"
    assert data["series"]["title"] == "Canada CPI, all-items"
    values = [obs["value"] for obs in data["series"]["observations"]]
    assert values == [160.1, None, 160.8]
    assert data["as_of"] == "2024-03-01"
    latest = next(card for card in data["cards"] if card["key"] == "latest")
    assert latest["value"] == 160.8
    # The data call asks for the monthly window the handler needs.
    body = json.loads(next(r for r in seen if r.url.path.endswith("DataFromVectorsAndLatestNPeriods")).content)
    assert body[0]["latestN"] == stca_module.LATEST_N
    assert result.sources == ["Statistics Canada (WDS)"]


def test_province_preset_fetches_the_chosen_province_vector(monkeypatch):
    seen = _route(monkeypatch, _wds_responder(36100487, _ONTARIO_COORD))
    result = _execute(mode="series", preset="statcan-gdp-provincial", province="Ontario", date_range="MAX")
    assert result.data["data_state"] == "ok"
    assert result.data["vector"] == "v64601098"
    assert result.data["province"] == "Ontario"
    assert "Quebec" in result.data["province_options"]
    body = json.loads(next(r for r in seen if r.url.path.endswith("DataFromVectorsAndLatestNPeriods")).content)
    assert body[0]["vectorId"] == 64601098
    # The coordinate names the member: Geography = Ontario.
    assert {"dimension": "Geography", "member": "Ontario"} in result.data["members"]


def test_province_outside_the_preset_is_input_error_without_network(monkeypatch):
    _route(monkeypatch, lambda request: pytest.fail("a bad province must not reach the network"))
    result = _execute(mode="series", preset="statcan-labour-force", province="Atlantis")
    assert result.data["data_state"] == "input_error"
    assert result.data["series"] is None
    assert "Ontario" in result.data["next_actions"][0]


def test_national_only_series_rejects_a_province(monkeypatch):
    _route(monkeypatch, lambda request: pytest.fail("must not reach the network"))
    result = _execute(mode="series", preset="statcan-cpi", province="Ontario")
    assert result.data["data_state"] == "input_error"
    assert "national only" in result.data["reason"]


def test_unknown_preset_and_bad_vector_are_input_errors(monkeypatch):
    _route(monkeypatch, lambda request: pytest.fail("must not reach the network"))
    assert _execute(mode="series", preset="statcan-nope").data["data_state"] == "input_error"
    assert _execute(mode="series", vector="not-a-vector").data["data_state"] == "input_error"


def test_typed_vector_overrides_the_preset(monkeypatch):
    seen = _route(monkeypatch, _wds_responder(18100004))
    result = _execute(mode="series", vector="v41690973", preset="statcan-gdp", date_range="MAX")
    assert result.data["vector"] == "v41690973"
    assert result.data["series"]["title"] == "Statistics Canada vector v41690973"
    assert result.data["preset"] is None
    assert any(r.url.path.endswith("DataFromVectorsAndLatestNPeriods") for r in seen)


def test_unknown_vector_keeps_series_and_names_the_missing_table(monkeypatch):
    _route(monkeypatch, _wds_responder(info_ok=False))
    result = _execute(mode="series", preset="statcan-cpi", date_range="MAX")
    assert result.data["data_state"] == "ok"
    assert result.data["table"] is None
    assert any("does not list vector" in w for w in result.warnings)


def test_provider_outage_is_a_named_state_never_values(monkeypatch):
    _route(monkeypatch, lambda request: httpx.Response(503))
    result = _execute(mode="series", preset="statcan-cpi")
    assert result.data["data_state"] not in ("ok", "empty")
    assert result.data["series"] is None
    assert result.data["rows"] == []


def test_series_with_no_numeric_points_is_empty_not_zero(monkeypatch):
    def responder(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("DataFromVectorsAndLatestNPeriods"):
            body = json.loads(request.content)[0]
            return _json_response([{"status": "SUCCESS", "object": {"vectorId": body["vectorId"], "vectorDataPoint": [
                {"refPer": "2024-01-01", "value": None, "decimals": 1, "scalarFactorCode": 0}]}}])
        return _wds_responder()(request)

    _route(monkeypatch, responder)
    result = _execute(mode="series", preset="statcan-cpi", date_range="MAX")
    assert result.data["data_state"] == "empty"
    assert result.data["cards"] == []


# ---------------------------------------------------------------- vector finder


def test_find_resolves_a_table_member_to_its_vector(monkeypatch):
    def responder(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/getCubeMetadata"):
            return _json_response(_fx("statcan_cube.json"))
        if path.endswith("/getSeriesInfoFromCubePidCoord"):
            coordinate = json.loads(request.content)[0]["coordinate"]
            if coordinate == _ONTARIO_COORD:
                return _json_response([{"status": "SUCCESS", "object": {"vectorId": 65201211, "coordinate": coordinate}}])
            return _json_response([{"status": "FAILURE", "object": None}])
        raise AssertionError(f"unexpected URL {request.url}")

    _route(monkeypatch, responder)
    result = _execute(mode="find", query="36-10-0104 Ontario")
    assert result.data["data_state"] == "ok"
    assert [row["id"] for row in result.data["results"]] == ["v65201211"]
    assert result.data["results"][0]["dataset"] == "36-10-0104"
    assert result.data["count"] == 1


def test_find_needs_a_table_number_and_a_member_word(monkeypatch):
    _route(monkeypatch, lambda request: pytest.fail("must not reach the network"))
    assert _execute(mode="find", query="Ontario").data["data_state"] == "input_error"
    assert _execute(mode="find", query="ON").data["data_state"] == "input_error"


def test_unknown_mode_is_input_error():
    result = _execute(mode="bogus")
    assert result.data["data_state"] == "input_error"


def test_describe_coordinate_skips_positions_the_table_does_not_have():
    dims = [{"position": 1, "name": "Geography", "members": [{"id": 2, "name": "Ontario"}]}]
    # Position 2 is not a dimension of this table, and member 5 is not in position 1.
    assert statcan_vector_info.describe_coordinate(dims, "2.5.0.0") == [{"dimension": "Geography", "member": "Ontario"}]
    assert statcan_vector_info.describe_coordinate(dims, "9.0.0.0") == []
    assert statcan_vector_info.describe_coordinate(dims, None) == []
    assert statcan_finder.table_number(36100487) == "36-10-0487"


# ---------------------------------------------------------------- table filters (sex, age, product, geography)

_LFS_TABLE = "14-10-0287"
_LFS_PRODUCT = 14100287
_LFS_CUBE = [{"status": "SUCCESS", "object": {
    "productId": _LFS_PRODUCT,
    "cubeTitleEn": "Labour force characteristics by sex and age group, monthly",
    "dimension": [
        {"dimensionPositionId": 1, "dimensionNameEn": "Geography", "member": [
            {"memberId": 1, "memberNameEn": "Canada"}, {"memberId": 2, "memberNameEn": "Ontario"}]},
        {"dimensionPositionId": 2, "dimensionNameEn": "Sex", "member": [
            {"memberId": 1, "memberNameEn": "Both sexes"}, {"memberId": 2, "memberNameEn": "Males"},
            {"memberId": 3, "memberNameEn": "Females"}]},
        {"dimensionPositionId": 3, "dimensionNameEn": "Age group", "member": [
            {"memberId": 1, "memberNameEn": "15 years and over"}, {"memberId": 2, "memberNameEn": "25 to 54 years"},
            {"memberId": 3, "memberNameEn": "15 to 24 years"}, {"memberId": 4, "memberNameEn": "55 years and over"}]},
        {"dimensionPositionId": 4, "dimensionNameEn": "Labour force characteristics", "member": [
            {"memberId": 1, "memberNameEn": "Employment"}, {"memberId": 2, "memberNameEn": "Unemployment rate"}]},
    ],
}}]

# Ontario (geography 2), Females (sex 3), 25 to 54 years (age 2), Employment (1); other positions are 0.
_FEMALE_25_54_ONTARIO_EMPLOYMENT = "2.3.2.1.0.0.0.0.0.0"


def _table_responder(coord_to_vector: dict[str, int], seen_coords: list[str] | None = None):
    vector_to_coord = {vector: coord for coord, vector in coord_to_vector.items()}

    def responder(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)[0]
        path = request.url.path
        if path.endswith("/getCubeMetadata"):
            return _json_response(_LFS_CUBE)
        if path.endswith("/getSeriesInfoFromCubePidCoord"):
            if seen_coords is not None:
                seen_coords.append(body["coordinate"])
            vector = coord_to_vector.get(body["coordinate"])
            if vector is None:
                return _json_response([{"status": "FAILURE", "object": None}])
            return _json_response([{"status": "SUCCESS", "object": {"vectorId": vector, "coordinate": body["coordinate"]}}])
        if path.endswith("/getSeriesInfoFromVector"):
            vector = int(body["vectorId"])
            return _json_response(_info_payload(_LFS_PRODUCT, vector_to_coord[vector]))
        if path.endswith("/getDataFromVectorsAndLatestNPeriods"):
            return _json_response(_vector_payload(int(body["vectorId"])))
        raise AssertionError(f"unexpected URL {request.url}")

    return responder


def test_parse_filters_splits_on_semicolon_and_first_equals():
    pairs = statcan_finder.parse_filters("Sex = Females; Age group = 25 to 54 years;")
    assert pairs == [("Sex", "Females"), ("Age group", "25 to 54 years")]
    assert statcan_finder.parse_filters("   ") == []


def test_parse_filters_without_member_is_input_error():
    with pytest.raises(common.ProviderError) as info:
        statcan_finder.parse_filters("Sex; Age group = 25 to 54 years")
    assert info.value.state == "input_error"


def test_cube_mode_lists_dimensions_and_members_without_values(monkeypatch):
    _route(monkeypatch, _table_responder({}))
    result = _execute(mode="cube", table=_LFS_TABLE)
    data = result.data
    assert data["data_state"] == "ok"
    assert data["table"] == _LFS_TABLE
    assert data["series"] is None and data["rows"] == []
    sex = next(dim for dim in data["dimensions"] if dim["name"] == "Sex")
    assert [m["name"] for m in sex["members"]] == ["Both sexes", "Males", "Females"]
    assert data["truncated"] is False


def test_cube_mode_rejects_a_table_with_words_or_no_table_without_network(monkeypatch):
    _route(monkeypatch, lambda request: pytest.fail("a bad table must not reach the network"))
    assert _execute(mode="cube", table="").data["data_state"] == "input_error"
    assert _execute(mode="cube", table="14-10-0287 Ontario").data["data_state"] == "input_error"


def test_table_filters_resolve_one_vector_and_name_the_chosen_members(monkeypatch):
    coords: list[str] = []
    seen = _route(monkeypatch, _table_responder({_FEMALE_25_54_ONTARIO_EMPLOYMENT: 2025}, coords))
    result = _execute(
        mode="series", table=_LFS_TABLE, date_range="MAX",
        filters="Geography = Ontario; Sex = Females; Age group = 25 to 54 years; Labour force characteristics = Employment",
    )
    data = result.data
    assert data["data_state"] == "ok"
    assert data["vector"] == "v2025"
    assert data["table"] == _LFS_TABLE
    assert data["coordinate"] == _FEMALE_25_54_ONTARIO_EMPLOYMENT
    assert data["table_mode"] is True
    assert {"dimension": "Sex", "member": "Females"} in data["filters"]
    assert data["defaults"] == []
    assert coords == [_FEMALE_25_54_ONTARIO_EMPLOYMENT]
    body = json.loads(next(r for r in seen if r.url.path.endswith("DataFromVectorsAndLatestNPeriods")).content)
    assert body[0]["vectorId"] == 2025
    assert result.sources == ["Statistics Canada (WDS)"]


def test_unfiltered_dimensions_take_the_first_member_and_say_so(monkeypatch):
    coords: list[str] = []
    _route(monkeypatch, _table_responder({"1.3.1.1.0.0.0.0.0.0": 777}, coords))
    result = _execute(mode="series", table=_LFS_TABLE, date_range="MAX", filters="Sex = Females")
    data = result.data
    assert data["data_state"] == "ok"
    assert data["vector"] == "v777"
    assert coords == ["1.3.1.1.0.0.0.0.0.0"]
    assert {"dimension": "Geography", "member": "Canada"} in data["defaults"]
    assert {"dimension": "Age group", "member": "15 years and over"} in data["defaults"]


def test_table_without_filters_uses_every_first_member(monkeypatch):
    _route(monkeypatch, _table_responder({"1.1.1.1.0.0.0.0.0.0": 1234}))
    result = _execute(mode="series", table=_LFS_TABLE, date_range="MAX")
    assert result.data["vector"] == "v1234"
    assert result.data["filters"] == []
    assert len(result.data["defaults"]) == 4


def test_unknown_dimension_lists_the_real_dimensions_and_skips_the_coordinate_lookup(monkeypatch):
    coords: list[str] = []
    _route(monkeypatch, _table_responder({}, coords))
    result = _execute(mode="series", table=_LFS_TABLE, filters="Province = Ontario")
    assert result.data["data_state"] == "input_error"
    assert result.data["series"] is None
    assert "Sex" in result.data["next_actions"][0]
    assert coords == []


def test_ambiguous_member_is_input_error_with_the_full_names(monkeypatch):
    _route(monkeypatch, _table_responder({}))
    result = _execute(mode="series", table=_LFS_TABLE, filters="Age group = years")
    assert result.data["data_state"] == "input_error"
    assert "matches" in result.data["reason"]
    assert "15 years and over" in result.data["next_actions"][0]


def test_two_members_of_one_dimension_is_an_input_error(monkeypatch):
    _route(monkeypatch, _table_responder({}))
    result = _execute(mode="series", table=_LFS_TABLE, filters="Sex = Males; Sex = Females")
    assert result.data["data_state"] == "input_error"
    assert "different members" in result.data["reason"]


def test_combination_without_a_vector_is_empty_not_zero(monkeypatch):
    _route(monkeypatch, _table_responder({}))
    result = _execute(mode="series", table=_LFS_TABLE, filters="Sex = Females")
    assert result.data["data_state"] == "empty"
    assert result.data["series"] is None
    assert result.data["rows"] == []


def test_table_series_with_words_in_table_field_is_input_error(monkeypatch):
    _route(monkeypatch, lambda request: pytest.fail("must not reach the network"))
    result = _execute(mode="series", table="14-10-0287 Ontario")
    assert result.data["data_state"] == "input_error"


def test_cube_mode_and_table_inputs_are_declared():
    assert "cube" in stca_module.MODES
    names = {spec.name for spec in stca_manifest.inputs}
    assert {"table", "filters"} <= names


def test_find_says_when_more_members_match_than_it_resolves(monkeypatch):
    """Matches beyond the resolve cap are named in the note, never dropped silently."""
    from showme.engine.data_sources.macro.explorer import statcan_finder

    members = [{"id": 100 + i, "name": f"Region {i}"} for i in range(12)]
    cube = {"title": "Synthetic table", "dimensions": [
        {"position": 1, "name": "Geography", "members": members},
    ]}

    async def fake_cube(product_id):
        return cube

    resolved: list[str] = []

    async def fake_vector(product_id, coordinate):
        resolved.append(coordinate)
        return 900000 + len(resolved)

    monkeypatch.setattr(statcan_finder, "fetch_cube", fake_cube)
    monkeypatch.setattr(statcan_finder, "resolve_vector", fake_vector)
    rows, notes = asyncio.run(statcan_finder.find_vectors("36-10-0104 Region", limit=30))
    assert len(rows) == statcan_finder.MAX_RESOLVE
    assert len(resolved) == statcan_finder.MAX_RESOLVE
    assert any("12 members match" in note and "best 8" in note for note in notes)


def test_find_adds_no_cap_note_when_every_match_is_resolved(monkeypatch):
    from showme.engine.data_sources.macro.explorer import statcan_finder

    cube = {"title": "Synthetic table", "dimensions": [
        {"position": 1, "name": "Geography", "members": [{"id": 1, "name": "Ontario"}, {"id": 2, "name": "Quebec"}]},
    ]}

    async def fake_cube(product_id):
        return cube

    async def fake_vector(product_id, coordinate):
        return 5

    monkeypatch.setattr(statcan_finder, "fetch_cube", fake_cube)
    monkeypatch.setattr(statcan_finder, "resolve_vector", fake_vector)
    _rows, notes = asyncio.run(statcan_finder.find_vectors("36-10-0104 Ontario", limit=30))
    assert not any("members match" in note for note in notes)
