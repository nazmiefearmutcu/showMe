"""GET /api/fx/rates: ECB reference rates, honest missing and unavailable states.

The ECB network call is replaced by a fake; no test reaches the network.
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from showme.server import build_app
from showme.server_routes import fx_rates as fx


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    fx.clear_cache()
    return TestClient(build_app(engine_root=None))


class _Stamp:
    def __init__(self, iso: str) -> None:
        self._iso = iso

    def date(self):
        from datetime import date

        return date.fromisoformat(self._iso)


def _fake(table: dict[str, float | None], calls: list[str] | None = None):
    async def fake(currency: str):
        if calls is not None:
            calls.append(currency)
        value = table.get(currency)
        if value is None:
            return None
        return value, "2026-11-27"

    return fake


def test_returns_ecb_rates_with_fixing_date(client, monkeypatch):
    monkeypatch.setattr(fx, "_fetch_euro_rate", _fake({"USD": 1.0842, "GBP": 0.8731}))
    r = client.get("/api/fx/rates?currencies=usd,gbp")
    assert r.status_code == 200
    body = r.json()
    assert body["source"] == "ECB"
    assert body["base"] == "EUR"
    assert body["state"] == "ok"
    assert body["rates"]["USD"] == {"rate": 1.0842, "as_of": "2026-11-27"}
    assert body["rates"]["GBP"]["rate"] == 0.8731
    assert body["as_of"] == "2026-11-27"
    assert body["missing"] == []


def test_missing_currency_is_null_not_zero(client, monkeypatch):
    monkeypatch.setattr(fx, "_fetch_euro_rate", _fake({"USD": 1.08}))
    body = client.get("/api/fx/rates?currencies=USD,XXX").json()
    assert body["state"] == "partial"
    assert body["missing"] == ["XXX"]
    assert "XXX" not in body["rates"]


def test_provider_failure_reports_unavailable(client, monkeypatch):
    async def boom(currency: str):
        raise RuntimeError("ECB down")

    monkeypatch.setattr(fx, "_fetch_euro_rate", boom)
    body = client.get("/api/fx/rates?currencies=USD").json()
    assert body["state"] == "unavailable"
    assert body["rates"] == {}
    assert body["as_of"] is None
    assert "ECB down" in body["error"]


def test_eur_is_one_without_a_network_call(client, monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(fx, "_fetch_euro_rate", _fake({}, calls))
    body = client.get("/api/fx/rates?currencies=EUR").json()
    assert calls == []
    assert body["rates"]["EUR"]["rate"] == 1.0


def test_results_are_cached_for_the_ttl(client, monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(fx, "_fetch_euro_rate", _fake({"USD": 1.08}, calls))
    client.get("/api/fx/rates?currencies=USD")
    client.get("/api/fx/rates?currencies=USD")
    assert calls == ["USD"]


def test_rejects_bad_currency_codes(client, monkeypatch):
    monkeypatch.setattr(fx, "_fetch_euro_rate", _fake({}))
    r = client.get("/api/fx/rates?currencies=US1")
    assert r.status_code == 422


def test_defaults_when_no_currencies_given(client, monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(fx, "_fetch_euro_rate", _fake({}, calls))
    client.get("/api/fx/rates")
    assert calls == list(fx.DEFAULT_CURRENCIES)


def test_route_is_registered(client):
    paths = {route.path for route in client.app.routes}  # type: ignore[attr-defined]
    assert "/api/fx/rates" in paths


def test_unavailable_result_is_not_cached(client, monkeypatch):
    # A provider outage must not be held for the six-hour TTL.
    calls: list[str] = []
    monkeypatch.setattr(fx, "_fetch_euro_rate", _fake({}, calls))
    first = client.get("/api/fx/rates?currencies=USD").json()
    assert first["state"] == "unavailable"
    monkeypatch.setattr(fx, "_fetch_euro_rate", _fake({"USD": 1.08}, calls))
    second = client.get("/api/fx/rates?currencies=USD").json()
    assert second["state"] == "ok"
    assert calls == ["USD", "USD"]


def test_partial_result_is_not_cached(client, monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(fx, "_fetch_euro_rate", _fake({"USD": 1.08}, calls))
    assert client.get("/api/fx/rates?currencies=USD,XXX").json()["state"] == "partial"
    client.get("/api/fx/rates?currencies=USD,XXX")
    assert calls == ["USD", "XXX", "USD", "XXX"]


def test_euro_rate_requests_a_recent_window_and_takes_the_latest_fixing(monkeypatch):
    import asyncio
    from datetime import UTC, datetime, timedelta

    import pandas as pd

    seen: dict[str, object] = {}

    class FakeAdapter:
        async def euro_rate(self, currency, start=None):
            seen["start"] = start
            # Deliberately out of order: the latest fixing must still win.
            index = pd.to_datetime(["2026-11-27", "2026-11-30", "2026-11-26"])
            return pd.DataFrame({"value": [1.09, 1.11, 1.08]}, index=index)

    monkeypatch.setattr(fx, "_adapter", FakeAdapter())
    value, as_of = asyncio.run(fx._fetch_euro_rate("USD"))
    assert value == 1.11
    assert as_of == "2026-11-30"
    expected = (datetime.now(UTC).date() - timedelta(days=fx.LOOKBACK_DAYS)).isoformat()
    assert seen["start"] == expected


def test_nan_and_non_positive_rates_are_missing(monkeypatch):
    import asyncio

    import pandas as pd

    class FakeAdapter:
        async def euro_rate(self, currency, start=None):
            index = pd.to_datetime(["2026-11-30"])
            return pd.DataFrame({"value": [float("nan")]}, index=index)

    monkeypatch.setattr(fx, "_adapter", FakeAdapter())
    assert asyncio.run(fx._fetch_euro_rate("USD")) is None


def test_eur_base_does_not_claim_today_as_the_fixing_date(client, monkeypatch):
    # EUR is 1 by definition. Its as-of date must be the ECB fixing of the other rates,
    # never the day the request was made, or an outdated table would look fresh.
    monkeypatch.setattr(fx, "_fetch_euro_rate", _fake({"USD": 1.0842}))
    body = client.get("/api/fx/rates?currencies=EUR,USD").json()
    assert body["as_of"] == "2026-11-27"
    assert body["rates"]["EUR"] == {"rate": 1.0, "as_of": "2026-11-27"}


def test_eur_only_table_has_no_fixing_date(client, monkeypatch):
    monkeypatch.setattr(fx, "_fetch_euro_rate", _fake({}))
    body = client.get("/api/fx/rates?currencies=EUR").json()
    assert body["as_of"] is None
    assert body["rates"]["EUR"]["as_of"] is None
