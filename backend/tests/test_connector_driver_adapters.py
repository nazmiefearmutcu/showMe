"""Driver-backed connector probes. Every driver is replaced by a fake module: no network, no packages."""

from __future__ import annotations

import asyncio
import sys
from unittest.mock import AsyncMock, MagicMock

import pytest

from showme.engine.data_sources import connector_catalog as cc
from showme.engine.data_sources import connector_declared as dc
from showme.engine.data_sources import connector_driver_adapters as drv
from showme.engine.data_sources import connector_state as cs

URL = "postgresql://user:hunter2secret@db.example.test:5432/app"


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    import showme.secret_store as secret_store

    monkeypatch.setattr(secret_store, "_keychain_value", lambda *_a, **_k: None)
    cs.reset()
    yield
    cs.reset()


def _getter(values: dict[str, str]):
    def get(name: str) -> str:
        return values.get(name, URL)

    return get


def _duckdb_file(tmp_path) -> str:
    path = tmp_path / "sample.duckdb"
    path.write_bytes(b"")
    return str(path)


def _fake_module(name: str, overrides: dict | None = None) -> MagicMock:
    module = MagicMock(name=name)
    if name == "paho.mqtt.client":
        mqtt_client = MagicMock(name="mqtt_client")
        # A broker accepts the connection: the CONNACK callback fires with success (reason code 0).
        mqtt_client.connect.side_effect = lambda *_a, **_k: mqtt_client.on_connect(mqtt_client, None, {}, 0, None)
        module.Client.return_value = mqtt_client
    if name == "nats":
        nc = MagicMock()
        nc.is_connected = True
        nc.close = AsyncMock()
        module.connect = AsyncMock(return_value=nc)
    for attr, value in (overrides or {}).items():
        setattr(module, attr, value)
    return module


# Modules a probe imports by name in addition to its driver (see connector_driver_adapters).
EXTRA_MODULES = ("google.oauth2.credentials", "couchbase.options", "smbprotocol.session", "smbprotocol.tree")


def _install_fakes(monkeypatch, names: list[str]) -> None:
    for module_name in names:
        monkeypatch.setitem(sys.modules, module_name, _fake_module(module_name))
    for extra in EXTRA_MODULES:
        monkeypatch.setitem(sys.modules, extra, MagicMock(name=extra))


ALL = sorted(drv.PROBES)


@pytest.mark.parametrize("name", ALL)
def test_every_probe_is_registered_for_a_declared_connector(name):
    spec = dc.spec_for(name)
    assert spec is not None, name
    assert spec["adapter"] is None, f"{name} should use the driver probe, not a built-in one"
    assert drv.has_probe(name)


@pytest.mark.parametrize("name", ALL)
def test_successful_call_reports_ok_through_the_driver(name, monkeypatch, tmp_path):
    module_name = drv.driver_module(name)
    _install_fakes(monkeypatch, [module_name])
    values = {
        "SHOWME_DUCKDB_PATH": _duckdb_file(tmp_path),
        # pyodbc needs an ODBC string; the mssql probe converts an mssql:// URL to one.
        "SHOWME_MSSQL_URL": "mssql://user:hunter2secret@db.example.test:1433/app",
    }
    # Every settings name gets a usable value; the Couchbase/Snowflake/Oracle parsers accept it.
    result = asyncio.run(drv.run(name, _getter(values)))
    assert result is not None
    assert result["status"] == "ok", result
    assert result["source"]
    assert isinstance(result["latency_ms"], int)


@pytest.mark.parametrize("name", ALL)
def test_missing_driver_is_driver_missing_and_names_the_module(name, monkeypatch):
    module_name = drv.driver_module(name)
    monkeypatch.setitem(sys.modules, module_name, None)
    result = asyncio.run(drv.run(name, _getter({})))
    assert result["status"] == "driver_missing"
    assert result["driver"] == module_name
    assert "showMe does not add packages" in result["reason"]


def test_unknown_connector_has_no_driver_probe():
    assert asyncio.run(drv.run("no-such-connector", _getter({}))) is None


def test_missing_setting_is_an_input_error_naming_the_variable(monkeypatch):
    _install_fakes(monkeypatch, ["psycopg"])
    result = asyncio.run(drv.run("postgres", _getter({"SHOWME_POSTGRES_URL": ""})))
    assert result["status"] == "input_error"
    assert "SHOWME_POSTGRES_URL" in result["reason"]


def test_failed_call_is_redacted_and_never_ready(monkeypatch):
    fake = MagicMock()
    fake.connect.side_effect = RuntimeError(f"could not connect to {URL}")
    monkeypatch.setitem(sys.modules, "psycopg", fake)
    result = asyncio.run(drv.run("postgres", _getter({})))
    assert result["status"] == "provider_unavailable"
    assert "hunter2secret" not in result["reason"]


def test_snowflake_needs_user_and_password(monkeypatch):
    _install_fakes(monkeypatch, ["snowflake.connector"])
    result = asyncio.run(drv.run("snowflake", _getter({"SHOWME_SNOWFLAKE_USER": ""})))
    assert result["status"] == "input_error"
    assert "SHOWME_SNOWFLAKE_USER" in result["reason"]


def test_duckdb_missing_file_is_an_input_error(monkeypatch, tmp_path):
    _install_fakes(monkeypatch, ["duckdb"])
    result = asyncio.run(drv.run("duckdb", _getter({"SHOWME_DUCKDB_PATH": str(tmp_path / "absent.duckdb")})))
    assert result["status"] == "input_error"


def test_nats_uses_the_async_client(monkeypatch):
    fake = _fake_module("nats")
    monkeypatch.setitem(sys.modules, "nats", fake)
    result = asyncio.run(drv.run("nats", _getter({"SHOWME_NATS_URL": "nats://example.test:4222"})))
    assert result["status"] == "ok"
    assert result["detail"]["connected"] is True


def test_sftp_refuses_unknown_host_keys(monkeypatch):
    fake = MagicMock(name="paramiko")
    monkeypatch.setitem(sys.modules, "paramiko", fake)
    asyncio.run(drv.run("sftp", _getter({"SHOWME_SFTP_HOST": "sftp.example.test:22"})))
    fake.SSHClient.return_value.set_missing_host_key_policy.assert_called_once_with(fake.RejectPolicy.return_value)
    fake.AutoAddPolicy.assert_not_called()


def test_catalogue_status_reaches_ready_only_after_a_successful_probe(monkeypatch):
    monkeypatch.setenv("SHOWME_MONGODB_URL", URL)
    monkeypatch.setitem(sys.modules, "pymongo", MagicMock())
    monkeypatch.setattr(cc, "_driver_installed", lambda module: True)
    out = asyncio.run(cc.test_connector("nosql/mongodb"))
    assert out["status"] == "ok"
    assert cc.connector_by_id("nosql/mongodb")["status"] == "ready"


def test_catalogue_failed_probe_is_not_ready(monkeypatch):
    monkeypatch.setenv("SHOWME_MONGODB_URL", URL)
    fake = MagicMock()
    fake.MongoClient.side_effect = ConnectionError("refused")
    monkeypatch.setitem(sys.modules, "pymongo", fake)
    monkeypatch.setattr(cc, "_driver_installed", lambda module: True)
    out = asyncio.run(cc.test_connector("nosql/mongodb"))
    assert out["status"] == "provider_unavailable"
    assert cc.connector_by_id("nosql/mongodb")["status"] != "ready"


def test_probe_names_cover_every_streaming_and_database_gap_from_the_audit():
    expected = {
        "postgres", "mysql", "mariadb", "mssql", "oracle", "snowflake", "bigquery", "duckdb", "redshift",
        "gcs", "azure_blob", "google_drive", "backblaze_b2", "mongodb", "cassandra", "firestore", "kafka",
        "kinesis", "rabbitmq", "mqtt", "pubsub", "cockroachdb", "tidb", "timescaledb", "supabase", "questdb",
        "db2", "sftp", "smb", "alibaba_oss", "couchbase", "nats", "sqs", "azure_eventhubs",
    }
    assert expected <= set(drv.PROBES)


def test_real_duckdb_file_reaches_ready_without_any_fake(monkeypatch, tmp_path):
    """The only driver in the dev venv is duckdb: this one call uses the real module, no fake."""
    duckdb = pytest.importorskip("duckdb")
    path = tmp_path / "real.duckdb"
    con = duckdb.connect(str(path))
    con.execute("CREATE TABLE t AS SELECT 1 AS x")
    con.close()
    monkeypatch.setenv("SHOWME_DUCKDB_PATH", str(path))
    out = asyncio.run(cc.test_connector("database/duckdb"))
    assert out["status"] == "ok", out
    assert cc.connector_by_id("database/duckdb")["status"] == "ready"


def _mqtt_module(reason_code, *, connack: bool = True) -> MagicMock:
    fake = MagicMock(name="paho.mqtt.client")
    client = MagicMock(name="mqtt_client")
    fake.Client.return_value = client
    fake.CallbackAPIVersion.VERSION2 = "v2"

    def connect(*_a, **_k):
        if connack:
            client.on_connect(client, None, {}, reason_code, None)

    client.connect.side_effect = connect
    return fake


def test_mqtt_tcp_connect_without_connack_is_not_ready(monkeypatch):
    monkeypatch.setattr(drv, "_MQTT_CONNACK_TIMEOUT", 0.05)
    monkeypatch.setitem(sys.modules, "paho.mqtt.client", _mqtt_module(0, connack=False))
    result = asyncio.run(drv.run("mqtt", _getter({"SHOWME_MQTT_BROKER": "mqtt.example.test:1883"})))
    assert result["status"] == "provider_unavailable"
    assert "did not acknowledge" in result["reason"]


def test_mqtt_refused_connack_is_not_ready(monkeypatch):
    monkeypatch.setitem(sys.modules, "paho.mqtt.client", _mqtt_module(5))
    result = asyncio.run(drv.run("mqtt", _getter({"SHOWME_MQTT_BROKER": "mqtt.example.test:1883"})))
    assert result["status"] == "provider_unavailable"
    assert "refused" in result["reason"]


def test_mqtt_accepted_connack_is_ready(monkeypatch):
    monkeypatch.setitem(sys.modules, "paho.mqtt.client", _mqtt_module(0))
    result = asyncio.run(drv.run("mqtt", _getter({"SHOWME_MQTT_BROKER": "mqtt.example.test:1883"})))
    assert result["status"] == "ok", result


def test_driver_that_fails_to_load_is_a_status_not_a_crash(monkeypatch):
    """A native driver that raises OSError on import must not escape the catalogue or count as ready."""
    real_import = drv.importlib.import_module

    def broken(module_name, *args, **kwargs):
        if module_name == "duckdb":
            raise OSError("native library missing")
        return real_import(module_name, *args, **kwargs)

    monkeypatch.setattr(drv.importlib, "import_module", broken)
    result = asyncio.run(drv.run("duckdb", _getter({})))
    assert result is not None
    assert result["status"] == "provider_unavailable"
    assert "failed to load (OSError)" in result["reason"]
    assert result["status"] != "ok"
