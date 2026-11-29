"""QLEX: catalogue and run routes, input validation over HTTP, and the registered function handler. No network."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.derivative.qlex import QLEXFunction
from showme.manifest import REGISTRY, load_seeds
from showme.server import build_app
from showme.engine.services import pricing_explorer as pe


@pytest.fixture
def client(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", "test-token")
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    import showme.bots.lifespan as lifespan

    lifespan._RUNNER = None
    app = build_app(engine_root=None)
    return TestClient(app, headers={"X-ShowMe-Token": "test-token"})


def test_catalogue_route_lists_forty_endpoints_with_schema(client) -> None:
    res = client.get("/api/pricing-explorer/catalogue")
    assert res.status_code == 200
    body = res.json()
    assert body["count"] == 40 == len(body["endpoints"])
    first = body["endpoints"][0]
    assert {"id", "module", "title", "params", "assumptions", "source"} <= set(first)
    assert all(p["name"] for e in body["endpoints"] for p in e["params"])


def test_run_route_returns_ok_with_series(client) -> None:
    res = client.post("/api/pricing-explorer/run", json={
        "endpoint": "bs_price",
        "params": {"spot": 100, "strike": 100, "expiry": 1, "rate": 0.05, "vol": 0.2},
    })
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "ok"
    assert body["outputs"]["price"] == pytest.approx(10.4506, abs=1e-3)
    assert body["assumptions"] and body["source"] and body["as_of"]


def test_run_route_invalid_input_is_422_naming_the_parameter(client) -> None:
    res = client.post("/api/pricing-explorer/run", json={
        "endpoint": "bs_price", "params": {"spot": 100, "strike": 100, "expiry": 1, "vol": -1},
    })
    assert res.status_code == 422
    body = res.json()
    assert body["status"] == "input_error"
    assert body["errors"][0]["param"] == "vol"


def test_run_route_unknown_endpoint_is_404(client) -> None:
    res = client.post("/api/pricing-explorer/run", json={"endpoint": "nope", "params": {}})
    assert res.status_code == 404
    assert res.json()["errors"][0]["param"] == "endpoint"


def test_run_route_rejects_non_object_body(client) -> None:
    res = client.post("/api/pricing-explorer/run", content=b"[1,2]", headers={"Content-Type": "application/json"})
    assert res.status_code == 400
    bad = client.post("/api/pricing-explorer/run", content=b"not json", headers={"Content-Type": "application/json"})
    assert bad.status_code == 400


def test_run_route_rejects_unknown_parameter_name(client) -> None:
    res = client.post("/api/pricing-explorer/run", json={
        "endpoint": "vasicek_zero", "params": {"r0": 0.04, "a": 0.5, "b": 0.04, "sigma": 0.01, "tau": 2, "x": 1},
    })
    assert res.status_code == 422
    assert any(e["param"] == "x" for e in res.json()["errors"])


def test_qlex_is_registered_and_seeded() -> None:
    load_seeds()
    assert FunctionRegistry.get("QLEX") is QLEXFunction
    assert "QLEX" in REGISTRY or any(getattr(m, "code", None) == "QLEX" for m in REGISTRY.values())


def _execute(**params):
    return asyncio.run(QLEXFunction().execute(None, **params))


def test_qlex_empty_endpoint_returns_catalogue() -> None:
    res = _execute(endpoint="")
    assert res.data["view"] == "catalogue"
    assert res.data["count"] == len(pe.ENDPOINTS)


def test_qlex_runs_an_endpoint_from_json_params() -> None:
    params = json.dumps({"forward": 100, "strike": 100, "expiry": 1, "rate": 0.04, "vol": 0.2})
    res = _execute(endpoint="black76_price", params=params)
    assert res.data["status"] == "ok"
    assert res.data["outputs"]["price"] > 0


def test_qlex_bad_json_and_unknown_endpoint_are_input_errors() -> None:
    bad = _execute(endpoint="bs_price", params="not json")
    assert bad.data["status"] == "input_error"
    assert bad.data["errors"][0]["param"] == "params"
    unknown = _execute(endpoint="not_a_thing", params="{}")
    assert unknown.data["status"] == "input_error"
    assert unknown.data["rows"] == []
