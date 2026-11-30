"""portfo01 wave 5: named-portfolio holdings that cannot be priced say why.

Offline: the yfinance adapter is a fake and the portfolio store lives in a temporary home.
"""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from showme.engine.core.base_function import FunctionDeps
from showme.engine.functions.portfolio.port import PORTFunction
from showme.server import build_app


class _Yf:
    """Quotes from a dict; a value of None means the provider answered without a price."""

    def __init__(self, prices: dict[str, float | None], raises: dict[str, BaseException] | None = None) -> None:
        self.prices = prices
        self.raises = raises or {}

    async def fetch(self, request):  # noqa: ANN001 - mirrors the data-source fetch signature
        symbol = request.instrument.symbol
        if symbol in self.raises:
            raise self.raises[symbol]
        return SimpleNamespace(last=self.prices.get(symbol))


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    return TestClient(build_app(engine_root=None))


def _named_with_mixed_holdings(client) -> str:
    created = client.post("/api/portfolio/named", json={"name": "Reasons"})
    assert created.status_code == 200, created.text
    pid = created.json()["portfolio"]["id"]
    res = client.post(f"/api/portfolio/named/{pid}/import", json={
        "format": "json", "mode": "merge", "text": json.dumps({"positions": [
            {"symbol": "AAPL", "quantity": 2, "avg_cost": 100, "asset_class": "equity"},
            {"symbol": "US10Y", "quantity": 5, "avg_cost": 100, "asset_class": "bond"},
            {"symbol": "NOQ", "quantity": 1, "avg_cost": 10, "asset_class": "equity"},
            {"symbol": "SLOW", "quantity": 1, "avg_cost": 10, "asset_class": "equity"},
        ]})},
    )
    assert res.status_code == 200, res.text
    return pid


def _run_result(pid: str, yf):
    return asyncio.run(PORTFunction(FunctionDeps(yfinance=yf)).execute(portfolio_id=pid, ccy="USD"))


def _run(pid: str, yf) -> dict:
    return _run_result(pid, yf).data


def test_each_unpriced_holding_carries_the_reason_it_is_unpriced(client) -> None:
    pid = _named_with_mixed_holdings(client)
    yf = _Yf({"AAPL": 150.0, "NOQ": None}, raises={"SLOW": asyncio.TimeoutError()})
    data = _run(pid, yf)
    rows = {row["symbol"]: row for row in data["positions"]}
    assert rows["AAPL"]["quote_reason"] is None
    assert rows["AAPL"]["market_value"] == pytest.approx(300.0)
    assert "no usable price for NOQ" in rows["NOQ"]["quote_reason"]
    assert "timed out" in rows["SLOW"]["quote_reason"]
    assert rows["US10Y"]["market_value"] is None
    assert rows["US10Y"]["quote_missing"] is True


def test_provider_exception_is_named_with_its_type_and_never_zeroed(client) -> None:
    pid = _named_with_mixed_holdings(client)
    yf = _Yf({"AAPL": 150.0}, raises={"NOQ": ValueError("boom"), "SLOW": asyncio.TimeoutError()})
    rows = {row["symbol"]: row for row in _run(pid, yf)["positions"]}
    assert "could not quote NOQ (ValueError)" in rows["NOQ"]["quote_reason"]
    assert rows["NOQ"]["market_value"] is None


def test_without_a_provider_every_holding_says_so(client) -> None:
    pid = _named_with_mixed_holdings(client)
    rows = {row["symbol"]: row for row in _run(pid, None)["positions"]}
    assert all("no market-data provider" in rows[s]["quote_reason"] for s in ("AAPL", "US10Y", "NOQ", "SLOW"))
    assert all(rows[s]["market_value"] is None for s in ("AAPL", "US10Y", "NOQ", "SLOW"))


def test_coverage_counts_priced_and_unpriced_holdings(client) -> None:
    pid = _named_with_mixed_holdings(client)
    data = _run(pid, _Yf({"AAPL": 150.0, "NOQ": None}, raises={"SLOW": asyncio.TimeoutError()}))
    coverage = data["quote_coverage"]
    assert coverage["holdings"] == 4
    assert coverage["priced"] == 1
    assert coverage["unpriced"] == 3
    assert coverage["source"] == "yfinance daily quotes"
    assert coverage["as_of"]


def test_warnings_name_the_reason_for_an_unpriced_holding(client) -> None:
    pid = _named_with_mixed_holdings(client)
    result = _run_result(pid, _Yf({"AAPL": 150.0, "NOQ": None}))
    assert any(w.startswith("NOQ: no last price supplied") and "no usable price" in w for w in result.warnings)


def test_cash_is_unknown_until_recorded_so_total_equity_is_withheld(client) -> None:
    # Wave 5 gives a named book its own cash ledger. The old note ("does not track cash")
    # was true before that ledger existed; with no cash entry recorded the total stays null.
    pid = _named_with_mixed_holdings(client)
    data = _run(pid, _Yf({"AAPL": 150.0}))
    assert data["cash_note"].startswith("No cash recorded for this portfolio")
    assert data.get("total_equity") is None
