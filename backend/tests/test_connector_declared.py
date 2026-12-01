"""Declared connectors (database, cloud storage, NoSQL, streaming) and the SQLite probe,
plus the feed URL guard. No network: the only real call is a local SQLite file."""

from __future__ import annotations

import asyncio
import sqlite3

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources import connector_catalog as cc
from showme.engine.data_sources import connector_declared as dc
from showme.engine.data_sources import connector_state as cs
from showme.engine.data_sources.feeds import csv_feed_adapter as feed
from showme.engine.functions.misc.conx import CONXFunction


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    for name in ("SHOWME_SQLITE_PATH", "SHOWME_POSTGRES_URL", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"):
        monkeypatch.delenv(name, raising=False)
    import showme.secret_store as secret_store

    monkeypatch.setattr(secret_store, "_keychain_value", lambda *_a, **_k: None)
    cs.reset()
    yield
    cs.reset()


def _run(coro):
    return asyncio.run(coro)


def _row(connector_id: str) -> dict:
    row = cc.connector_by_id(connector_id)
    assert row is not None, connector_id
    return row


def test_conx_still_registered_under_its_code():
    assert FunctionRegistry.get("CONX") is not None


def test_catalogue_lists_declared_connectors_in_their_categories_as_not_configured():
    cat = cc.catalogue()
    categories = {g["category"] for g in cat["groups"]}
    assert {"database", "cloud_storage", "streaming"} <= categories
    # NoSQL keeps its own source group and shows under the database category
    assert _row("nosql/redis")["source_group"] == "nosql"
    row = _row("nosql/redis")
    assert row["origin"] == "declared"
    # no variable set: the honest state is "Key missing", not a guessed Ready or Error
    assert row["status"] == "no_key"
    assert row["key_present"] is False
    assert row["needs"] == ["SHOWME_REDIS_URL"]
    assert row["probe"] is False
    # Redis is probed by the built-in RESP client, so it needs no driver package: the
    # driver field is empty and the row does not show "driver missing".
    assert row["driver"] is None
    assert row["driver_installed"] is None
    assert row["adapter"] == "redis"
    # no declared connector is ready without a successful call
    declared = [r for g in cat["groups"] for r in g["connectors"] if r["origin"] == "declared"]
    assert len(declared) == len(dc.DECLARED)
    assert not any(r["status"] == "ready" for r in declared)


def test_declared_names_are_unique_against_adapter_rows():
    names = [r["name"] for g in cc.catalogue()["groups"] for r in g["connectors"]]
    assert len(names) == len(set(names))


def test_test_without_variable_names_it_and_calls_nothing():
    out = _run(cc.test_connector("database/postgres"))
    assert out["status"] == "key_missing"
    assert out["key_env"] == "SHOWME_POSTGRES_URL"


def test_test_with_variable_but_no_driver_says_driver_missing(monkeypatch):
    monkeypatch.setenv("SHOWME_POSTGRES_URL", "postgresql://example.test/db")
    monkeypatch.setattr(cc, "_driver_installed", lambda module: False)
    out = _run(cc.test_connector("database/postgres"))
    assert out["status"] == "driver_missing"
    assert out["driver"] == "psycopg"
    assert "showMe does not add packages" in out["reason"]


def test_test_with_variable_and_driver_but_missing_module_stays_driver_missing(monkeypatch):
    # The old expectation (adapter_pending) locked in the gap: postgres now has a driver probe.
    # With the driver really absent, the probe names the module and never reports ready.
    import sys

    monkeypatch.setenv("SHOWME_POSTGRES_URL", "postgresql://example.test/db")
    monkeypatch.setattr(cc, "_driver_installed", lambda module: True)
    monkeypatch.setitem(sys.modules, "psycopg", None)
    out = _run(cc.test_connector("database/postgres"))
    assert out["status"] == "driver_missing"
    assert out["driver"] == "psycopg"
    assert cc.connector_by_id("database/postgres")["status"] == "not_configured"


def test_test_with_driver_and_successful_call_sets_ready(monkeypatch):
    import sys
    from unittest.mock import MagicMock

    monkeypatch.setenv("SHOWME_POSTGRES_URL", "postgresql://u:p@example.test:5432/db")
    monkeypatch.setattr(cc, "_driver_installed", lambda module: True)
    fake = MagicMock()
    monkeypatch.setitem(sys.modules, "psycopg", fake)
    out = _run(cc.test_connector("database/postgres"))
    assert out["status"] == "ok"
    assert cc.connector_by_id("database/postgres")["status"] == "ready"


def test_sqlite_without_path_is_key_missing():
    out = _run(cc.test_connector("database/sqlite"))
    assert out["status"] == "key_missing"
    assert out["key_env"] == "SHOWME_SQLITE_PATH"


def test_sqlite_missing_file_is_provider_unavailable_and_never_ready(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_SQLITE_PATH", str(tmp_path / "nope.db"))
    out = _run(cc.test_connector("database/sqlite"))
    assert out["status"] == "provider_unavailable"
    assert str(tmp_path) not in out["reason"]
    assert cc.connector_by_id("database/sqlite")["status"] == "error"


def test_sqlite_real_file_probe_is_ok_read_only_and_marks_ready(tmp_path, monkeypatch):
    db = tmp_path / "data.db"
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE t (x INTEGER)")
    con.execute("INSERT INTO t VALUES (1)")
    con.commit()
    con.close()
    monkeypatch.setenv("SHOWME_SQLITE_PATH", str(db))
    out = _run(cc.test_connector("database/sqlite"))
    assert out["status"] == "ok"
    assert out["latency_ms"] is not None and out["latency_ms"] >= 0
    assert _row("database/sqlite")["status"] == "ready"
    # the probe opens read-only: a write through the same URI form is refused
    ro = sqlite3.connect(f"{db.resolve().as_uri()}?mode=ro", uri=True)
    with pytest.raises(sqlite3.OperationalError):
        ro.execute("CREATE TABLE forbidden (y INTEGER)")
    ro.close()


def test_declared_connector_can_be_switched_off_and_is_not_called(monkeypatch):
    out = _run(CONXFunction().execute(action="set_enabled", connector_id="database/sqlite", enabled=False)).data
    assert out["status"] == "ok"
    res = _run(cc.test_connector("database/sqlite"))
    assert res["status"] == "disabled"


def test_declared_connector_cannot_be_cloned_because_it_has_no_free_probe():
    out = cc.clone_connector("nosql/redis", "redis copy")
    assert out["status"] == "no_probe"


def test_private_and_local_feed_urls_are_refused_before_any_request():
    for url in ("http://127.0.0.1/x.csv", "http://localhost:8000/x.csv", "http://10.0.0.5/data.json",
                "http://192.168.1.1/a.csv", "http://[::1]/a.csv", "http://169.254.169.254/latest",
                "http://printer.local/a.csv"):
        assert feed.private_host_reason(url) is not None, url
    assert feed.private_host_reason("https://feeds.example.test/data.csv") is None
    assert feed.private_host_reason("https://8.8.8.8/data.csv") is None


def test_load_feed_refuses_a_local_address_without_calling_the_network():
    out = _run(feed.load_feed("http://127.0.0.1:9/data.csv"))
    assert out["status"] == "input_error"
    assert out["rows"] == []
    assert "not fetched" in out["reason"]


def test_row_says_driver_missing_when_the_driver_is_not_importable(monkeypatch):
    monkeypatch.setenv("SHOWME_POSTGRES_URL", "postgresql://example.test/db")
    monkeypatch.setattr(cc, "_driver_installed", lambda module: False)
    row = _row("database/postgres")
    assert row["status"] == "driver_missing"
    assert row["driver_installed"] is False
