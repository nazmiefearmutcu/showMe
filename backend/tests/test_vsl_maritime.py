"""VSL Maritime: registration, pure model, AIS parsing, bounded session, store and handler views.

The network is never touched: the AIS session is replaced by a fake websocket and the port
geocoder by a stub. Each test points the store at a temporary database.
"""

from __future__ import annotations

import asyncio
import json
import math
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.maritime import aisstream, geocode
from showme.engine.functions.geo import vsl
from showme.engine.services import maritime_model as mm
from showme.engine.services import maritime_store as store


NOW = datetime.now(timezone.utc)  # the handler windows on the wall clock, so fixtures are relative to it


@pytest.fixture(autouse=True)
def _isolate(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db = tmp_path / "maritime.sqlite3"
    monkeypatch.setattr(vsl, "_db_path", lambda: db)
    monkeypatch.setattr(vsl, "_snapshot_cache", {"at": 0.0, "key": None, "meta": None})
    monkeypatch.delenv(aisstream.KEY_ENV, raising=False)
    yield db


def _run(coro):
    return asyncio.run(coro)


def _pos(mmsi: int, ts: str, lat: float, lon: float, sog: float | None = 0.0, heading: float | None = None) -> dict:
    return {"mmsi": mmsi, "ts": ts, "lat": lat, "lon": lon, "sog": sog, "cog": 90.0, "heading": heading}


def _seed_store(db: Path, *, now: datetime = NOW) -> None:
    conn = store.connect(db)
    recent = (now - timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
    older = (now - timedelta(minutes=20)).strftime("%Y-%m-%dT%H:%M:%SZ")
    store.write_snapshot(
        conn,
        [
            _pos(211000001, older, 51.9, 4.1, 0.0),
            _pos(211000001, recent, 51.95, 4.2, 12.4, heading=95.0),
            _pos(538000002, recent, 1.2, 103.8, 0.2),
            _pos(372000003, recent, 35.0, 139.0, None),
        ],
        [
            {"mmsi": 211000001, "imo": 9321483, "name": "EXAMPLE TANKER", "destination": "ROTTERDAM", "ship_type": 80},
            {"mmsi": 538000002, "imo": 9123456, "name": "SAMPLE BULK", "destination": "SINGAPORE", "ship_type": 70},
        ],
        now=now,
    )
    conn.close()


# registration ---------------------------------------------------------------------------


def test_vsl_gtai_tpcl_are_registered_in_the_function_registry():
    # Import the modules so the check does not depend on another test having
    # triggered function discovery first.
    import showme.engine.functions.trade.gtai  # noqa: F401
    import showme.engine.functions.trade.tpcl  # noqa: F401

    for code in ("VSL", "GTAI", "TPCL"):
        assert FunctionRegistry.get(code) is not None, code


def test_new_classes_carry_one_line_descriptions():
    from showme.engine.functions.trade.gtai import GTAIFunction
    from showme.engine.functions.trade.tpcl import TPCLFunction

    for cls in (vsl.VSLFunction, GTAIFunction, TPCLFunction):
        assert cls.description and "\n" not in cls.description


# pure model -----------------------------------------------------------------------------


def test_haversine_known_distance_rotterdam_to_london_is_about_160_nm():
    d = mm.haversine_nm(51.95, 4.14, 51.5, -0.12)
    assert 155 < d < 165


def test_route_progress_is_null_without_all_three_points():
    assert mm.route_progress(None, (1, 1), (0, 0)) is None
    assert mm.route_progress((0, 0), None, (0, 0)) is None
    assert mm.route_progress((0, 0), (0, 0), (0, 0)) is None


def test_route_progress_midpoint_is_about_half():
    p = mm.route_progress((0.0, 0.0), (0.0, 10.0), (0.0, 5.0))
    assert p is not None and 0.45 < p < 0.55


def test_bbox_parsing_and_antimeridian_wrap():
    assert mm.parse_bbox("") is None
    assert mm.parse_bbox("50,0,60,10") == (50.0, 0.0, 60.0, 10.0)
    with pytest.raises(ValueError):
        mm.parse_bbox("50,0,60")
    with pytest.raises(ValueError):
        mm.parse_bbox("60,0,50,10")
    assert mm.in_bbox(0.0, 179.0, (-10, 170, 10, -170))
    assert not mm.in_bbox(0.0, 0.0, (-10, 170, 10, -170))
    assert mm.in_bbox(None, None, None)
    assert not mm.in_bbox(None, None, (0, 0, 1, 1))


def test_imo_and_mmsi_lists_reject_malformed_tokens_and_dedupe():
    valid, bad = mm.parse_id_list("9321483, 9321483 abc 12", kind="imo")
    assert valid == ["9321483"]
    assert bad == ["abc", "12"]
    valid, bad = mm.parse_id_list("211000001", kind="mmsi")
    assert valid == ["211000001"] and bad == []


def test_speed_band_and_moving_treat_missing_speed_as_unknown_not_zero():
    assert mm.speed_band(None) == "unknown"
    assert mm.is_moving(None) is None
    assert mm.speed_band(0.1) == "anchored"
    assert mm.is_moving(0.0) is False
    assert mm.is_moving(9.0) is True
    assert mm.average([]) is None
    assert mm.average([None, 4.0, 6.0]) == 5.0


def test_parse_ais_time_normalises_the_upstream_string():
    assert mm.parse_ais_time("2026-11-29 12:00:01.123456789 +0000 UTC") == "2026-11-29T12:00:01Z"
    assert mm.parse_ais_time("nonsense") is None
    assert mm.parse_ais_time(None) is None


# AIS parsing ----------------------------------------------------------------------------


def test_parse_position_report_and_drops_not_available_coordinates():
    raw = {
        "MessageType": "PositionReport",
        "MetaData": {"MMSI": 211000001, "ShipName": " EXAMPLE ", "time_utc": "2026-11-29 12:00:01 +0000 UTC"},
        "Message": {"PositionReport": {"Latitude": 51.9, "Longitude": 4.1, "Sog": 12.4, "Cog": 90.0, "TrueHeading": 511}},
    }
    kind, row = aisstream.parse_message(raw)
    assert kind == "position"
    assert row["name"] == "EXAMPLE" and row["sog"] == 12.4
    assert row["heading"] is None  # 511 is "not available"
    raw["Message"]["PositionReport"]["Latitude"] = 91.0
    assert aisstream.parse_message(raw) is None


def test_course_360_is_not_available_and_speed_102_3_is_null():
    raw = {
        "MessageType": "PositionReport",
        "MetaData": {"MMSI": 211000002, "time_utc": "2026-11-29 12:00:01 +0000 UTC"},
        "Message": {"PositionReport": {"Latitude": 51.9, "Longitude": 4.1, "Sog": 102.3, "Cog": 360.0, "TrueHeading": 359}},
    }
    kind, row = aisstream.parse_message(raw)
    assert kind == "position"
    assert row["cog"] is None  # AIS 360 means "not available", never a bearing of north
    assert row["sog"] is None  # AIS 102.3 means "not available"
    assert row["heading"] == 359.0


def test_parse_static_data_keeps_imo_and_destination():
    raw = {
        "MessageType": "ShipStaticData",
        "MetaData": {"MMSI": 538000002},
        "Message": {"ShipStaticData": {"ImoNumber": 9123456, "Name": "SAMPLE BULK ", "Destination": " singapore "}},
    }
    kind, row = aisstream.parse_message(raw)
    assert kind == "static"
    assert row["imo"] == 9123456 and row["destination"] == "SINGAPORE" and row["name"] == "SAMPLE BULK"


def test_key_status_without_key_names_the_env_var(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv(aisstream.KEY_ENV, raising=False)
    status = aisstream.key_status()
    assert status["status"] == "key_missing" and aisstream.KEY_ENV in status["reason"]
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")
    assert aisstream.key_status()["status"] == "configured"


class _FakeWS:
    def __init__(self, frames: list, *, hang: bool = False) -> None:
        self.frames = list(frames)
        self.hang = hang
        self.sent: list[str] = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def send(self, text: str) -> None:
        self.sent.append(text)

    async def recv(self) -> str:
        if self.frames:
            return self.frames.pop(0)
        if self.hang:
            await asyncio.sleep(3600)
        raise RuntimeError("stream closed")


def test_read_snapshot_sends_subscription_and_parses_frames():
    frames = [
        json.dumps({"MessageType": "PositionReport", "MetaData": {"MMSI": 211000001, "time_utc": "2026-11-29 12:00:01 +0000 UTC"},
                    "Message": {"PositionReport": {"Latitude": 51.9, "Longitude": 4.1, "Sog": 1.0}}}),
        json.dumps({"MessageType": "Other"}),
    ]
    fake = _FakeWS(frames)
    result = _run(aisstream.read_snapshot("k", (50, 0, 60, 10), seconds=5, connect=lambda url: fake))
    sub = json.loads(fake.sent[0])
    assert sub["APIKey"] == "k" and sub["BoundingBoxes"] == [[[50, 0], [60, 10]]]
    assert "PositionReport" in sub["FilterMessageTypes"]
    assert result.messages == 2 and len(result.positions) == 1
    assert result.error == "RuntimeError: stream closed"  # the failure is named, never hidden


def test_read_snapshot_stops_at_the_time_limit_without_error():
    fake = _FakeWS([], hang=True)
    result = _run(aisstream.read_snapshot("k", None, seconds=1, connect=lambda url: fake))
    assert result.error is None and result.messages == 0


def test_read_snapshot_names_a_server_error_frame():
    fake = _FakeWS([json.dumps({"error": "Invalid API key"})])
    result = _run(aisstream.read_snapshot("bad", None, seconds=5, connect=lambda url: fake))
    assert result.error == "Invalid API key"


# store ----------------------------------------------------------------------------------


def test_store_keeps_latest_position_per_vessel_and_joins_static(tmp_path: Path):
    db = tmp_path / "s.sqlite3"
    _seed_store(db)
    conn = store.connect(db)
    rows = {r["mmsi"]: r for r in store.latest_positions(conn, now=NOW)}
    assert rows[211000001]["lat"] == 51.95  # newer fix wins
    assert rows[211000001]["name"] == "EXAMPLE TANKER"
    assert rows[372000003]["name"] is None  # no static message: stays unknown
    conn.close()


def test_store_static_update_keeps_fields_a_later_message_does_not_carry(tmp_path: Path):
    db = tmp_path / "s.sqlite3"
    conn = store.connect(db)
    store.write_snapshot(conn, [], [{"mmsi": 1, "imo": 9000001, "name": "A", "destination": "X", "ship_type": 70}], now=NOW)
    store.write_snapshot(conn, [], [{"mmsi": 1, "imo": None, "name": None, "destination": "Y", "ship_type": None}], now=NOW)
    row = store.find_vessels(conn, imos=[], mmsis=["1"])[0]
    assert row["imo"] == 9000001 and row["name"] == "A" and row["destination"] == "Y"
    conn.close()


def test_store_prunes_positions_older_than_retention(tmp_path: Path):
    db = tmp_path / "s.sqlite3"
    conn = store.connect(db)
    old = (NOW - timedelta(days=store.RETENTION_DAYS + 2)).strftime("%Y-%m-%dT%H:%M:%SZ")
    store.write_snapshot(conn, [_pos(5, old, 1.0, 1.0)], [], now=NOW)
    assert store.track(conn, 5) == []
    conn.close()


# handler --------------------------------------------------------------------------------


def test_fleet_without_key_is_key_missing_and_draws_no_vessel(monkeypatch: pytest.MonkeyPatch, _isolate):
    called = []

    async def boom(*a, **k):
        called.append(1)
        raise AssertionError("no connection may be made without a key")

    monkeypatch.setattr(aisstream, "read_snapshot", boom)
    res = _run(vsl.VSLFunction().execute(view="fleet"))
    assert res.data["status"] == "key_missing"
    assert res.data["vessels"] == []
    assert called == []


def test_fleet_with_key_writes_snapshot_and_reports_region_and_kpis(monkeypatch: pytest.MonkeyPatch, _isolate):
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    frames = aisstream.SnapshotResult(
        positions=[_pos(211000001, now_iso, 51.9, 4.1, 12.0), _pos(538000002, now_iso, 1.2, 103.8, 0.0)],
        statics=[{"mmsi": 211000001, "imo": 9321483, "name": "EXAMPLE", "destination": "ROTTERDAM", "ship_type": 80}],
        messages=3,
        elapsed_s=2.0,
    )

    async def fake(key, bbox, *, seconds, max_messages=5000, connect=None):
        assert key == "test-key" and seconds == 20
        return frames

    monkeypatch.setattr(aisstream, "read_snapshot", fake)
    res = _run(vsl.VSLFunction().execute(view="fleet", bbox="0,100,10,110"))
    d = res.data
    assert d["status"] == "ok"
    assert d["snapshot"]["status"] == "ok" and d["snapshot"]["positions_written"] == 2
    assert d["kpis"]["loaded"] == 2
    assert d["kpis"]["in_region"] == 1
    assert d["kpis"]["moving"] == 1 and d["kpis"]["moving_known"] == 2
    assert d["kpis"]["avg_speed_kn"] == 6.0
    assert {v["mmsi"] for v in d["vessels"]} == {211000001, 538000002}


def test_fleet_without_bbox_reports_in_region_as_null_not_zero(monkeypatch: pytest.MonkeyPatch, _isolate):
    _seed_store(_isolate)
    res = _run(vsl.VSLFunction().execute(view="fleet"))
    assert res.data["kpis"]["in_region"] is None
    assert res.data["kpis"]["loaded"] == 3


def test_fleet_provider_error_with_no_stored_rows_is_provider_unavailable(monkeypatch: pytest.MonkeyPatch, _isolate):
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")

    async def fail(key, bbox, *, seconds, max_messages=5000, connect=None):
        return aisstream.SnapshotResult(error="ConnectionRefusedError: no route")

    monkeypatch.setattr(aisstream, "read_snapshot", fail)
    res = _run(vsl.VSLFunction().execute(view="fleet"))
    assert res.data["status"] == "provider_unavailable"
    assert "no route" in (res.data["reason"] or "")


def test_snapshot_cache_avoids_a_second_connection_within_the_ttl(monkeypatch: pytest.MonkeyPatch, _isolate):
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")
    calls: list[int] = []

    async def fake(key, bbox, *, seconds, max_messages=5000, connect=None):
        calls.append(1)
        return aisstream.SnapshotResult(messages=0)

    monkeypatch.setattr(aisstream, "read_snapshot", fake)
    _run(vsl.VSLFunction().execute(view="fleet"))
    second = _run(vsl.VSLFunction().execute(view="fleet"))
    assert len(calls) == 1
    assert second.data["snapshot"]["cached"] is True


def test_lookup_by_imo_and_mmsi_reports_not_found_and_rejected(_isolate):
    _seed_store(_isolate)
    res = _run(vsl.VSLFunction().execute(view="lookup", imo="9321483, 9999999 bad", mmsi="538000002"))
    d = res.data
    assert d["status"] == "ok"
    names = {v["name"] for v in d["vessels"]}
    assert names == {"EXAMPLE TANKER", "SAMPLE BULK"}
    assert d["not_found"] == ["9999999"]
    assert d["rejected"] == ["bad"]


def test_lookup_names_imos_beyond_the_batch_limit_instead_of_dropping_them(_isolate):
    _seed_store(_isolate)
    over = [str(9000000 + i) for i in range(mm.MAX_IMO_LOOKUP + 2)]
    d = _run(vsl.VSLFunction().execute(view="lookup", imo=", ".join(over))).data
    assert len(d["not_found"]) == mm.MAX_IMO_LOOKUP
    assert d["not_looked_up"] == over[mm.MAX_IMO_LOOKUP:]
    assert any("not looked up" in note for note in d["notes"])


def test_lookup_within_the_batch_limit_reports_no_overflow(_isolate):
    _seed_store(_isolate)
    d = _run(vsl.VSLFunction().execute(view="lookup", imo="9321483")).data
    assert d["not_looked_up"] == []
    assert not any("not looked up" in note for note in d["notes"])


def test_lookup_needs_input_without_identifiers(_isolate):
    res = _run(vsl.VSLFunction().execute(view="lookup"))
    assert res.data["status"] == "needs_input"


def test_area_search_uses_the_store_and_needs_a_box(_isolate):
    _seed_store(_isolate)
    res = _run(vsl.VSLFunction().execute(view="area", bbox="50,0,60,10"))
    assert res.data["status"] == "ok" and res.data["total"] == 1
    assert res.data["vessels"][0]["mmsi"] == 211000001
    assert _run(vsl.VSLFunction().execute(view="area")).data["status"] == "needs_input"


def test_track_returns_ascending_points_and_states_history_start(_isolate):
    _seed_store(_isolate)
    res = _run(vsl.VSLFunction().execute(view="track", mmsi="211000001"))
    d = res.data
    assert d["status"] == "ok" and len(d["points"]) == 2
    assert d["points"][0]["ts"] < d["points"][1]["ts"]
    assert d["history_starts"] == d["points"][0]["ts"]
    assert _run(vsl.VSLFunction().execute(view="track", mmsi="123456789")).data["status"] == "empty"


def test_ports_geocodes_and_names_the_non_unlocode_catalogue(monkeypatch: pytest.MonkeyPatch):
    async def fake(query, *, limit=10, client=None):
        assert query == "Rotterdam port"
        return [{"name": "Rotterdam", "lat": 51.9, "lon": 4.5, "class": "waterway", "type": "river"}]

    monkeypatch.setattr(geocode, "search_places", fake)
    res = _run(vsl.VSLFunction().execute(view="ports", query="Rotterdam"))
    assert res.data["status"] == "ok" and res.data["ports"][0]["name"] == "Rotterdam"
    assert any("not a UN/LOCODE" in n for n in res.data["notes"])


def test_ports_provider_failure_is_named(monkeypatch: pytest.MonkeyPatch):
    async def fail(query, *, limit=10, client=None):
        raise geocode.GeocodeError("Nominatim answered HTTP 503")

    monkeypatch.setattr(geocode, "search_places", fail)
    res = _run(vsl.VSLFunction().execute(view="ports", query="Rotterdam"))
    assert res.data["status"] == "provider_unavailable" and "503" in res.data["reason"]


def test_routes_group_by_self_reported_destination_with_null_progress(_isolate):
    _seed_store(_isolate)
    res = _run(vsl.VSLFunction().execute(view="routes"))
    routes = {r["destination"]: r for r in res.data["routes"]}
    assert routes["ROTTERDAM"]["vessels"] == 1
    assert routes["ROTTERDAM"]["progress"] is None


def test_parse_circle_accepts_three_numbers_and_rejects_bad_input():
    assert mm.parse_circle(None) is None
    assert mm.parse_circle("51.9, 4.1, 8.5") == (51.9, 4.1, 8.5)
    for bad in ("51.9,4.1", "91,0,5", "0,181,5", "0,0,0", "0,0,1001", "a,b,c"):
        with pytest.raises(ValueError):
            mm.parse_circle(bad)


def test_circle_bbox_contains_the_circle_and_wraps_at_the_antimeridian():
    lat_min, lon_min, lat_max, lon_max = mm.circle_bbox(51.9, 4.1, 8.5)
    assert lat_min < 51.9 < lat_max and lon_min < 4.1 < lon_max
    # A circle over the Pacific date line wraps: the box is written with lon_min > lon_max.
    wrap = mm.circle_bbox(0.0, 179.9, 50.0)
    assert wrap[1] > wrap[3]


def _circle_boundary(lat: float, lon: float, radius_km: float, n: int = 720) -> list[tuple[float, float]]:
    """Points on the circle by the spherical destination formula (written here, not taken from the module)."""
    d = radius_km / mm.EARTH_RADIUS_KM
    p1, l1 = math.radians(lat), math.radians(lon)
    pts = []
    for i in range(n):
        b = 2 * math.pi * i / n
        p2 = math.asin(math.sin(p1) * math.cos(d) + math.cos(p1) * math.sin(d) * math.cos(b))
        l2 = l1 + math.atan2(math.sin(b) * math.sin(d) * math.cos(p1), math.cos(d) - math.sin(p1) * math.sin(p2))
        pts.append((math.degrees(p2), (math.degrees(l2) + 540) % 360 - 180))
    return pts


@pytest.mark.parametrize(
    "lat,lon,radius",
    [
        (0.0, 0.0, 1000.0),
        (60.0, 10.0, 1000.0),
        (70.0, 30.0, 1000.0),
        (35.0, -120.0, 500.0),
        (51.9, 4.1, 8.5),
        (0.0, 179.9, 50.0),
        (-45.0, -179.5, 300.0),
        (-85.0, 0.0, 300.0),
    ],
)
def test_circle_bbox_contains_every_point_of_the_circle(lat, lon, radius):
    # The box is only a pre-filter: a vessel on the circle's edge must never be dropped by it.
    box = mm.circle_bbox(lat, lon, radius)
    for plat, plon in _circle_boundary(lat, lon, radius):
        assert mm.in_bbox(plat, plon, box), (plat, plon, box)


def test_circle_reaching_a_pole_spans_all_longitudes():
    lat_min, lon_min, lat_max, lon_max = mm.circle_bbox(89.0, 0.0, 300.0)
    assert (lon_min, lon_max) == (-180.0, 180.0) and lat_max == 90.0


def test_area_circle_keeps_exact_distance_not_the_containing_box(_isolate):
    _seed_store(_isolate)
    # The box around this circle contains the Rotterdam fix (51.95, 4.2), but the fix is
    # about 8.8 km from the centre, outside an 8.5 km circle. Only the exact rule excludes it.
    assert mm.haversine_nm(51.9, 4.1, 51.95, 4.2) * mm.KM_PER_NM > 8.5
    box = _run(vsl.VSLFunction().execute(view="area", bbox=",".join(str(x) for x in mm.circle_bbox(51.9, 4.1, 8.5))))
    assert box.data["total"] == 1
    circ = _run(vsl.VSLFunction().execute(view="area", circle="51.9,4.1,8.5"))
    assert circ.data["total"] == 0
    assert circ.data["shape"] == "circle" and circ.data["containment"] == "exact_distance"
    assert circ.data["circle"] == {"lat": 51.9, "lon": 4.1, "radius_km": 8.5}
    assert any("great-circle" in note for note in circ.data["notes"])
    wide = _run(vsl.VSLFunction().execute(view="area", circle="51.9,4.1,20"))
    assert [v["mmsi"] for v in wide.data["vessels"]] == [211000001]


def _write_two_fixes(db: Path, rows: list[tuple[int, str, float, float]]) -> None:
    conn = store.connect(db)
    store.write_snapshot(conn, [_pos(m, ts, lat, lon, 0.0) for m, ts, lat, lon in rows], [], now=NOW)
    conn.close()


def test_area_box_is_applied_before_the_cap(_isolate, monkeypatch):
    # A newer vessel outside the box must not use up the cap: the box runs in SQL first.
    recent = (NOW - timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
    older = (NOW - timedelta(minutes=20)).strftime("%Y-%m-%dT%H:%M:%SZ")
    _write_two_fixes(_isolate, [(538000002, recent, 1.2, 103.8), (211000001, older, 51.9, 4.1)])
    monkeypatch.setattr(vsl, "FLEET_LIMIT", 1)
    res = _run(vsl.VSLFunction().execute(view="area", bbox="50,0,60,10"))
    assert [v["mmsi"] for v in res.data["vessels"]] == [211000001]
    assert res.data["truncated"] is False


def test_area_states_when_the_cap_hides_vessels_inside_the_area(_isolate, monkeypatch):
    ts = (NOW - timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
    _write_two_fixes(_isolate, [(211000001, ts, 51.9, 4.1), (211000002, ts, 51.8, 4.0)])
    monkeypatch.setattr(vsl, "FLEET_LIMIT", 1)
    res = _run(vsl.VSLFunction().execute(view="area", bbox="50,0,60,10"))
    assert res.data["truncated"] is True and res.data["total"] == 1
    assert any("more than 1 stored vessels" in note for note in res.data["notes"])


def test_store_box_wraps_the_antimeridian_in_sql(_isolate):
    ts = (NOW - timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
    _write_two_fixes(_isolate, [
        (211000001, ts, 1.0, 179.5),
        (211000002, ts, 1.0, -179.5),
        (211000003, ts, 1.0, 0.0),
    ])
    conn = store.connect(_isolate)
    try:
        rows = store.latest_positions(conn, now=NOW, box=(-10.0, 170.0, 10.0, -170.0))
    finally:
        conn.close()
    assert sorted(r["mmsi"] for r in rows) == [211000001, 211000002]


def test_area_box_reports_box_containment(_isolate):
    _seed_store(_isolate)
    res = _run(vsl.VSLFunction().execute(view="area", bbox="50,0,60,10"))
    assert res.data["shape"] == "box" and res.data["containment"] == "box" and res.data["circle"] is None


def test_area_invalid_circle_is_an_input_error(_isolate):
    res = _run(vsl.VSLFunction().execute(view="area", circle="51.9,4.1,5000"))
    assert res.data["status"] == "input_error"


def test_invalid_view_and_bbox_are_input_errors(_isolate):
    assert _run(vsl.VSLFunction().execute(view="radar")).data["status"] == "input_error"
    assert _run(vsl.VSLFunction().execute(view="area", bbox="1,2,3")).data["status"] == "input_error"


def test_every_vsl_seed_input_is_read_by_the_handler():
    from pathlib import Path as P

    from showme.manifest.seeds import vsl_seed

    src = P(vsl.__file__).read_text(encoding="utf-8")
    unread = [spec.name for spec in vsl_seed.vsl.inputs if f'"{spec.name}"' not in src]
    assert unread == []


def test_lookup_reports_when_the_static_data_was_stored(_isolate):
    _seed_store(_isolate)
    d = _run(vsl.VSLFunction().execute(view="lookup", imo="9321483")).data
    vessel = next(v for v in d["vessels"] if v["imo"] == 9321483)
    assert vessel["static_updated"] == store.utc_iso(NOW)
    assert vessel["static_age_min"] is not None and 0 <= vessel["static_age_min"] < 60


def test_lookup_static_age_grows_for_an_older_static_message(_isolate):
    conn = store.connect(_isolate)
    # Relative to the clock at run time: the module-level NOW can be minutes old in a long suite.
    old = datetime.now(timezone.utc) - timedelta(minutes=30)
    store.write_snapshot(
        conn, [],
        [{"mmsi": 477000009, "imo": 9555555, "name": "OLD STATIC", "destination": None, "ship_type": 70}],
        now=old,
    )
    conn.close()
    d = _run(vsl.VSLFunction().execute(view="lookup", imo="9555555")).data
    vessel = d["vessels"][0]
    assert vessel["static_updated"] == store.utc_iso(old)
    assert 29 <= vessel["static_age_min"] <= 31
    assert d["not_found"] == []


def test_static_age_is_null_when_the_row_carries_no_stored_time():
    now = datetime.now(timezone.utc)
    public = vsl._vessel_public({"mmsi": 1, "imo": None, "name": None, "ts": None}, now)
    assert public["static_updated"] is None
    assert public["static_age_min"] is None
