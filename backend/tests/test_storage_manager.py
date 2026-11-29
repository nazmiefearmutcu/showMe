"""Storage manager: usage, clearing (cache and rotated logs only), and the
read-only SQL console. Everything runs under a temporary SHOWME_HOME."""

from __future__ import annotations

import sqlite3

import pytest
from fastapi.testclient import TestClient

from showme import storage_manager as sm


@pytest.fixture
def home(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    (tmp_path / "cache").mkdir()
    (tmp_path / "cache" / "bars.json").write_text("x" * 100, encoding="utf-8")
    (tmp_path / "runtime").mkdir()
    (tmp_path / "runtime" / "alerts.json").write_text("[]", encoding="utf-8")
    (tmp_path / "logs").mkdir()
    (tmp_path / "logs" / "sidecar.log").write_text("live", encoding="utf-8")
    (tmp_path / "logs" / "sidecar.log.1").write_text("old", encoding="utf-8")
    (tmp_path / "logs" / "crash").mkdir()
    (tmp_path / "logs" / "crash" / "sidecar-1.log").write_text("boom", encoding="utf-8")
    db = tmp_path / "state" / "watch.db"
    db.parent.mkdir()
    conn = sqlite3.connect(db)
    conn.execute("CREATE TABLE items (id INTEGER, name TEXT)")
    conn.executemany("INSERT INTO items VALUES (?, ?)", [(i, f"n{i}") for i in range(3)])
    conn.commit()
    conn.close()
    secret = tmp_path / "state" / "credentials.db"
    sqlite3.connect(secret).close()
    return tmp_path


def test_usage_reports_folders_and_databases_and_hides_secret_names(home):
    body = sm.usage()
    assert body["folders"]["cache"]["bytes"] == 100
    assert body["folders"]["cache"]["clearable"] is True
    assert body["folders"]["runtime"]["clearable"] is False
    paths = [d["path"] for d in body["databases"]]
    assert "state/watch.db" in paths
    assert not any("credentials" in p for p in paths)


def test_clear_cache_removes_only_cache_files(home):
    result = sm.clear("cache")
    assert result["removed_files"] == 1
    assert result["freed_bytes"] == 100
    assert not (home / "cache" / "bars.json").exists()
    assert (home / "runtime" / "alerts.json").exists()


def test_clear_logs_keeps_the_live_file(home):
    result = sm.clear("logs")
    assert result["removed_files"] == 2  # sidecar.log.1 and the crash report
    assert (home / "logs" / "sidecar.log").exists()
    assert not (home / "logs" / "sidecar.log.1").exists()
    assert not (home / "logs" / "crash" / "sidecar-1.log").exists()


@pytest.mark.parametrize("category", ["runtime", "state", "../runtime", ""])
def test_clear_refuses_anything_but_cache_and_logs(home, category):
    with pytest.raises(sm.StorageError):
        sm.clear(category)
    assert (home / "runtime" / "alerts.json").exists()


def test_select_returns_rows_columns_and_read_only_mode(home):
    out = sm.run_query("state/watch.db", "SELECT id, name FROM items ORDER BY id")
    assert out["columns"] == ["id", "name"]
    assert out["rows"] == [[0, "n0"], [1, "n1"], [2, "n2"]]
    assert out["mode"] == "read-only"
    assert out["truncated"] is False


def test_cte_select_is_allowed(home):
    out = sm.run_query("state/watch.db", "WITH x AS (SELECT 7 AS v) SELECT v FROM x")
    assert out["rows"] == [[7]]


@pytest.mark.parametrize(
    "query",
    [
        "INSERT INTO items VALUES (9, 'x')",
        "DELETE FROM items",
        "DROP TABLE items",
        "SELECT 1; DROP TABLE items",
        "PRAGMA table_info(items)",
        "ATTACH DATABASE 'x.db' AS other",
        "",
    ],
)
def test_non_select_statements_are_refused(home, query):
    with pytest.raises(sm.StorageError):
        sm.run_query("state/watch.db", query)


def test_the_database_stays_unchanged_after_refused_writes(home):
    with pytest.raises(sm.StorageError):
        sm.run_query("state/watch.db", "DELETE FROM items")
    assert sm.run_query("state/watch.db", "SELECT COUNT(*) FROM items")["rows"] == [[3]]


def test_rows_are_capped(home):
    conn = sqlite3.connect(home / "state" / "watch.db")
    conn.executemany("INSERT INTO items VALUES (?, ?)", [(i, "y") for i in range(600)])
    conn.commit()
    conn.close()
    out = sm.run_query("state/watch.db", "SELECT id FROM items")
    assert out["row_count"] == sm.MAX_ROWS
    assert out["truncated"] is True


@pytest.mark.parametrize("database", ["../runtime/alerts.json", "/etc/passwd", "state/missing.db", "", "state\\..\\x.db"])
def test_only_listed_databases_can_be_opened(home, database):
    with pytest.raises(sm.StorageError):
        sm.run_query(database, "SELECT 1")


def test_routes_report_usage_clear_and_query(home, monkeypatch):
    from showme.server import build_app

    client = TestClient(build_app(engine_root=None))
    usage = client.get("/api/storage/usage").json()
    assert usage["folders"]["cache"]["bytes"] == 100

    sql = client.post(
        "/api/storage/sql",
        json={"database": "state/watch.db", "query": "SELECT COUNT(*) AS n FROM items"},
    )
    assert sql.status_code == 200
    assert sql.json()["rows"] == [[3]]

    refused = client.post(
        "/api/storage/sql",
        json={"database": "state/watch.db", "query": "DELETE FROM items"},
    )
    assert refused.status_code == 422

    cleared = client.post("/api/storage/clear", json={"category": "cache"})
    assert cleared.status_code == 200
    assert cleared.json()["removed_files"] == 1
    assert client.post("/api/storage/clear", json={"category": "runtime"}).status_code == 422


def test_sql_console_opens_database_whose_name_has_url_characters(home):
    # '#' and '%' are legal in file names; they must not break the
    # read-only URI the console opens (a raw "file:" path cut at '#').
    db = home / "state" / "a#b%20c.db"
    conn = sqlite3.connect(db)
    conn.execute("CREATE TABLE t (x INTEGER)")
    conn.execute("INSERT INTO t VALUES (7)")
    conn.commit()
    conn.close()
    out = sm.run_query("state/a#b%20c.db", "SELECT x FROM t")
    assert out["rows"] == [[7]]
    assert out["mode"] == "read-only"


def test_sql_console_hides_login_and_session_stores(home):
    # WebAuthn and session stores are sign-in data: never offered to the console.
    for name in ("webauthn.sqlite", "session_store.db", "auth_tokens.sqlite3"):
        sqlite3.connect(home / "runtime" / name).close()
    listed = {d["path"] for d in sm.usage()["databases"]}
    assert not any(n in p for p in listed for n in ("webauthn", "session", "auth"))
    with pytest.raises(sm.StorageError):
        sm.run_query("runtime/webauthn.sqlite", "SELECT 1")
