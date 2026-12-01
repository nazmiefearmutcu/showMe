"""Preferences routes: /api/llm/config, /api/llm/models, /api/llm/test, /api/keys*.

Only no-key and validation paths are exercised here, so no request leaves the
test process.
"""
from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from showme.server import build_app


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> TestClient:
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", "test-token")
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    for name in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "FRED_API_KEY"):
        monkeypatch.delenv(name, raising=False)
    import showme.bots.lifespan as lifespan

    lifespan._RUNNER = None
    app = build_app(engine_root=None)
    return TestClient(app, headers={"X-ShowMe-Token": "test-token"})


def test_config_get_lists_llm_providers_without_secrets(client: TestClient) -> None:
    r = client.get("/api/llm/config")
    assert r.status_code == 200
    body = r.json()
    ids = [row["id"] for row in body["providers"]]
    assert ids == ["anthropic", "openai", "openai_compatible"]
    assert body["settings"]["provider"] == "anthropic"
    assert body["active"]["configured"] is False
    assert "value" not in body["providers"][0]


def test_config_put_persists_and_validates(client: TestClient) -> None:
    bad = client.put("/api/llm/config", json={"temperature": 9})
    assert bad.status_code == 422
    ok = client.put("/api/llm/config", json={"provider": "openai", "temperature": 0.3, "max_tokens": 300})
    assert ok.status_code == 200
    assert ok.json()["settings"]["provider"] == "openai"
    assert ok.json()["settings"]["model"] == "gpt-4o-mini"
    again = client.get("/api/llm/config").json()
    assert again["settings"]["max_tokens"] == 300


def test_models_without_key_is_an_honest_state(client: TestClient) -> None:
    r = client.get("/api/llm/models", params={"provider": "anthropic"})
    assert r.status_code == 200
    assert r.json()["ok"] is False
    assert r.json()["error"] == "no_key"


def test_models_rejects_unknown_provider(client: TestClient) -> None:
    assert client.get("/api/llm/models", params={"provider": "mistral"}).status_code == 404


def test_llm_test_without_key_reports_error_without_network(client: TestClient) -> None:
    r = client.post("/api/llm/test", json={"provider": "openai"})
    assert r.status_code == 200
    assert r.json()["ok"] is False
    assert r.json()["error"] == "no_key"


def test_key_put_masks_and_delete_round_trip(client: TestClient) -> None:
    r = client.put("/api/keys/fred", json={"value": "fred-route-key-4321"})
    assert r.status_code == 200
    row = r.json()
    assert row["configured"] is True
    assert row["masked"] == "••••4321"
    assert "fred-route-key" not in r.text

    listing = client.get("/api/keys")
    assert listing.status_code == 200
    assert "fred-route-key" not in listing.text
    fred = next(p for p in listing.json()["providers"] if p["id"] == "fred")
    assert fred["configured"] is True

    deleted = client.delete("/api/keys/fred").json()
    assert deleted["deleted"] is True
    assert deleted["status"]["configured"] is False


def test_key_put_rejects_unknown_provider_and_bad_values(client: TestClient) -> None:
    assert client.put("/api/keys/not_real", json={"value": "abc"}).status_code == 404
    assert client.put("/api/keys/fred", json={"value": "two words"}).status_code == 422
    assert client.put("/api/keys/fred", json={"value": ""}).status_code == 422


def test_data_key_test_without_key_reports_missing(client: TestClient) -> None:
    r = client.post("/api/keys/fred/test")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is False
    assert body["error"] == "no_key"
    assert body["status"]["configured"] is False
