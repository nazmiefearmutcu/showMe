"""VSL source health: per-source freshness (position and static stamps), record counts and credits.

The AIS session is replaced by a fake, so the network is never touched. Each test uses a temporary
store so nothing reads or writes the real state directory.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.maritime import aisstream
from showme.engine.functions.geo import vsl
from showme.engine.services import maritime_store as store


@pytest.fixture(autouse=True)
def _isolate(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db = tmp_path / "maritime.sqlite3"
    monkeypatch.setattr(vsl, "_db_path", lambda: db)
    monkeypatch.setattr(vsl, "_snapshot_cache", {"at": 0.0, "key": None, "meta": None})
    monkeypatch.delenv(aisstream.KEY_ENV, raising=False)
    yield db


def _run(coro):
    return asyncio.run(coro)


def _iso(minutes_ago: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")


def _pos(mmsi: int, ts: str, lat: float, lon: float, sog: float | None = 3.0) -> dict:
    return {"mmsi": mmsi, "ts": ts, "lat": lat, "lon": lon, "sog": sog, "cog": 90.0, "heading": None}


def _source(data: dict, sid: str = "aisstream") -> dict:
    return next(s for s in data["sources"] if s["id"] == sid)


def test_vsl_is_registered_so_the_app_can_answer_it():
    assert FunctionRegistry.get("VSL") is not None


def test_store_stats_counts_are_exact_and_null_stamps_when_empty(tmp_path: Path):
    conn = store.connect(tmp_path / "empty.sqlite3")
    try:
        assert store.stats(conn) == {
            "positions_stored": 0,
            "vessels_stored": 0,
            "newest_position_utc": None,
            "newest_static_utc": None,
        }
        store.write_snapshot(
            conn,
            [_pos(211000001, _iso(5), 51.9, 4.1), _pos(211000001, _iso(4), 51.91, 4.1), _pos(538000002, _iso(3), 1.2, 103.8)],
            [{"mmsi": 211000001, "imo": 9321483, "name": "EXAMPLE", "destination": "ROTTERDAM", "ship_type": 80}],
        )
        counts = store.stats(conn)
        assert counts["positions_stored"] == 3
        assert counts["vessels_stored"] == 1
        assert counts["newest_position_utc"] == _iso(3)
        assert counts["newest_static_utc"] is not None
    finally:
        conn.close()


def test_fleet_source_reports_position_and_static_stamps_separately(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")
    last = _iso(2)

    async def fake(key, bbox, *, seconds, max_messages=5000, connect=None):
        return aisstream.SnapshotResult(
            positions=[_pos(211000001, _iso(9), 51.9, 4.1), _pos(538000002, last, 1.2, 103.8)],
            statics=[{"mmsi": 211000001, "imo": 9321483, "name": "EXAMPLE", "destination": "ROTTERDAM", "ship_type": 80}],
            messages=3,
        )

    monkeypatch.setattr(aisstream, "read_snapshot", fake)
    d = _run(vsl.VSLFunction().execute(view="fleet")).data
    src = _source(d)
    assert src["last_position_utc"] == last
    assert 1.5 <= src["position_age_min"] <= 2.6
    assert src["last_static_utc"] is not None
    assert src["static_age_min"] is not None and src["static_age_min"] < 1.0
    assert src["positions_written"] == 2 and src["statics_written"] == 1
    assert src["messages"] == 3
    assert src["credits"] == "not_metered"
    assert "last_message_utc" not in src


def test_static_only_listen_has_no_position_stamp_and_says_so(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")

    async def fake(key, bbox, *, seconds, max_messages=5000, connect=None):
        return aisstream.SnapshotResult(
            statics=[{"mmsi": 211000001, "imo": 9321483, "name": "EXAMPLE", "destination": None, "ship_type": 80}],
            messages=1,
        )

    monkeypatch.setattr(aisstream, "read_snapshot", fake)
    d = _run(vsl.VSLFunction().execute(view="fleet")).data
    src = _source(d)
    assert src["last_position_utc"] is None
    assert src["position_age_min"] is None
    assert src["last_static_utc"] is not None
    assert src["statics_written"] == 1


def test_no_static_and_no_position_gives_null_stamps_not_zero(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")

    async def fake(key, bbox, *, seconds, max_messages=5000, connect=None):
        return aisstream.SnapshotResult(messages=0)

    monkeypatch.setattr(aisstream, "read_snapshot", fake)
    d = _run(vsl.VSLFunction().execute(view="fleet")).data
    src = _source(d)
    assert src["last_position_utc"] is None and src["position_age_min"] is None
    assert src["last_static_utc"] is None and src["static_age_min"] is None


def test_records_block_counts_the_local_store_and_the_vessels_shown(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")
    stamp = _iso(1)

    async def fake(key, bbox, *, seconds, max_messages=5000, connect=None):
        return aisstream.SnapshotResult(
            positions=[_pos(211000001, stamp, 51.9, 4.1), _pos(538000002, stamp, 1.2, 103.8)],
            statics=[{"mmsi": 211000001, "imo": 9321483, "name": "EXAMPLE", "destination": None, "ship_type": 80}],
            messages=3,
        )

    monkeypatch.setattr(aisstream, "read_snapshot", fake)
    d = _run(vsl.VSLFunction().execute(view="fleet")).data
    assert d["records"]["positions_stored"] == 2
    assert d["records"]["vessels_stored"] == 1
    assert d["records"]["shown"] == 2
    assert d["records"]["window_hours"] == store.RECENT_HOURS
    assert d["records"]["newest_position_utc"] == stamp


def test_records_without_a_key_still_count_what_the_store_holds(_isolate):
    conn = store.connect(_isolate)
    store.write_snapshot(conn, [_pos(211000001, _iso(4), 51.9, 4.1)], [])
    conn.close()
    d = _run(vsl.VSLFunction().execute(view="fleet")).data
    assert d["status"] in ("key_missing", "ok")
    assert _source(d)["status"] == "key_missing"
    assert _source(d)["last_position_utc"] is None
    assert d["records"]["positions_stored"] == 1
    assert d["records"]["shown"] == len(d["vessels"])


def test_lookup_live_source_uses_the_same_position_and_static_fields(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")

    async def fake(key, bbox, *, seconds, max_messages=5000, connect=None):
        return aisstream.SnapshotResult(positions=[_pos(211000001, _iso(1), 51.9, 4.1)], messages=1)

    monkeypatch.setattr(aisstream, "read_snapshot", fake)
    d = _run(vsl.VSLFunction().execute(view="lookup", imo="9321483")).data
    src = _source(d)
    assert src["last_position_utc"] is not None
    assert src["position_age_min"] is not None
    assert "last_message_utc" not in src


def test_static_stamp_is_the_store_write_time_after_the_listen(monkeypatch: pytest.MonkeyPatch):
    """The static stamp is when rows were written, which is after the listen, not when the request began."""
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")
    request_start = datetime(2026, 11, 29, 10, 0, 0, tzinfo=timezone.utc)
    written_at = request_start + timedelta(minutes=10)
    clock = iter([request_start, written_at])
    monkeypatch.setattr(vsl, "_utc_now", lambda: next(clock, written_at))

    async def fake(key, bbox, *, seconds, max_messages=5000, connect=None):
        return aisstream.SnapshotResult(
            statics=[{"mmsi": 211000001, "imo": 9321483, "name": "EXAMPLE", "destination": None, "ship_type": 80}],
            messages=1,
        )

    monkeypatch.setattr(aisstream, "read_snapshot", fake)
    d = _run(vsl.VSLFunction().execute(view="fleet")).data
    assert _source(d)["last_static_utc"] == "2026-11-29T10:10:00Z"


def test_records_report_the_age_of_the_newest_stored_fix_even_when_this_read_got_none(_isolate):
    conn = store.connect(_isolate)
    store.write_snapshot(conn, [_pos(211000001, _iso(4), 51.9, 4.1)], [])
    conn.close()
    d = _run(vsl.VSLFunction().execute(view="fleet")).data
    assert _source(d)["last_position_utc"] is None
    assert d["records"]["newest_position_utc"] is not None
    assert 3.5 <= d["records"]["newest_position_age_min"] <= 4.6


def test_records_newest_fix_age_is_null_when_the_store_is_empty(_isolate):
    d = _run(vsl.VSLFunction().execute(view="fleet")).data
    assert d["records"]["newest_position_utc"] is None
    assert d["records"]["newest_position_age_min"] is None
