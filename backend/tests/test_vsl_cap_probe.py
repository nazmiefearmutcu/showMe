"""VSL truncation probe: fleet, routes and the vessel summary flag a busy store instead of undercounting.

Every fixture is a local SQLite store under tmp_path; the AIS network is never opened (no key is set,
or the snapshot read is stubbed). The cap is lowered with monkeypatch so the store can exceed it.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.maritime import aisstream, unlocode
from showme.engine.functions.geo import vsl, vsl_summary
from showme.engine.services import maritime_store as store

NOW = datetime.now(timezone.utc)
RECENT = (NOW - timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")


@pytest.fixture(autouse=True)
def _isolate(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db = tmp_path / "maritime.sqlite3"
    monkeypatch.setattr(vsl, "_db_path", lambda: db)
    monkeypatch.setattr(store, "default_path", lambda: db)
    monkeypatch.setattr(vsl, "_snapshot_cache", {"at": 0.0, "key": None, "meta": None})
    monkeypatch.setattr(unlocode, "catalogue_path", lambda: tmp_path / "absent_unlocode.csv")
    monkeypatch.delenv(aisstream.KEY_ENV, raising=False)
    yield db


def _seed(db: Path, count: int) -> None:
    """``count`` vessels, each with a destination, all inside the recent window."""
    conn = store.connect(db)
    positions = [
        {"mmsi": 200000000 + i, "ts": RECENT, "lat": 50.0 + i * 0.01, "lon": 4.0, "sog": 5.0,
         "cog": 90.0, "heading": None}
        for i in range(count)
    ]
    statics = [
        {"mmsi": 200000000 + i, "imo": None, "name": f"SHIP {i}", "destination": f"PORT{i % 3}", "ship_type": 70}
        for i in range(count)
    ]
    store.write_snapshot(conn, positions, statics, now=NOW)
    conn.close()


def _run(coro):
    return asyncio.run(coro)


def test_routes_over_the_cap_are_flagged_and_counted_from_the_capped_set(monkeypatch: pytest.MonkeyPatch, _isolate):
    _seed(_isolate, 5)
    monkeypatch.setattr(vsl, "FLEET_LIMIT", 3)
    d = _run(vsl.VSLFunction().execute(view="routes")).data
    assert d["truncated"] is True
    assert d["cap"] == 3
    assert len(d["vessels"]) == 3
    assert sum(r["vessels"] for r in d["routes"]) == 3
    assert any("more than 3 stored vessels" in n for n in d["notes"])


def test_routes_at_exactly_the_cap_are_not_flagged(monkeypatch: pytest.MonkeyPatch, _isolate):
    _seed(_isolate, 3)
    monkeypatch.setattr(vsl, "FLEET_LIMIT", 3)
    d = _run(vsl.VSLFunction().execute(view="routes")).data
    assert d["truncated"] is False
    assert len(d["vessels"]) == 3
    assert not any("more than" in n for n in d["notes"])


def test_routes_under_the_cap_report_truncated_false(_isolate):
    _seed(_isolate, 2)
    d = _run(vsl.VSLFunction().execute(view="routes")).data
    assert d["truncated"] is False


def test_fleet_over_the_cap_is_flagged_and_lists_only_the_cap(monkeypatch: pytest.MonkeyPatch, _isolate):
    _seed(_isolate, 5)
    monkeypatch.setattr(vsl, "FLEET_LIMIT", 2)
    d = _run(vsl.VSLFunction().execute(view="fleet")).data
    assert d["truncated"] is True
    assert len(d["vessels"]) == 2
    assert d["kpis"]["loaded"] == 2
    assert d["cap"] == 2
    assert any("more than 2 stored vessels" in n for n in d["notes"])


def test_fleet_within_the_cap_is_not_flagged(_isolate):
    _seed(_isolate, 2)
    d = _run(vsl.VSLFunction().execute(view="fleet")).data
    assert d["truncated"] is False
    assert len(d["vessels"]) == 2


def test_vessel_summary_over_the_cap_counts_only_the_cap_and_says_so(monkeypatch: pytest.MonkeyPatch, _isolate):
    _seed(_isolate, 5)
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")
    monkeypatch.setattr(vsl_summary, "FLEET_LIMIT", 2)
    d = _run(vsl_summary.VSLSFunction().execute()).data
    assert d["truncated"] is True
    assert d["vessels_loaded"] == 2
    assert any("more than 2 vessels" in n for n in d["notes"])


def test_vessel_summary_within_the_cap_is_not_flagged(monkeypatch: pytest.MonkeyPatch, _isolate):
    _seed(_isolate, 2)
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")
    d = _run(vsl_summary.VSLSFunction().execute()).data
    assert d["truncated"] is False
    assert d["vessels_loaded"] == 2


def test_summary_and_fleet_classes_stay_registered():
    assert FunctionRegistry.get("VSL") is not None
    assert FunctionRegistry.get("VSLS") is not None
