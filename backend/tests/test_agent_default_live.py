"""Best-symbol route: live is the default; only an explicit false asks for the synthetic dry run.

Both runners are replaced with recorders, so no function or network call happens here.
"""

from __future__ import annotations

from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.server_routes import agent


class _Deps:
    boot_state = {"engine_attached": True}


@pytest.fixture()
def calls(monkeypatch) -> dict[str, list[dict[str, Any]]]:
    seen: dict[str, list[dict[str, Any]]] = {"live": [], "dry": []}

    def fake_live(body):
        seen["live"].append(dict(body))
        return {"best": None, "ranked": [], "method": "live"}

    def fake_dry(body):
        seen["dry"].append(dict(body))
        return {"best": None, "ranked": [], "method": "dry"}

    monkeypatch.setattr(agent, "run_live_best_symbol_blocking", fake_live)
    monkeypatch.setattr("showme.server._run_best_symbol_agent_blocking", fake_dry)
    return seen


def _client() -> TestClient:
    app = FastAPI()
    agent.register(app, _Deps())
    return TestClient(app)


def test_omitted_flag_runs_live(calls):
    resp = _client().post("/api/agent/best-symbol", json={"candidates": ["AAPL"]})
    assert resp.status_code == 200, resp.text
    assert resp.json()["method"] == "live"
    assert len(calls["live"]) == 1 and not calls["dry"]
    assert calls["live"][0]["execute_functions"] is True


@pytest.mark.parametrize("flag", [False, "false", "0", "no"])
def test_explicit_false_is_the_synthetic_dry_run(calls, flag):
    resp = _client().post("/api/agent/best-symbol", json={"candidates": ["AAPL"], "execute_functions": flag})
    assert resp.status_code == 200, resp.text
    assert resp.json()["method"] == "dry"
    assert not calls["live"] and len(calls["dry"]) == 1
    # The dry runner receives the normalised flag, so it never reads a different reading of it.
    assert calls["dry"][0]["execute_functions"] is False


def test_live_functions_false_is_also_a_dry_run(calls):
    resp = _client().post("/api/agent/best-symbol", json={"live_functions": False})
    assert resp.json()["method"] == "dry"
    assert not calls["live"]


def test_explicit_true_runs_live(calls):
    resp = _client().post("/api/agent/best-symbol", json={"execute_functions": True})
    assert resp.json()["method"] == "live"
    assert not calls["dry"]


def test_empty_body_runs_live(calls):
    # Regression guard for the default flip: an empty body must not reach the probe runner.
    _client().post("/api/agent/best-symbol", json={})
    assert calls["live"] and not calls["dry"]
