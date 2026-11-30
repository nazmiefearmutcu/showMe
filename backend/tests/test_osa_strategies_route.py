"""Saved OSA strategies: server-side list, save, replace and delete (app home)."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from showme.brokers import factory as factory_mod
from showme.server import build_app
from showme.trading_safety import option_strategies as store


@pytest.fixture
def client(monkeypatch, tmp_path: Path) -> TestClient:
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", "test-token")
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    factory_mod._LIVE.pop("alpaca-osa-test", None)
    factory_mod._REGISTRY.pop("alpaca-osa-test", None)
    app = build_app(engine_root=None)
    return TestClient(app, headers={"X-ShowMe-Token": "test-token"})


def _straddle(name: str = "AAPL straddle") -> dict:
    return {
        "name": name,
        "preset": "straddle",
        "legs": [
            {"qty": 1, "type": "CALL", "strike": 190, "expiry_date": "2026-12-18", "expiry": None, "vol": None},
            {"qty": 1, "type": "PUT", "strike": 190, "expiry_date": "2026-12-18", "expiry": None, "vol": None},
        ],
    }


def test_library_starts_empty_and_a_saved_strategy_is_listed(client: TestClient) -> None:
    assert client.get("/api/osa/strategies").json()["count"] == 0
    saved = client.post("/api/osa/strategies", json=_straddle())
    assert saved.status_code == 200, saved.text
    body = client.get("/api/osa/strategies").json()
    assert body["count"] == 1
    row = body["strategies"][0]
    assert row["name"] == "AAPL straddle"
    assert row["legs"][0]["expiry_date"] == "2026-12-18"
    assert row["legs"][0]["strike"] == 190.0
    assert row["legs"][0]["vol"] is None  # blank stays blank: nothing is guessed


def test_saving_an_existing_name_replaces_it_instead_of_duplicating(client: TestClient) -> None:
    client.post("/api/osa/strategies", json=_straddle())
    changed = _straddle()
    changed["legs"][1]["qty"] = -1
    client.post("/api/osa/strategies", json=changed)
    items = client.get("/api/osa/strategies").json()["strategies"]
    assert len(items) == 1
    assert items[0]["legs"][1]["qty"] == -1


def test_delete_removes_the_strategy_and_a_missing_name_is_404(client: TestClient) -> None:
    client.post("/api/osa/strategies", json=_straddle())
    gone = client.delete("/api/osa/strategies/AAPL%20straddle")
    assert gone.status_code == 200, gone.text
    assert client.get("/api/osa/strategies").json()["count"] == 0
    assert client.delete("/api/osa/strategies/AAPL%20straddle").status_code == 404


@pytest.mark.parametrize(
    "leg, fragment",
    [
        ({"qty": 0, "type": "CALL"}, "non-zero"),
        ({"qty": 1.5, "type": "CALL"}, "whole number"),
        ({"qty": 1, "type": "FUTURE"}, "CALL or PUT"),
        ({"qty": 1, "type": "CALL", "expiry_date": "2026-02-30"}, "real calendar date"),
        ({"qty": 1, "type": "CALL", "expiry_date": "18/12/2026"}, "YYYY-MM-DD"),
        ({"qty": 1, "type": "CALL", "strike": -3}, "strike must be positive"),
    ],
)
def test_invalid_legs_are_refused_with_the_reason(client: TestClient, leg: dict, fragment: str) -> None:
    body = {"name": "bad", "preset": "custom", "legs": [leg]}
    r = client.post("/api/osa/strategies", json=body)
    assert r.status_code == 400, r.text
    assert fragment in r.json()["detail"]
    assert client.get("/api/osa/strategies").json()["count"] == 0


def test_more_than_four_legs_is_refused(client: TestClient) -> None:
    leg = {"qty": 1, "type": "CALL"}
    r = client.post("/api/osa/strategies", json={"name": "wide", "legs": [leg] * 5})
    assert r.status_code == 422


def test_a_blank_name_is_refused(client: TestClient) -> None:
    r = client.post("/api/osa/strategies", json={**_straddle(), "name": "   "})
    assert r.status_code == 400
    assert "needs a name" in r.json()["detail"]


def test_library_is_capped_and_says_so(client: TestClient, monkeypatch) -> None:
    monkeypatch.setattr(store, "MAX_STRATEGIES", 2)
    assert client.post("/api/osa/strategies", json=_straddle("one")).status_code == 200
    assert client.post("/api/osa/strategies", json=_straddle("two")).status_code == 200
    r = client.post("/api/osa/strategies", json=_straddle("three"))
    assert r.status_code == 400
    assert "library is full" in r.json()["detail"]


def test_an_unreadable_library_fails_closed_and_is_not_overwritten(client: TestClient, tmp_path: Path) -> None:
    target = tmp_path / "trading_safety" / store.FILE_NAME
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("{not json", encoding="utf-8")
    assert client.get("/api/osa/strategies").status_code == 503
    assert client.post("/api/osa/strategies", json=_straddle()).status_code == 503
    assert target.read_text(encoding="utf-8") == "{not json"
