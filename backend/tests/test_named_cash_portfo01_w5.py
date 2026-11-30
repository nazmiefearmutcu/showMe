"""portfo01 wave 5: a named book keeps its own cash ledger and PORT values total equity from it.

Offline: the quote adapter is a fake and the store lives in a temporary SHOWME_HOME.
"""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from showme.engine.core.base_function import FunctionDeps
from showme.engine.functions.portfolio.port import PORTFunction
from showme.engine.services import portfolio_store as store
from showme.server import build_app


class _Yf:
    def __init__(self, prices: dict[str, float]) -> None:
        self.prices = prices

    async def fetch(self, request):  # noqa: ANN001 - mirrors the data-source fetch signature
        symbol = request.instrument.symbol
        if symbol not in self.prices:
            raise RuntimeError("no quote")
        return SimpleNamespace(last=self.prices[symbol])


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    return TestClient(build_app(engine_root=None))


def _book(client, name: str = "Cash book") -> str:
    created = client.post("/api/portfolio/named", json={"name": name})
    assert created.status_code == 200, created.text
    pid = created.json()["portfolio"]["id"]
    res = client.post(f"/api/portfolio/named/{pid}/import", json={
        "format": "json", "mode": "merge", "text": json.dumps({"positions": [
            {"symbol": "AAPL", "quantity": 10, "avg_cost": 100, "asset_class": "equity"},
        ]})},
    )
    assert res.status_code == 200, res.text
    return pid


def _cash(client, pid: str, **fields):
    body = {"date": "2024-01-02", "currency": "USD", "kind": "deposit", "amount": 1000}
    body.update(fields)
    return client.post(f"/api/portfolio/named/{pid}/cash", json=body)


def _port(pid: str, prices: dict[str, float]):
    return asyncio.run(PORTFunction(FunctionDeps(yfinance=_Yf(prices))).execute(portfolio_id=pid, ccy="USD"))


def test_recorded_cash_sums_with_signs_into_balances(client):
    pid = _book(client)
    assert _cash(client, pid, amount=1000).status_code == 200
    assert _cash(client, pid, kind="dividend", date="2024-03-01", amount=25).status_code == 200
    assert _cash(client, pid, kind="fee", date="2024-03-02", amount=5).status_code == 200
    assert _cash(client, pid, kind="withdrawal", date="2024-03-03", amount=100).status_code == 200
    listed = client.get(f"/api/portfolio/named/{pid}/cash").json()
    assert listed["balances"] == {"USD": pytest.approx(920.0)}
    assert [e["date"] for e in listed["entries"]] == ["2024-01-02", "2024-03-01", "2024-03-02", "2024-03-03"]
    assert [e["signed_amount"] for e in listed["entries"]] == [1000.0, 25.0, -5.0, -100.0]


def test_port_total_equity_is_holdings_plus_recorded_cash(client):
    pid = _book(client)
    _cash(client, pid, amount=1000)
    _cash(client, pid, kind="fee", date="2024-02-01", amount=20)
    data = _port(pid, {"AAPL": 150.0}).data
    assert data["totals"]["market_value"] == pytest.approx(1500.0)
    assert data["totals"]["cash"] == pytest.approx(980.0)
    assert data["totals"]["cash_total_base"] == pytest.approx(980.0)
    assert data["totals"]["total_equity"] == pytest.approx(2480.0)
    assert "Cash is the sum" in data["cash_note"]


def test_no_cash_recorded_keeps_total_equity_null_and_says_why(client):
    pid = _book(client)
    result = _port(pid, {"AAPL": 150.0})
    assert result.data["totals"]["total_equity"] is None
    assert "cash" not in result.data["totals"]
    assert "No cash recorded" in result.data["cash_note"]


def test_foreign_cash_is_converted_and_a_missing_rate_withholds_the_total(client):
    pid = _book(client)
    _cash(client, pid, currency="EUR", amount=100)
    with_rate = _port(pid, {"AAPL": 150.0, "EURUSD": 1.1}).data["totals"]
    assert with_rate["cash_total_base"] == pytest.approx(110.0)
    assert with_rate["total_equity"] == pytest.approx(1610.0)
    without = _port(pid, {"AAPL": 150.0})
    assert without.data["totals"]["total_equity"] is None
    assert any("EUR" in w and "total_equity withheld" in w for w in without.warnings)


@pytest.mark.parametrize("fields", [
    {"kind": "transfer"},
    {"currency": "DOLLARS"},
    {"date": ""},
    {"date": "2024-13-01"},
    {"date": "2999-01-01"},
    {"amount": 0},
    {"amount": -5},
    {"amount": "nan"},
    {"amount": "abc"},
    {"notes": "x" * 281},
])
def test_invalid_cash_entries_are_refused_and_nothing_is_written(client, fields):
    pid = _book(client)
    res = _cash(client, pid, **fields)
    assert res.status_code == 400, res.text
    assert client.get(f"/api/portfolio/named/{pid}/cash").json()["entries"] == []


def test_cash_routes_are_404_for_an_unknown_portfolio(client):
    assert client.get("/api/portfolio/named/nope/cash").status_code == 404
    assert _cash(client, "nope").status_code == 404
    assert client.delete("/api/portfolio/named/nope/cash/1").status_code == 404


def test_delete_one_cash_entry_and_unknown_entry_is_404(client):
    pid = _book(client)
    entry = _cash(client, pid, amount=300).json()["entry"]
    deleted = client.delete(f"/api/portfolio/named/{pid}/cash/{entry['id']}")
    assert deleted.status_code == 200, deleted.text
    assert deleted.json()["balances"] == {}
    assert client.delete(f"/api/portfolio/named/{pid}/cash/{entry['id']}").status_code == 404


def test_get_named_book_includes_cash_entries_and_balances(client):
    pid = _book(client)
    _cash(client, pid, amount=50)
    body = client.get(f"/api/portfolio/named/{pid}").json()
    assert body["cash_balances"] == {"USD": pytest.approx(50.0)}
    assert len(body["cash"]) == 1


def test_deleting_a_book_removes_its_cash_and_a_new_book_starts_empty(client):
    pid = _book(client, "Temporary")
    _cash(client, pid, amount=500)
    assert client.delete(f"/api/portfolio/named/{pid}").status_code == 200
    fresh = _book(client, "Temporary")
    assert store.cash_balances(fresh) == {}
    assert store.list_cash_entries(fresh) == []


def test_store_validation_uses_the_fixed_sign_per_kind():
    clean = store.clean_cash_entry(
        {"date": "2024-05-01", "currency": "eur", "kind": "Withdrawal", "amount": "12.5"},
        today="2024-06-01",
    )
    assert clean["currency"] == "EUR"
    assert clean["kind"] == "withdrawal"
    assert clean["signed_amount"] == pytest.approx(-12.5)
    with pytest.raises(ValueError, match="future"):
        store.clean_cash_entry({"date": "2024-07-01", "currency": "USD", "kind": "deposit", "amount": 1},
                               today="2024-06-01")
