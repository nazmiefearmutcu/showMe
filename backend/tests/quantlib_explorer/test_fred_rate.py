"""FRED-linked rate for the pricing explorer: allowlist, decimal conversion, named states. No network."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer import fred
from showme.engine.services import fred_rate as fr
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


def _result(rows):
    series, dropped = common.build_series(
        series_id="DGS10", title="DGS10", unit=None, frequency=None,
        source=fred.SOURCE + " (keyless CSV)", rows=rows,
    )
    return fred.FetchResult(series=series, dropped_rows=dropped, source=series["source"], endpoint="x")


async def _fetch_ok(series_id, *, start):
    return _result([("2026-11-25", "4.10"), ("2026-11-26", "."), ("2026-11-27", "4.25")])


async def _fetch_gap_only(series_id, *, start):
    return _result([("2026-11-25", "."), ("2026-11-26", ".")])


async def _fetch_down(series_id, *, start):
    raise common.ProviderError("provider_unavailable", "FRED is unreachable")


async def _fetch_boom(series_id, *, start):
    raise RuntimeError("socket closed")


def test_latest_non_missing_observation_becomes_a_decimal_rate(client, monkeypatch) -> None:
    monkeypatch.setattr(fred, "fetch_series", _fetch_ok)
    res = client.get("/api/pricing-explorer/fred-rate", params={"series": "dgs10"})
    body = res.json()
    assert res.status_code == 200
    assert body["status"] == "ok"
    assert body["series"] == "DGS10"
    assert body["date"] == "2026-11-27"
    assert body["percent"] == pytest.approx(4.25)
    assert body["rate"] == pytest.approx(0.0425)
    assert body["source"].startswith("FRED")
    assert body["as_of"]


def test_only_missing_observations_is_needs_input_not_zero(client, monkeypatch) -> None:
    monkeypatch.setattr(fred, "fetch_series", _fetch_gap_only)
    body = client.get("/api/pricing-explorer/fred-rate", params={"series": "DGS10"}).json()
    assert body["status"] == "needs_input"
    assert body["rate"] is None


def test_provider_error_is_a_named_state_with_no_rate(client, monkeypatch) -> None:
    monkeypatch.setattr(fred, "fetch_series", _fetch_down)
    body = client.get("/api/pricing-explorer/fred-rate", params={"series": "DGS10"}).json()
    assert body["status"] == "provider_unavailable"
    assert body["rate"] is None
    assert "unreachable" in body["reason"]


def test_network_exception_is_a_named_state(client, monkeypatch) -> None:
    monkeypatch.setattr(fred, "fetch_series", _fetch_boom)
    body = client.get("/api/pricing-explorer/fred-rate", params={"series": "DGS2"}).json()
    assert body["status"] == "provider_unavailable"
    assert body["rate"] is None


def test_series_outside_the_allowlist_is_rejected_without_fetching(client, monkeypatch) -> None:
    called = []

    async def _spy(series_id, *, start):
        called.append(series_id)
        return _result([("2026-11-27", "1")])

    monkeypatch.setattr(fred, "fetch_series", _spy)
    res = client.get("/api/pricing-explorer/fred-rate", params={"series": "SP500"})
    assert res.status_code == 422
    assert res.json()["status"] == "input_error"
    assert called == []


def test_allowlist_contains_the_treasury_series_used_as_risk_free_rates() -> None:
    assert set(fr.FRED_RATE_SERIES) == {"DGS3MO", "DGS2", "DGS10"}
    assert fr.DEFAULT_RATE_SERIES in fr.FRED_RATE_SERIES
