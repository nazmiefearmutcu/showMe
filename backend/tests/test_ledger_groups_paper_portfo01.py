"""portfo01 completion: whole-sale edit and delete, and the paper-book bridge to the ledger.

Offline: the tax-lot ledger and the paper book live in a temporary directory and no
provider is called.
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


def _con():
    return tax_lots._db()


def _day(text: str) -> int:
    return L.parse_trade_date(text, name="date")


def _two_lot_sale() -> tuple[int, int]:
    """Buy 10 @100 (lot A) and 10 @110 (lot B), then sell 15 @130 FIFO: one sale over two lots.

    Returns (group_id, buy_a_row_id) so callers can reach the sale and the first lot.
    """
    con = _con()
    try:
        a = L.record_buy(con, symbol="GRP", quantity=10, price=100, ts=_day("2024-01-15"))
        L.record_buy(con, symbol="GRP", quantity=10, price=110, ts=_day("2024-02-15"))
        L.record_sell(con, symbol="GRP", quantity=15, price=130, ts=_day("2025-03-03"))
        sale_rows = [r for r in L.load_rows(con) if r["kind"] == "sell"]
        assert len(sale_rows) == 2
        group = sale_rows[0]["group_id"]
        assert all(r["group_id"] == group for r in sale_rows)
        return group, a["added"][0]["id"]
    finally:
        con.close()


def _sale_rows() -> list[dict]:
    con = _con()
    try:
        return [r for r in L.load_rows(con) if r["kind"] == "sell"]
    finally:
        con.close()


def _realized_total() -> float:
    con = _con()
    try:
        return sum(e["realized_pnl"] for e in L.replay(L.load_rows(con)).realized)
    finally:
        con.close()


# ---------------------------------------------------------------- whole-sale edit / delete

def test_group_edit_quantity_keeps_the_original_lots_first() -> None:
    group, _ = _two_lot_sale()
    con = _con()
    try:
        result = L.update_group(con, group, {"quantity": 12})
    finally:
        con.close()
    assert result["qty_filled"] == pytest.approx(12.0)
    assert result["rows_replaced"] == 2
    con = _con()
    try:
        lot_a = next(r["lot_id"] for r in L.load_rows(con) if r["kind"] == "buy" and r["price"] == 100)
    finally:
        con.close()
    by_lot = {r["lot_id"]: r["quantity"] for r in _sale_rows()}
    assert by_lot[lot_a] == pytest.approx(10.0)
    assert sum(by_lot.values()) == pytest.approx(12.0)
    assert {round(r["price"], 6) for r in _sale_rows()} == {130.0}


def test_group_edit_price_recomputes_realized_pnl_across_the_lots() -> None:
    group, _ = _two_lot_sale()
    con = _con()
    try:
        L.update_group(con, group, {"price": 120})
    finally:
        con.close()
    # (120 - 100) * 10 + (120 - 110) * 5
    assert _realized_total() == pytest.approx(250.0)


def test_group_edit_that_exceeds_the_open_quantity_is_refused_and_nothing_changes() -> None:
    group, _ = _two_lot_sale()
    before = sorted(r["id"] for r in _sale_rows())
    con = _con()
    try:
        with pytest.raises(L.LedgerError) as exc:
            L.update_group(con, group, {"quantity": 25})
    finally:
        con.close()
    assert exc.value.status == 409
    assert "short" in exc.value.message
    assert sorted(r["id"] for r in _sale_rows()) == before


def test_group_edit_dated_before_the_acquisitions_is_refused() -> None:
    group, _ = _two_lot_sale()
    con = _con()
    try:
        with pytest.raises(L.LedgerError) as exc:
            L.update_group(con, group, {"ts": "2023-06-01"})
    finally:
        con.close()
    assert exc.value.status == 409


def test_group_edit_refuses_fields_that_do_not_apply_to_a_sale() -> None:
    group, _ = _two_lot_sale()
    con = _con()
    try:
        with pytest.raises(L.LedgerError) as exc:
            L.update_group(con, group, {"account": "other"})
        with pytest.raises(L.LedgerError):
            L.update_group(con, group, {})
    finally:
        con.close()
    assert exc.value.status == 400


def test_group_dry_run_reports_the_new_lot_split_without_writing() -> None:
    group, _ = _two_lot_sale()
    before = sorted(r["id"] for r in _sale_rows())
    con = _con()
    try:
        result = L.update_group(con, group, {"quantity": 12}, dry_run=True)
    finally:
        con.close()
    assert result["dry_run"] is True
    assert [c["qty"] for c in result["consumed"]] == pytest.approx([10.0, 2.0])
    assert sorted(r["id"] for r in _sale_rows()) == before


def test_group_delete_removes_every_row_and_restores_the_open_quantity() -> None:
    group, _ = _two_lot_sale()
    con = _con()
    try:
        result = L.delete_group(con, group)
        open_qty = L.open_quantity(L.replay(L.load_rows(con)), "GRP")
    finally:
        con.close()
    assert len(result["deleted"]) == 2
    assert _sale_rows() == []
    assert open_qty == pytest.approx(20.0)


def test_list_entries_reports_how_many_lots_a_sale_spans() -> None:
    _two_lot_sale()
    con = _con()
    try:
        rows = L.list_entries(con)["rows"]
    finally:
        con.close()
    sales = [r for r in rows if r["kind"] == "sell"]
    assert len(sales) == 2
    assert all(r["group_size"] == 2 for r in sales)
    buys = [r for r in rows if r["kind"] == "buy"]
    assert all(r["group_size"] == 1 for r in buys)


# ---------------------------------------------------------------- HTTP: sale-level scope

@pytest.fixture()
def ledger_client(monkeypatch):
    async def no_history(symbol):
        return {"status": "unavailable", "rows": [], "fetched_at": None, "reason": "offline test"}

    async def no_quote(symbol):
        return None

    monkeypatch.setattr(ledger_routes, "fetch_history", no_history)
    monkeypatch.setattr(ledger_routes, "fetch_quote", no_quote)
    app = FastAPI()
    ledger_routes.register(app, AppDeps())
    return TestClient(app)


def _sale_row_id(client) -> int:
    rows = client.get("/api/ledger/transactions").json()["rows"]
    return next(r["id"] for r in rows if r["kind"] == "sell")


def test_route_put_on_one_row_of_a_sale_edits_the_whole_sale(ledger_client) -> None:
    _two_lot_sale()
    row_id = _sale_row_id(ledger_client)
    res = ledger_client.put(f"/api/ledger/transactions/{row_id}", json={"price": 120})
    assert res.status_code == 200, res.text
    assert res.json()["scope"] == "group"
    assert _realized_total() == pytest.approx(250.0)
    assert len(_sale_rows()) == 2


def test_route_delete_on_one_row_of_a_sale_deletes_the_whole_sale(ledger_client) -> None:
    _two_lot_sale()
    row_id = _sale_row_id(ledger_client)
    res = ledger_client.delete(f"/api/ledger/transactions/{row_id}")
    assert res.status_code == 200, res.text
    assert res.json()["scope"] == "group"
    assert _sale_rows() == []


def test_route_scope_row_on_a_buy_still_edits_one_row(ledger_client) -> None:
    _two_lot_sale()
    rows = ledger_client.get("/api/ledger/transactions").json()["rows"]
    buy_id = next(r["id"] for r in rows if r["kind"] == "buy")
    res = ledger_client.put(f"/api/ledger/transactions/{buy_id}", json={"notes": "fixed", "scope": "row"})
    assert res.status_code == 200, res.text
    assert res.json()["scope"] == "row"


def test_route_rejects_an_unknown_scope(ledger_client) -> None:
    _two_lot_sale()
    row_id = _sale_row_id(ledger_client)
    res = ledger_client.put(f"/api/ledger/transactions/{row_id}", json={"price": 1, "scope": "all"})
    assert res.status_code == 400
    res = ledger_client.delete(f"/api/ledger/transactions/{row_id}?scope=all")
    assert res.status_code == 400


def test_route_group_edit_refusal_is_a_409_and_writes_nothing(ledger_client) -> None:
    _two_lot_sale()
    row_id = _sale_row_id(ledger_client)
    res = ledger_client.put(f"/api/ledger/transactions/{row_id}", json={"quantity": 99})
    assert res.status_code == 409
    assert len(_sale_rows()) == 2


# ---------------------------------------------------------------- paper book <-> ledger

@pytest.fixture()
def paper_client(monkeypatch):
    app = FastAPI()
    portfolio_routes.register(app, AppDeps())
    ledger_routes.register(app, AppDeps())
    return TestClient(app)


def _legacy_paper_position(symbol: str = "LEGA", quantity: float = 4.0, avg_cost: float = 10.0) -> None:
    """A paper position that was never journaled (the state before paper writes reached the ledger)."""
    book = PortfolioState()
    book.add_position(PortfolioPosition(
        instrument=Instrument(symbol=symbol, asset_class=AssetClass.EQUITY, currency="USD"),
        quantity=quantity, avg_cost=avg_cost, currency="USD", account="main", opened_at_known=False,
    ))


def _ledger_rows() -> list[dict]:
    con = _con()
    try:
        return L.list_entries(con)["rows"]
    finally:
        con.close()


def test_paper_add_writes_a_buy_row_to_the_ledger(paper_client) -> None:
    res = paper_client.post("/api/portfolio/positions", json={
        "symbol": "PAPA", "quantity": 5, "avg_cost": 10, "account": "main", "date": "2024-05-01",
    })
    assert res.status_code == 200, res.text
    booked = res.json()["ledger"]
    assert booked["booked"] is True and booked["row_id"]
    rows = _ledger_rows()
    assert [(r["kind"], r["symbol"], r["quantity"], r["source"]) for r in rows] == [("buy", "PAPA", 5.0, "paper")]


def test_paper_add_with_a_future_date_is_refused_and_the_paper_book_is_unchanged(paper_client) -> None:
    res = paper_client.post("/api/portfolio/positions", json={
        "symbol": "PAPA", "quantity": 5, "avg_cost": 10, "date": "2999-01-01",
    })
    assert res.status_code == 400
    assert PortfolioState().positions == []
    assert _ledger_rows() == []


def test_paper_close_books_the_sale_and_removes_the_paper_position(paper_client) -> None:
    paper_client.post("/api/portfolio/positions", json={
        "symbol": "PAPA", "quantity": 5, "avg_cost": 10, "date": "2024-05-01",
    })
    res = paper_client.post("/api/portfolio/positions/PAPA/close", json={"exit_price": 12, "dry_run": False})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["ledger"]["status"] == "booked"
    assert body["ledger"]["imported_quantity"] == pytest.approx(0.0)
    assert body["ledger"]["realized_pnl_delta"] == pytest.approx(10.0)
    assert PortfolioState().positions == []
    sales = [r for r in _ledger_rows() if r["kind"] in ("sell", "close")]
    assert len(sales) == 1 and sales[0]["source"] == "paper"
    assert sales[0]["realized_pnl"] == pytest.approx(10.0)


def test_paper_close_dry_run_previews_the_sale_and_writes_nothing(paper_client) -> None:
    paper_client.post("/api/portfolio/positions", json={
        "symbol": "PAPA", "quantity": 5, "avg_cost": 10, "date": "2024-05-01",
    })
    rows_before = len(_ledger_rows())
    res = paper_client.post("/api/portfolio/positions/PAPA/close", json={"exit_price": 12, "dry_run": True})
    assert res.status_code == 200, res.text
    assert res.json()["ledger"]["status"] == "ready"
    assert res.json()["ledger"]["impact"]["realized_pnl_delta"] == pytest.approx(10.0)
    assert len(_ledger_rows()) == rows_before
    assert len(PortfolioState().positions) == 1


def test_legacy_paper_position_is_imported_at_average_cost_when_it_is_closed(paper_client) -> None:
    _legacy_paper_position("LEGA", 4.0, 10.0)
    dry = paper_client.post("/api/portfolio/positions/LEGA/close", json={"exit_price": 12, "dry_run": True})
    assert dry.json()["ledger"]["status"] == "needs_import"
    assert dry.json()["ledger"]["import_quantity"] == pytest.approx(4.0)
    assert _ledger_rows() == []

    res = paper_client.post("/api/portfolio/positions/LEGA/close", json={"exit_price": 12, "dry_run": False})
    assert res.status_code == 200, res.text
    assert res.json()["ledger"]["imported_quantity"] == pytest.approx(4.0)
    kinds = sorted(r["kind"] for r in _ledger_rows())
    assert kinds == ["buy", "close"]
    buy = next(r for r in _ledger_rows() if r["kind"] == "buy")
    assert buy["price"] == pytest.approx(10.0)
    assert "imported from the paper book" in buy["notes"]
    sale = next(r for r in _ledger_rows() if r["kind"] in ("sell", "close"))
    assert sale["realized_pnl"] == pytest.approx(8.0)


def test_paper_gap_lists_unjournaled_positions_and_sync_is_idempotent(paper_client) -> None:
    _legacy_paper_position("LEGA", 3.0, 7.5)
    gap = paper_client.get("/api/ledger/paper-gap").json()
    assert gap["total"] == 1
    row = gap["rows"][0]
    assert row["symbol"] == "LEGA"
    assert row["missing_quantity"] == pytest.approx(3.0)
    assert row["ledger_quantity"] == pytest.approx(0.0)

    dry = paper_client.post("/api/ledger/paper-sync", json={"dry_run": True}).json()
    assert dry["total"] == 1 and dry["dry_run"] is True
    assert _ledger_rows() == []

    synced = paper_client.post("/api/ledger/paper-sync", json={}).json()
    assert synced["total"] == 1
    assert synced["imported"][0]["avg_cost"] == pytest.approx(7.5)
    assert paper_client.get("/api/ledger/paper-gap").json()["total"] == 0
    again = paper_client.post("/api/ledger/paper-sync", json={}).json()
    assert again["total"] == 0
    assert len(_ledger_rows()) == 1


def test_paper_book_routes_fail_loudly_when_the_book_is_degraded(paper_client, tmp_path) -> None:
    (tmp_path / "runtime").mkdir(parents=True, exist_ok=True)
    (tmp_path / "runtime" / "portfolio.json").write_text("{not json", encoding="utf-8")
    res = paper_client.post("/api/ledger/paper-sync", json={})
    assert res.status_code == 503
    assert _ledger_rows() == []
