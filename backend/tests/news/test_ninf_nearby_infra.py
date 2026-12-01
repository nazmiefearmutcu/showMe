"""NINF nearby infrastructure: Overpass lookup, classification, cache, named failure states, registration.

Every network call is served by an httpx.MockTransport, so nothing reaches the real Overpass or Nominatim.
"""

from __future__ import annotations

import asyncio

import httpx
import pytest

import showme.manifest.seeds.ninf_seed  # noqa: F401  (registers the manifest)
from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.maritime import geocode as place_geocode
from showme.engine.functions.news import ninf as ninf_module
from showme.engine.functions.news.ninf import NINFFunction
from showme.engine.services import nearby_infra as ni
from showme.manifest.registry import REGISTRY

LONDON = (51.5074, -0.1278)
PARIS = (48.8566, 2.3522)


@pytest.fixture(autouse=True)
def _no_spacing_and_fresh_cache(monkeypatch):
    monkeypatch.setattr(ni, "MIN_INTERVAL_S", 0.0)
    ni.reset_cache()
    yield
    ni.reset_cache()


def _overpass_payload() -> dict:
    return {
        "elements": [
            {"type": "way", "id": 11, "center": {"lat": 51.6, "lon": -0.1}, "tags": {"aeroway": "aerodrome", "name": "Near Field"}},
            {"type": "node", "id": 12, "lat": 51.7, "lon": -0.2, "tags": {"power": "plant"}},
            {"type": "relation", "id": 13, "center": {"lat": 51.4, "lon": -0.3}, "tags": {"landuse": "military", "name": "Garrison"}},
            {"type": "way", "id": 14, "center": {"lat": 51.55, "lon": -0.05}, "tags": {"harbour": "yes", "name": "Docks"}},
            {"type": "node", "id": 15, "lat": 48.8566, "lon": 2.3522, "tags": {"aeroway": "aerodrome", "name": "Far Paris"}},
            {"type": "node", "id": 16, "tags": {"aeroway": "aerodrome", "name": "No position"}},
            {"type": "node", "id": 17, "lat": 51.5, "lon": -0.12, "tags": {"shop": "bakery"}},
        ]
    }


_REAL_ASYNC_CLIENT = httpx.AsyncClient


def _client(handler) -> httpx.AsyncClient:
    return _REAL_ASYNC_CLIENT(transport=httpx.MockTransport(handler))


def _run(coro):
    return asyncio.run(coro)


def test_haversine_matches_known_distance():
    d = ni.haversine_km(*LONDON, *PARIS)
    assert 342.0 < d < 345.0
    assert ni.haversine_km(10.0, 20.0, 10.0, 20.0) == pytest.approx(0.0, abs=1e-9)


def test_ninf_is_registered_with_the_function_registry():
    assert FunctionRegistry.get("NINF") is not None
    assert FunctionRegistry.get("NINF") is NINFFunction


def test_ninf_manifest_is_registered_and_names_overpass():
    manifest = REGISTRY.get("NINF")
    assert manifest.code == "NINF"
    assert manifest.provider_chain.primary == "openstreetmap_overpass"


def test_build_query_names_each_requested_kind_and_radius():
    query = ni.build_query(51.5, -0.12, 150, ["airport", "port"])
    assert 'around:150000,51.500000,-0.120000' in query
    assert '"aeroway"="aerodrome"' in query
    assert '"harbour"' in query
    assert "power" not in query
    assert query.rstrip().endswith("out center tags 500;")


def test_classify_maps_osm_tags_to_kinds():
    assert ni.classify({"aeroway": "aerodrome"}) == "airport"
    assert ni.classify({"power": "plant"}) == "power_plant"
    assert ni.classify({"military": "barracks"}) == "military"
    assert ni.classify({"landuse": "port"}) == "port"
    assert ni.classify({"shop": "bakery"}) is None


def test_parse_elements_keeps_kinds_inside_radius_nearest_first():
    items = ni.parse_elements(_overpass_payload(), 51.5, -0.12, 150, list(ni.KINDS))
    names = [i["name"] for i in items]
    # Approximate distances from (51.5, -0.12): Docks ~7 km, Near Field ~11 km, Garrison ~17 km, power plant ~23 km.
    assert names == ["Docks", "Near Field", "Garrison", "Unnamed power plant"]
    distances = [i["distance_km"] for i in items]
    assert distances == sorted(distances)
    assert all(d <= 150 for d in distances)
    assert {i["kind"] for i in items} == {"airport", "military", "power_plant", "port"}
    assert "Far Paris" not in names
    assert "No position" not in names
    assert all(i["name"] != "" for i in items)


def test_unnamed_items_are_labelled_not_dropped():
    items = ni.parse_elements(_overpass_payload(), 51.5, -0.12, 150, ["power_plant"])
    assert items[0]["name"] == "Unnamed power plant"
    assert items[0]["named"] is False


def test_lookup_returns_items_with_attribution_and_as_of():
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=_overpass_payload())

    out = _run(ni.lookup(51.5, -0.12, radius_km=150, client=_client(handler)))
    assert out["status"] == "ok"
    assert out["attribution"].startswith("© OpenStreetMap contributors")
    assert out["as_of"]
    assert out["counts"]["airport"] == 1
    assert len(seen) == 1
    assert seen[0].headers["User-Agent"].startswith("showMe-terminal")


def test_lookup_no_results_is_a_distinct_named_state():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"elements": []})

    out = _run(ni.lookup(0.0, 0.0, radius_km=50, client=_client(handler)))
    assert out["status"] == "no_results"
    assert "within 50 km" in out["reason"]
    assert out["items"] == []


def test_rate_limit_is_provider_unavailable_not_no_results():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(429, text="slow down")

    out = _run(ni.lookup(51.5, -0.12, client=_client(handler)))
    assert out["status"] == "provider_unavailable"
    assert "rate limited" in out["reason"]
    assert out["items"] == []


def test_transport_failure_is_provider_unavailable():
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("no route", request=request)

    out = _run(ni.lookup(51.5, -0.12, client=_client(handler)))
    assert out["status"] == "provider_unavailable"
    assert "unreachable" in out["reason"]


def test_overpass_runtime_error_remark_is_not_an_empty_answer():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"elements": [], "remark": "runtime error: Query timed out"})

    out = _run(ni.lookup(51.5, -0.12, client=_client(handler)))
    assert out["status"] == "provider_unavailable"


def test_results_are_cached_per_geocode_and_radius():
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return httpx.Response(200, json=_overpass_payload())

    client = _client(handler)
    first = _run(ni.lookup(51.5001, -0.1201, radius_km=150, client=client))
    second = _run(ni.lookup(51.5002, -0.1202, radius_km=150, client=client))
    assert calls["n"] == 1
    assert second["cached"] is True
    assert first["items"] == second["items"]
    _run(ni.lookup(51.5, -0.12, radius_km=40, client=client))
    assert calls["n"] == 2


@pytest.mark.parametrize(
    ("lat", "lon", "radius", "kinds", "status"),
    [
        (999, 0, 150, None, "invalid_location"),
        (51.5, None, 150, None, "invalid_location"),
        (51.5, -0.1, 0, None, "invalid_radius"),
        (51.5, -0.1, 301, None, "invalid_radius"),
        (51.5, -0.1, 150, ["bogus"], "invalid_kinds"),
    ],
)
def test_invalid_inputs_are_named_states_without_network(lat, lon, radius, kinds, status):
    def handler(request: httpx.Request) -> httpx.Response:  # pragma: no cover - must not run
        raise AssertionError("no network call for invalid input")

    out = _run(ni.lookup(lat, lon, radius_km=radius, kinds=kinds, client=_client(handler)))
    assert out["status"] == status


def test_execute_with_coordinates_returns_live_result(monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=_overpass_payload())

    monkeypatch.setattr(ni.httpx, "AsyncClient", lambda *a, **k: _client(handler))
    result = _run(NINFFunction().execute(lat=51.5, lon=-0.12, radius_km=150))
    assert result.data["status"] == "ok"
    assert result.metadata["live"] is True
    assert result.data["geocode"] is None
    assert "openstreetmap_overpass" in result.sources


def test_execute_geocodes_a_place_name_first(monkeypatch):
    async def fake_search(query, *, limit=10, client=None):
        assert query == "Rotterdam"
        return [{"name": "Rotterdam", "display_name": "Rotterdam, Netherlands", "lat": 51.9, "lon": 4.48}]

    def handler(request: httpx.Request) -> httpx.Response:
        body = request.content.decode()
        assert "51.900000" in body  # the geocoded point drives the Overpass query
        return httpx.Response(200, json={"elements": []})

    monkeypatch.setattr(place_geocode, "search_places", fake_search)
    monkeypatch.setattr(ni.httpx, "AsyncClient", lambda *a, **k: _client(handler))
    result = _run(NINFFunction().execute(place="Rotterdam"))
    assert result.data["geocode"]["source"] == "OpenStreetMap Nominatim"
    assert result.data["geocode"]["name"] == "Rotterdam, Netherlands"
    assert result.data["status"] == "no_results"


def test_execute_failed_geocode_is_no_geocode_not_zero(monkeypatch):
    async def fake_search(query, *, limit=10, client=None):
        raise place_geocode.GeocodeError("Nominatim answered HTTP 503")

    monkeypatch.setattr(place_geocode, "search_places", fake_search)
    result = _run(NINFFunction().execute(place="Nowhere land"))
    assert result.data["status"] == "no_geocode"
    assert "503" in result.data["reason"]
    assert result.data["items"] == []


def test_execute_location_missing_is_invalid_not_a_guess():
    result = _run(NINFFunction().execute())
    assert result.data["status"] == "invalid_location"
    assert result.metadata["live"] is False


def test_geocode_helper_signature_is_the_one_we_call():
    # The handler depends on search_places(query, *, limit) raising GeocodeError on failure.
    import inspect

    sig = inspect.signature(place_geocode.search_places)
    assert "limit" in sig.parameters
    assert issubclass(place_geocode.GeocodeError, Exception)
    assert ninf_module.NINFFunction is NINFFunction
