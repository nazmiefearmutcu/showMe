"""Live spot route for the pricing explorer: ok, named provider and input states. No network."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from showme.engine.services import straddle_intraday as si
from showme.server import build_app


@pytest.fixture
def client(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", "test-token")
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    import showme.bots.lifespan as lifespan

    lifespan._RUNNER = None
    app = build_app(engine_root=None)
    return TestClient(app, headers={"X-ShowMe-Token": "test-token"})


async def _chain_spot(symbol, expiry):
    return {"spot": 101.5, "expiry": "2026-12-18", "calls": [], "puts": []}


async def _chain_no_spot(symbol, expiry):
    return {"spot": None, "expiry": "2026-12-18", "calls": [], "puts": []}


async def _chain_down(symbol, expiry):
    raise RuntimeError("yahoo unreachable")


def test_live_spot_returns_the_chain_spot_with_source_and_time(client, monkeypatch) -> None:
    monkeypatch.setattr(si, "load_chain_yahoo", _chain_spot)
    res = client.get("/api/pricing-explorer/live-spot", params={"symbol": "aapl"})
    assert res.status_code == 200
    body = res.json()
    assert body["status"] == "ok"
    assert body["symbol"] == "AAPL"
    assert body["spot"] == pytest.approx(101.5)
    assert body["source"]
    assert body["as_of"]


def test_live_spot_outage_is_a_named_state_with_no_spot(client, monkeypatch) -> None:
    monkeypatch.setattr(si, "load_chain_yahoo", _chain_down)
    body = client.get("/api/pricing-explorer/live-spot", params={"symbol": "AAPL"}).json()
    assert body["status"] == "provider_unavailable"
    assert body["spot"] is None
    assert "yahoo unreachable" in body["reason"]


def test_live_spot_without_a_usable_spot_is_needs_input(client, monkeypatch) -> None:
    monkeypatch.setattr(si, "load_chain_yahoo", _chain_no_spot)
    body = client.get("/api/pricing-explorer/live-spot", params={"symbol": "AAPL"}).json()
    assert body["status"] == "needs_input"
    assert body["spot"] is None


def test_live_spot_rejects_a_bad_symbol_before_any_request(client, monkeypatch) -> None:
    called: list[str] = []

    async def _spy(symbol, expiry):
        called.append(symbol)
        return {"spot": 1.0}

    monkeypatch.setattr(si, "load_chain_yahoo", _spy)
    res = client.get("/api/pricing-explorer/live-spot", params={"symbol": "bad symbol!"})
    assert res.status_code == 422
    assert called == []
