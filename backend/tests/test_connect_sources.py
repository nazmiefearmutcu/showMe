"""Connector wave 7: the provider Sources listing (GET /api/providers and CONX action sources),
the MSSQL URL-to-ODBC conversion, and the keyless catalogue rows. No network is used."""

from __future__ import annotations

import asyncio

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources import connector_catalog as cc
from showme.engine.data_sources import connector_driver_adapters as drv
from showme.engine.data_sources import connector_state as cs
from showme.engine.data_sources import provider_sources as ps
from showme.engine.functions.misc.conx import ACTIONS, CONXFunction
from showme.providers.base import DataMode
from showme.providers.registry import REGISTRY
from showme.server_routes import AppDeps, providers


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    import showme.secret_store as secret_store

    monkeypatch.setattr(secret_store, "_keychain_value", lambda *_a, **_k: None)
    cs.reset()
    yield
    cs.reset()


class _Stub:
    """A provider-shaped object: the listing reads only name, mode(), auth_state() and quota_state()."""

    def __init__(self, name: str, auth: str, mode: DataMode = DataMode.NOT_CONFIGURED) -> None:
        self.name = name
        self._auth = auth
        self._mode = mode

    def mode(self) -> DataMode:
        return self._mode

    def auth_state(self) -> str:
        return self._auth

    def quota_state(self) -> dict:
        return {"rate_limit": "5 req/min"}


def _run(coro):
    return asyncio.run(coro)


# ------------------------------------------------------------------ sources listing


def test_sources_is_a_conx_action_and_is_registered():
    assert FunctionRegistry.get("CONX") is CONXFunction
    assert "sources" in ACTIONS
    out = _run(CONXFunction().execute(action="sources")).data
    assert out["status"] == "ok"
    assert out["source"] == ps.SOURCE_LABEL
    assert out["as_of"]


def test_sources_lists_every_registry_adapter_with_its_own_mode():
    payload = ps.sources_payload()
    names = [s["name"] for s in payload["sources"]]
    assert names == sorted(REGISTRY.names())
    assert payload["counts"]["total"] == len(names) > 0
    valid = {m.value for m in DataMode}
    for row in payload["sources"]:
        assert row["data_mode"] in valid
        assert row["keyed"] is not row["keyless"]
        if row["keyless"]:
            assert row["key_present"] is None


def test_a_source_is_ready_only_after_a_recorded_success():
    before = next(s for s in ps.sources_payload()["sources"] if s["name"] == REGISTRY.names()[0])
    assert before["status"] in ("not_observed", "no_key", "error")
    cs.record_success(before["name"])
    after = next(s for s in ps.sources_payload()["sources"] if s["name"] == before["name"])
    if before["status"] != "no_key":
        assert after["status"] == "ready"
        assert after["last_success_at"]


def test_keyed_source_without_key_is_no_key_and_keyless_has_no_key_state():
    keyed = ps._source_row(_Stub("stub_keyed", "missing_key"), None)
    assert keyed["keyed"] is True and keyed["key_present"] is False and keyed["status"] == "no_key"
    keyless = ps._source_row(_Stub("stub_open", "not_required", DataMode.LIVE_OFFICIAL), None)
    assert keyless["keyless"] is True and keyless["key_present"] is None
    assert keyless["data_mode"] == "live_official"
    assert keyless["rate_limit"] == "5 req/min"
    assert keyless["enabled"] is True and keyless["catalogue_id"] is None


def test_switched_off_catalogue_row_is_reported_as_disabled():
    row = {"id": "providers/stub_open", "enabled": False}
    out = ps._source_row(_Stub("stub_open", "not_required"), row)
    assert out["enabled"] is False and out["catalogue_id"] == "providers/stub_open"


def test_get_api_providers_route_returns_the_listing():
    app = FastAPI()
    providers.register(app, AppDeps())
    response = TestClient(app).get("/api/providers")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert isinstance(body["sources"], list) and body["count"] == len(body["sources"])


# ----------------------------------------------------------- keyless catalogue rows


@pytest.mark.parametrize(
    "connector_id",
    [
        "crypto/coinbase",
        "crypto/kraken",
        "crypto/coingecko",
        "feeds/csv_feed",
    ],
)
def test_keyless_free_connectors_are_catalogue_rows_that_need_no_key(connector_id):
    row = next(
        r for g in cc.catalogue()["groups"] for r in g["connectors"] if r["id"] == connector_id
    )
    assert row["key_required"] is False
    assert row["status"] in ("not_observed", "ready", "error")


# --------------------------------------------------------------------- MSSQL ODBC


def test_mssql_url_is_converted_to_an_odbc_string_with_braced_secrets():
    text = drv._mssql_odbc_string("mssql://svc:p%40ss%7Dw@db.local:1444/sales")
    assert text is not None
    assert "SERVER=db.local,1444;" in text
    assert "DATABASE={sales};" in text
    assert "UID={svc};" in text
    assert "PWD={p@ss}}w};" in text
    assert "DRIVER={ODBC Driver 18 for SQL Server};" in text
    assert not text.startswith("mssql://")


def test_mssql_default_port_and_odbc_passthrough():
    text = drv._mssql_odbc_string("sqlserver://host.example")
    assert text is not None and "SERVER=host.example,1433;" in text
    odbc = "DRIVER={ODBC Driver 18 for SQL Server};SERVER=x;UID=u;PWD=p"
    assert drv._mssql_odbc_string(odbc) == odbc


def test_mssql_unusable_url_is_none():
    assert drv._mssql_odbc_string("postgres://h/db") is None
    assert drv._mssql_odbc_string("mssql:///nohost") is None
    assert drv._mssql_odbc_string("mssql://h:notaport/db") is None


class _FakeCursor:
    def execute(self, _sql: str) -> None:
        return None

    def fetchone(self):
        return ("Microsoft SQL Server 2022",)


class _FakeConn:
    def cursor(self):
        return _FakeCursor()

    def close(self) -> None:
        return None


class _FakePyodbc:
    def __init__(self) -> None:
        self.seen: list[str] = []

    def connect(self, conn_str: str, timeout: int = 0):
        self.seen.append(conn_str)
        return _FakeConn()


def test_mssql_probe_hands_pyodbc_the_odbc_string_not_the_url(monkeypatch):
    env = {"SHOWME_MSSQL_URL": "mssql://sa:secret@db.local/master"}
    mod = _FakePyodbc()
    result = drv._mssql_probe(lambda name: env.get(name, ""), mod)
    assert result["status"] == "ok"
    assert mod.seen and mod.seen[0].startswith("DRIVER=")
    assert "mssql://" not in mod.seen[0]


def test_mssql_probe_bad_url_is_an_input_error_without_connecting():
    env = {"SHOWME_MSSQL_URL": "postgres://nope"}
    mod = _FakePyodbc()
    result = drv._mssql_probe(lambda name: env.get(name, ""), mod)
    assert result["status"] == "input_error"
    assert mod.seen == []
