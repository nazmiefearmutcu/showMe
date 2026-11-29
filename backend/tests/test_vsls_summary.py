"""VSLS vessel summary: registration, the key gate, counts from the local store and null-not-zero.

The store lives in a temporary database and no AISStream connection is ever made: the summary
only reads the local store, and only when AISSTREAM_API_KEY is configured.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.maritime import aisstream
from showme.engine.functions.geo import vsl_summary
from showme.engine.services import maritime_store as store

NOW = datetime.now(timezone.utc)


@pytest.fixture(autouse=True)
def _isolate(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db = tmp_path / "maritime.sqlite3"
    monkeypatch.setattr(store, "default_path", lambda: db)
    monkeypatch.delenv(aisstream.KEY_ENV, raising=False)
    yield db


def _run(coro):
    return asyncio.run(coro)


def _pos(mmsi: int, ts: str, sog: float | None) -> dict:
    return {"mmsi": mmsi, "ts": ts, "lat": 51.9, "lon": 4.2, "sog": sog, "cog": 90.0, "heading": None}


def _seed(db: Path) -> str:
    conn = store.connect(db)
    recent = (NOW - timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
    older = (NOW - timedelta(minutes=20)).strftime("%Y-%m-%dT%H:%M:%SZ")
    store.write_snapshot(
        conn,
        [
            _pos(211000001, older, 0.0),
            _pos(211000001, recent, 12.4),  # latest fix for this vessel wins
            _pos(538000002, recent, 0.2),  # anchored
            _pos(372000003, recent, None),  # speed not transmitted
        ],
        [],
        now=NOW,
    )
    conn.close()
    return recent


def _execute():
    return _run(vsl_summary.VSLSFunction().execute())


def test_registered_under_its_code():
    assert FunctionRegistry.get("VSLS") is vsl_summary.VSLSFunction


def test_without_key_names_the_env_var_and_reads_no_store(monkeypatch: pytest.MonkeyPatch):
    def _no_store(*_a, **_k):
        raise AssertionError("the store must not be read without a key")

    monkeypatch.setattr(store, "connect", _no_store)
    result = _execute()
    assert result.data["status"] == "key_missing"
    assert aisstream.KEY_ENV in result.data["reason"]
    for key in ("vessels_loaded", "moving", "anchored", "avg_speed_kn", "max_speed_kn", "as_of"):
        assert result.data[key] is None
    assert result.metadata["data_mode"] == "not_configured"
    assert result.metadata["live"] is False


def test_with_key_counts_the_latest_fix_per_vessel(monkeypatch: pytest.MonkeyPatch, _isolate: Path):
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")
    recent = _seed(_isolate)
    result = _execute()
    data = result.data
    assert data["status"] == "ok"
    assert data["vessels_loaded"] == 3
    assert data["moving"] == 1
    assert data["anchored"] == 1
    assert data["speed_unknown"] == 1
    assert data["avg_speed_kn"] == 6.3
    assert data["max_speed_kn"] == 12.4
    assert data["as_of"] == recent
    assert data["sources"][0]["id"] == "local_store"
    assert result.metadata["data_mode"] == "cached_snapshot"


def test_with_key_and_empty_store_reports_zero_vessels_and_null_speed(
    monkeypatch: pytest.MonkeyPatch,
):
    monkeypatch.setenv(aisstream.KEY_ENV, "test-key")
    result = _execute()
    assert result.data["status"] == "empty"
    assert result.data["vessels_loaded"] == 0
    assert result.data["moving"] is None
    assert result.data["avg_speed_kn"] is None
    assert result.data["as_of"] is None


def test_summary_keeps_unknown_speed_out_of_the_averages():
    rows = [
        {"sog": None, "ts": "2026-11-29T10:00:00Z"},
        {"sog": None, "ts": "2026-11-29T10:01:00Z"},
    ]
    summary = vsl_summary.summarize(rows)
    assert summary["vessels_loaded"] == 2
    assert summary["moving"] is None
    assert summary["avg_speed_kn"] is None
    assert summary["max_speed_kn"] is None
    assert summary["speed_unknown"] == 2
    assert summary["as_of"] == "2026-11-29T10:01:00Z"
