"""portfo01 wave 5: the tax-lot journal is the single write path; the paper book is projected from it.

Offline: the journal, the paper book and the runtime home live in a temporary directory.
No provider is called.
"""

from __future__ import annotations

import sys
from pathlib import Path

_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

import pytest  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from showme.engine.core.instrument import AssetClass, Instrument  # noqa: E402
from showme.engine.portfolio.state import PortfolioPosition, PortfolioState  # noqa: E402
from showme.engine.services import ledger as L  # noqa: E402
from showme.engine.services import tax_lots  # noqa: E402
from showme.server_routes import AppDeps  # noqa: E402
from showme.server_routes import ledger as ledger_routes  # noqa: E402
from showme.server_routes import portfolio as portfolio_routes  # noqa: E402


@pytest.fixture(autouse=True)
def _isolated(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setattr(tax_lots, "_db_file", lambda: tmp_path / "tax_lots.sqlite")
    yield


@pytest.fixture()
def client():
    app = FastAPI()
    portfolio_routes.register(app, AppDeps())
    ledger_routes.register(app, AppDeps())
    return TestClient(app)


def _book_positions(symbol: str) -> list[PortfolioPosition]:
    return [p for p in PortfolioState().positions if p.instrument.symbol.upper() == symbol]


def _journal_rows() -> list[dict]:
    con = tax_lots._db()
    try:
        return L.list_entries(con)["rows"]
    finally:
        con.close()


def _legacy_paper_position(symbol: str, quantity: float, avg_cost: float) -> None:
    """A paper position the journal never saw (the state before paper writes reached the ledger)."""
    PortfolioState().add_position(PortfolioPosition(
        instrument=Instrument(symbol=symbol, asset_class=AssetClass.EQUITY, currency="USD"),
        quantity=quantity, avg_cost=avg_cost, currency="USD", account="main", opened_at_known=False,
    ))


def _buy(client, symbol: str, quantity: float, price: float, date: str = "2024-01-15", account: str = "main"):
    res = client.post("/api/ledger/transactions", json={
        "kind": "buy", "symbol": symbol, "quantity": quantity, "price": price, "date": date, "account": account,
    })
    assert res.status_code == 200, res.text
    return res.json()


def test_manual_buy_ticket_creates_the_paper_position_with_journal_average_cost(client) -> None:
    body = _buy(client, "MANB", 10, 100)
    assert body["paper_book"]["status"] == "synced"
    assert body["paper_book"]["changes"][0]["action"] == "added"
    [pos] = _book_positions("MANB")
    assert pos.quantity == pytest.approx(10.0)
    assert pos.avg_cost == pytest.approx(100.0)
    assert pos.opened_at_known is True


def test_second_manual_buy_moves_the_book_to_the_blended_average(client) -> None:
    _buy(client, "BLND", 10, 100)
    body = _buy(client, "BLND", 10, 120, date="2024-02-15")
    assert body["paper_book"]["changes"][0]["action"] == "updated"
    [pos] = _book_positions("BLND")
    assert pos.quantity == pytest.approx(20.0)
    assert pos.avg_cost == pytest.approx(110.0)


def test_dry_run_ticket_does_not_touch_the_paper_book(client) -> None:
    res = client.post("/api/ledger/transactions", json={
        "kind": "buy", "symbol": "DRYP", "quantity": 3, "price": 5, "date": "2024-01-15", "dry_run": True,
    })
    assert res.status_code == 200
    assert "paper_book" not in res.json()
    assert _book_positions("DRYP") == []


def test_editing_a_manual_row_reprojects_the_paper_position(client) -> None:
    _buy(client, "EDTP", 10, 100)
    row_id = _journal_rows()[0]["id"]
    res = client.put(f"/api/ledger/transactions/{row_id}", json={"quantity": 4})
    assert res.status_code == 200, res.text
    assert res.json()["paper_book"]["status"] == "synced"
    [pos] = _book_positions("EDTP")
    assert pos.quantity == pytest.approx(4.0)


def test_deleting_the_only_lot_removes_the_paper_position(client) -> None:
    _buy(client, "DELP", 10, 100)
    row_id = _journal_rows()[0]["id"]
    res = client.delete(f"/api/ledger/transactions/{row_id}")
    assert res.status_code == 200, res.text
    assert res.json()["paper_book"]["changes"][0]["action"] == "removed"
    assert _book_positions("DELP") == []


def test_full_manual_close_ticket_empties_the_paper_position(client) -> None:
    _buy(client, "CLSP", 10, 100)
    res = client.post("/api/ledger/transactions", json={
        "kind": "close", "symbol": "CLSP", "price": 130, "date": "2025-01-15",
    })
    assert res.status_code == 200, res.text
    assert _book_positions("CLSP") == []


def test_ticket_on_a_symbol_with_unjournaled_paper_quantity_is_refused_and_nothing_is_written(client) -> None:
    _legacy_paper_position("LEGB", 4.0, 10.0)
    res = client.post("/api/ledger/transactions", json={
        "kind": "buy", "symbol": "LEGB", "quantity": 1, "price": 11, "date": "2024-01-15",
    })
    assert res.status_code == 409
    assert "paper-sync" in res.json()["detail"]
    assert _journal_rows() == []
    assert [p.quantity for p in _book_positions("LEGB")] == [4.0]


def test_after_the_paper_sync_import_the_ticket_is_accepted(client) -> None:
    _legacy_paper_position("LEGC", 4.0, 10.0)
    assert client.post("/api/ledger/paper-sync", json={}).status_code == 200
    res = client.post("/api/ledger/transactions", json={
        "kind": "buy", "symbol": "LEGC", "quantity": 1, "price": 11, "date": "2024-01-15",
    })
    assert res.status_code == 200, res.text
    [pos] = _book_positions("LEGC")
    assert pos.quantity == pytest.approx(5.0)


def test_welcome_add_writes_the_journal_first_and_the_book_is_projected_from_it(client) -> None:
    res = client.post("/api/portfolio/positions", json={"symbol": "WELC", "quantity": 5, "avg_cost": 12.5})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["paper_book"]["status"] == "synced"
    assert body["ledger"]["booked"] is True
    assert [(r["kind"], r["source"]) for r in _journal_rows()] == [("buy", "paper")]
    [pos] = _book_positions("WELC")
    assert pos.quantity == pytest.approx(5.0)
    assert pos.avg_cost == pytest.approx(12.5)


def test_welcome_add_refused_by_the_journal_leaves_the_paper_book_unchanged(client) -> None:
    res = client.post("/api/portfolio/positions", json={
        "symbol": "WELD", "quantity": 5, "avg_cost": 12.5, "date": "2999-01-01",
    })
    assert res.status_code == 400
    assert _book_positions("WELD") == []


def test_ticket_sale_reduces_the_paper_position_and_a_later_paper_close_empties_it(client) -> None:
    _buy(client, "KEEP", 10, 100, date="2024-01-15")
    sell = client.post("/api/ledger/transactions", json={
        "kind": "sell", "symbol": "KEEP", "quantity": 4, "price": 110, "date": "2024-06-01",
    })
    assert sell.status_code == 200, sell.text
    [pos] = _book_positions("KEEP")
    assert pos.quantity == pytest.approx(6.0)
    res = client.post("/api/portfolio/positions/KEEP/close", json={"exit_price": 120, "dry_run": False})
    assert res.status_code == 200, res.text
    assert _book_positions("KEEP") == []
    con = tax_lots._db()
    try:
        assert L.open_quantity(L.replay(L.load_rows(con)), "KEEP") == pytest.approx(0.0)
    finally:
        con.close()


def test_paper_close_of_the_only_lot_leaves_the_book_and_the_journal_empty(client) -> None:
    client.post("/api/portfolio/positions", json={"symbol": "ONLY", "quantity": 3, "avg_cost": 7})
    client.post("/api/portfolio/positions/ONLY/close", json={"exit_price": 9, "dry_run": False})
    assert _book_positions("ONLY") == []
    con = tax_lots._db()
    try:
        assert L.open_quantity(L.replay(L.load_rows(con)), "ONLY") == pytest.approx(0.0)
    finally:
        con.close()
