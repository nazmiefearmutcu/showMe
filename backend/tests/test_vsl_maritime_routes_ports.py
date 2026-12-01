"""VSL area header, UN/LOCODE-first port search and route destinations.

The AIS feed and the Nominatim geocoder are never reached: the geocoder is stubbed, the AIS key is
unset, and every test points the store and the catalogue at a temporary folder.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from showme.engine.data_sources.maritime import aisstream, geocode, unlocode
from showme.engine.functions.geo import vsl
from showme.engine.services import maritime_model as mm
from showme.engine.services import maritime_store as store

NOW = datetime.now(timezone.utc)

UNLOCODE_CSV = "\n".join(
    [
        ",NL,RTM,Rotterdam,Rotterdam,ZH,1-----3,AF,0101,,5155N 00430E,",
        ",SE,GOT,Göteborg,Goteborg,O,1-----3,AF,,,5742N 01158E,",
    ]
)


@pytest.fixture(autouse=True)
def _isolate(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db = tmp_path / "maritime.sqlite3"
    monkeypatch.setattr(vsl, "_db_path", lambda: db)
    monkeypatch.setattr(vsl, "_snapshot_cache", {"at": 0.0, "key": None, "meta": None})
    monkeypatch.delenv(aisstream.KEY_ENV, raising=False)
    monkeypatch.setattr(unlocode, "catalogue_path", lambda: tmp_path / "absent_unlocode.csv")
    yield db


@pytest.fixture
def installed_catalogue(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / "unlocode_loc.csv"
    path.write_text(UNLOCODE_CSV + "\n", encoding="utf-8")
    monkeypatch.setattr(unlocode, "catalogue_path", lambda: path)
    return path


def _run(coro):
    return asyncio.run(coro)


def _pos(mmsi: int, ts: str, lat: float, lon: float, sog: float | None = 0.0) -> dict:
    return {"mmsi": mmsi, "ts": ts, "lat": lat, "lon": lon, "sog": sog, "cog": 90.0, "heading": None}


def _seed(db: Path) -> None:
    conn = store.connect(db)
    recent = (NOW - timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
    store.write_snapshot(
        conn,
        [_pos(211000001, recent, 51.95, 4.2, 12.4), _pos(538000002, recent, 1.2, 103.8, 0.2)],
        [
            {"mmsi": 211000001, "imo": 9321483, "name": "EXAMPLE TANKER", "destination": "ROTTERDAM", "ship_type": 80},
            {"mmsi": 538000002, "imo": 9123456, "name": "SAMPLE BULK", "destination": "SINGAPORE", "ship_type": 70},
        ],
        now=NOW,
    )
    conn.close()


def test_area_result_states_store_window_and_cache_age(_isolate):
    _seed(_isolate)
    d = _run(vsl.VSLFunction().execute(view="area", bbox="50,0,60,10")).data
    assert d["store_window"]["hours"] == 2
    assert d["store_window"]["from_utc"] < d["store_window"]["to_utc"]
    assert d["cache"]["newest_stored_utc"] is not None
    assert d["cache"]["age_min"] is not None and 0 <= d["cache"]["age_min"] < 120


def test_area_cache_age_is_null_for_an_empty_store(_isolate):
    d = _run(vsl.VSLFunction().execute(view="area", bbox="50,0,60,10")).data
    assert d["cache"] == {"newest_stored_utc": None, "age_min": None}


def test_ports_prefer_an_installed_unlocode_catalogue_before_nominatim(installed_catalogue, monkeypatch):
    async def must_not_call(query, *, limit=10, client=None):
        raise AssertionError("Nominatim must not be called when the catalogue answers")

    monkeypatch.setattr(geocode, "search_places", must_not_call)
    d = _run(vsl.VSLFunction().execute(view="ports", query="Rotterdam")).data
    assert d["status"] == "ok"
    assert d["ports"][0]["locode"] == "NLRTM"
    assert d["ports"][0]["class"] == "port"
    assert d["ports"][0]["lat"] == pytest.approx(51.916667, abs=1e-5)
    assert {s["id"]: s["status"] for s in d["sources"]}["unlocode"] == "ok"


def test_ports_fall_back_to_nominatim_when_the_catalogue_has_no_match(installed_catalogue, monkeypatch):
    async def fake(query, *, limit=10, client=None):
        assert query == "Zzzzton port"
        return [{"name": "Zzzzton", "lat": 1.0, "lon": 2.0, "class": "place", "type": "village"}]

    monkeypatch.setattr(geocode, "search_places", fake)
    d = _run(vsl.VSLFunction().execute(view="ports", query="Zzzzton")).data
    assert d["ports"][0]["name"] == "Zzzzton"
    assert any("not a UN/LOCODE" in n for n in d["notes"])


def test_ports_without_the_catalogue_say_the_file_is_not_installed(monkeypatch):
    async def fake(query, *, limit=10, client=None):
        return []

    monkeypatch.setattr(geocode, "search_places", fake)
    d = _run(vsl.VSLFunction().execute(view="ports", query="Rotterdam")).data
    assert d["status"] == "empty"
    src = {s["id"]: s for s in d["sources"]}
    assert src["unlocode"]["status"] == "not_installed"
    assert any("not bundled" in n for n in d["notes"])


def test_routes_resolve_destination_to_port_and_keep_progress_null_without_origin(_isolate, installed_catalogue):
    _seed(_isolate)
    d = _run(vsl.VSLFunction().execute(view="routes")).data
    routes = {r["destination"]: r for r in d["routes"]}
    assert routes["ROTTERDAM"]["destination_port"]["locode"] == "NLRTM"
    assert routes["ROTTERDAM"]["progress"] is None  # the feed carries no origin
    assert routes["SINGAPORE"]["destination_port"] is None
    assert routes["SINGAPORE"]["progress"] is None


def test_routes_call_route_progress_with_destination_and_current_position(_isolate, installed_catalogue, monkeypatch):
    _seed(_isolate)
    calls: list[tuple] = []
    real = mm.route_progress

    def spy(origin, destination, current):
        calls.append((origin, destination, current))
        return real(origin, destination, current)

    monkeypatch.setattr(mm, "route_progress", spy)
    _run(vsl.VSLFunction().execute(view="routes"))
    pinned = [c for c in calls if c[1] is not None]
    assert pinned, "route_progress was not called for the resolved destination"
    origin, destination, current = pinned[0]
    assert origin is None
    assert destination[0] == pytest.approx(51.916667, abs=1e-5) and destination[1] == pytest.approx(4.5)
    assert current == pytest.approx((51.95, 4.2))


def test_routes_without_the_catalogue_name_the_missing_file_and_pin_nothing(_isolate):
    _seed(_isolate)
    d = _run(vsl.VSLFunction().execute(view="routes")).data
    assert all(r["destination_port"] is None for r in d["routes"])
    assert any("not installed" in n for n in d["notes"])


def test_routes_payload_lists_vessels_with_destination_and_first_mmsi(_isolate, installed_catalogue):
    _seed(_isolate)
    d = _run(vsl.VSLFunction().execute(view="routes")).data
    assert {v["mmsi"] for v in d["vessels"]} == {211000001, 538000002}
    routes = {r["destination"]: r for r in d["routes"]}
    assert routes["ROTTERDAM"]["first_mmsi"] == 211000001
