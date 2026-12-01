"""Manual ledger journal (portfo01): buy, sell, close, split, edit, delete, dividends, income.

Offline: the tax-lot ledger is a temporary SQLite file and every provider call is
replaced by a fake. No network is used.
"""

from __future__ import annotations

import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

import pytest  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from showme.engine.services import ledger as L  # noqa: E402
from showme.engine.services import ledger_income as LI  # noqa: E402
from showme.engine.services import tax_lots  # noqa: E402
from showme.server_routes import AppDeps  # noqa: E402
from showme.server_routes import ledger as ledger_routes  # noqa: E402


@pytest.fixture(autouse=True)
def _ledger(monkeypatch, tmp_path):
    monkeypatch.setattr(tax_lots, "_db_file", lambda: tmp_path / "tax_lots.sqlite")
    # Journal writes now re-project the paper book (runtime/portfolio.json); keep it out of the real runtime.
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    yield


def _con():
    return tax_lots._db()


def _day(text: str) -> int:
    return L.parse_trade_date(text, name="date")


def _buy(con, symbol="PTEST", qty=10, price=100.0, day="2024-01-15", **kw):
    return L.record_buy(con, symbol=symbol, quantity=qty, price=price, ts=_day(day), **kw)


def _sell(con, symbol="PTEST", qty=4, price=120.0, day="2025-03-03", **kw):
    return L.record_sell(con, symbol=symbol, quantity=qty, price=price, ts=_day(day), **kw)


def _open_qty(symbol="PTEST") -> float:
    return sum(r["remaining"] for r in tax_lots.list_open_lots(symbol=symbol))


# ---------------------------------------------------------------- buy, sell, close, split

def test_buy_writes_one_journal_row_and_opens_a_lot() -> None:
    con = _con()
    res = _buy(con)
    rows = L.load_rows(con)
    assert [r["kind"] for r in rows] == ["buy"]
    assert rows[0]["source"] == "manual"
    assert res["lot_id"] == rows[0]["lot_id"]
    assert _open_qty() == pytest.approx(10.0)


def test_sell_consumes_lots_in_fifo_order_and_records_realized_pnl() -> None:
    con = _con()
    first = _buy(con, qty=10, price=100.0, day="2024-01-15")["lot_id"]
    second = _buy(con, qty=10, price=110.0, day="2024-06-01")["lot_id"]
    res = _sell(con, qty=12, price=120.0, day="2025-03-03")
    consumed = {c["lot_id"]: c["qty"] for c in res["consumed"]}
    assert consumed == {first: pytest.approx(10.0), second: pytest.approx(2.0)}
    assert res["qty_short"] == pytest.approx(0.0)
    pnl = sum(c["pnl"] for c in res["consumed"])
    assert pnl == pytest.approx(10 * 20 + 2 * 10)
    assert _open_qty() == pytest.approx(8.0)


def test_sell_larger_than_the_open_quantity_is_refused_and_nothing_is_written() -> None:
    con = _con()
    _buy(con, qty=5)
    with pytest.raises(L.LedgerError) as caught:
        _sell(con, qty=6)
    assert caught.value.status == 409
    assert len(L.load_rows(con)) == 1
    assert _open_qty() == pytest.approx(5.0)


def test_sell_dated_before_the_lot_is_refused() -> None:
    con = _con()
    _buy(con, qty=5, day="2024-06-01")
    with pytest.raises(L.LedgerError):
        _sell(con, qty=1, day="2024-01-01")
    assert len(L.load_rows(con)) == 1


def test_close_sells_every_open_unit_of_the_symbol() -> None:
    con = _con()
    _buy(con, qty=4, day="2024-01-15")
    _buy(con, qty=6, day="2024-02-15")
    res = L.record_close(con, symbol="PTEST", price=130.0, ts=_day("2025-01-10"))
    assert res["qty_requested"] == pytest.approx(10.0)
    assert _open_qty() == pytest.approx(0.0)
    assert {r["kind"] for r in L.load_rows(con) if r["kind"] != "buy"} == {"close"}


def test_close_with_nothing_open_is_refused() -> None:
    con = _con()
    with pytest.raises(L.LedgerError) as caught:
        L.record_close(con, symbol="PTEST", price=10.0, ts=_day("2025-01-10"))
    assert caught.value.status == 409


def test_split_doubles_units_and_halves_cost_and_sales_use_the_new_units() -> None:
    con = _con()
    _buy(con, qty=10, price=100.0, day="2024-01-15")
    L.record_split(con, symbol="PTEST", ratio=2, ts=_day("2024-06-01"))
    lot = tax_lots.list_open_lots(symbol="PTEST")[0]
    assert lot["quantity"] == pytest.approx(20.0)
    assert lot["price"] == pytest.approx(50.0)
    res = _sell(con, qty=5, price=60.0, day="2025-02-01")
    assert res["consumed"][0]["lot_price"] == pytest.approx(50.0)
    assert _open_qty() == pytest.approx(15.0)


def test_split_ratio_must_be_positive_and_not_one() -> None:
    con = _con()
    for bad in (0, -2, 1, "x"):
        with pytest.raises(L.LedgerError):
            L.record_split(con, symbol="PTEST", ratio=bad, ts=_day("2024-06-01"))


def test_dry_run_returns_the_lot_impact_without_writing() -> None:
    con = _con()
    _buy(con, qty=10, price=100.0, day="2024-01-15")
    res = _sell(con, qty=4, price=120.0, day="2025-03-03", dry_run=True)
    assert res["dry_run"] is True
    assert res["impact"]["realized_pnl_delta"] == pytest.approx(80.0)
    assert res["impact"]["symbols"]["PTEST"]["before"]["open_quantity"] == pytest.approx(10.0)
    assert res["impact"]["symbols"]["PTEST"]["after"]["open_quantity"] == pytest.approx(6.0)
    assert len(L.load_rows(con)) == 1
    assert _open_qty() == pytest.approx(10.0)


# ---------------------------------------------------------------- validation

@pytest.mark.parametrize("quantity", [0, -1, "abc", None, float("nan")])
def test_quantity_must_be_a_positive_finite_number(quantity) -> None:
    with pytest.raises(L.LedgerError) as caught:
        L.record_buy(_con(), symbol="PTEST", quantity=quantity, price=1, ts=_day("2024-01-02"))
    assert caught.value.field == "quantity"


def test_price_may_be_zero_but_not_negative() -> None:
    con = _con()
    L.record_buy(con, symbol="PTEST", quantity=1, price=0, ts=_day("2024-01-02"))
    with pytest.raises(L.LedgerError) as caught:
        L.record_buy(con, symbol="PTEST", quantity=1, price=-0.5, ts=_day("2024-01-02"))
    assert caught.value.field == "price"


@pytest.mark.parametrize("value", [None, "", "2024-13-01", "last spring", "2024/01/01"])
def test_trade_date_is_required_and_must_be_an_iso_date(value) -> None:
    with pytest.raises(L.LedgerError) as caught:
        L.parse_trade_date(value)
    assert caught.value.field == "date"


def test_trade_date_cannot_be_in_the_future() -> None:
    future = (datetime.now(timezone.utc).date() + timedelta(days=3)).isoformat()
    with pytest.raises(L.LedgerError):
        L.parse_trade_date(future)


def test_notes_are_capped_at_280_characters() -> None:
    with pytest.raises(L.LedgerError) as caught:
        L.record_buy(_con(), symbol="PTEST", quantity=1, price=1, ts=_day("2024-01-02"), notes="x" * 281)
    assert caught.value.field == "notes"


# ---------------------------------------------------------------- edit and delete

def test_edit_a_buy_price_reprices_the_lot_and_the_later_sale_pnl() -> None:
    con = _con()
    buy = _buy(con, qty=10, price=100.0, day="2024-01-15")
    _sell(con, qty=4, price=120.0, day="2025-03-03")
    before = L.list_entries(con, symbol="PTEST")["rows"]
    assert any(e["realized_pnl"] == pytest.approx(80.0) for e in before if e["kind"] == "sell")
    L.update_row(con, next(r["id"] for r in L.load_rows(con) if r["lot_id"] == buy["lot_id"]),
                 {"price": 110.0})
    assert tax_lots.list_open_lots(symbol="PTEST")[0]["price"] == pytest.approx(110.0)
    sale = [e for e in L.list_entries(con, symbol="PTEST")["rows"] if e["kind"] == "sell"][0]
    assert sale["realized_pnl"] == pytest.approx(40.0)


def test_edit_that_would_orphan_a_later_sale_is_refused() -> None:
    con = _con()
    buy = _buy(con, qty=10, price=100.0, day="2024-01-15")
    _sell(con, qty=8, price=120.0, day="2025-03-03")
    buy_id = next(r["id"] for r in L.load_rows(con) if r["lot_id"] == buy["lot_id"])
    with pytest.raises(L.LedgerError) as caught:
        L.update_row(con, buy_id, {"quantity": 5})
    assert caught.value.status == 409
    assert tax_lots.list_open_lots(symbol="PTEST")[0]["quantity"] == pytest.approx(10.0)


def test_edit_refuses_fields_that_do_not_apply_to_the_row_kind() -> None:
    con = _con()
    _buy(con)
    _sell(con, qty=1, price=10.0, day="2025-03-03")
    sell_id = next(r["id"] for r in L.load_rows(con) if r["kind"] == "sell")
    with pytest.raises(L.LedgerError) as caught:
        L.update_row(con, sell_id, {"account": "other"})
    assert caught.value.field == "account"


def test_delete_a_buy_that_still_has_sales_is_refused() -> None:
    con = _con()
    buy = _buy(con, qty=10, price=100.0)
    _sell(con, qty=2, price=120.0, day="2025-03-03")
    buy_id = next(r["id"] for r in L.load_rows(con) if r["lot_id"] == buy["lot_id"])
    with pytest.raises(L.LedgerError) as caught:
        L.delete_row(con, buy_id)
    assert caught.value.status == 409
    assert len(L.load_rows(con)) == 2


def test_delete_a_sale_restores_the_open_quantity() -> None:
    con = _con()
    _buy(con, qty=10, price=100.0)
    _sell(con, qty=4, price=120.0, day="2025-03-03")
    sell_id = next(r["id"] for r in L.load_rows(con) if r["kind"] == "sell")
    L.delete_row(con, sell_id)
    assert _open_qty() == pytest.approx(10.0)
    assert L.list_entries(con)["rows"][0]["kind"] == "buy"


def test_delete_unknown_row_is_404() -> None:
    with pytest.raises(L.LedgerError) as caught:
        L.delete_row(_con(), 9999)
    assert caught.value.status == 404


# ---------------------------------------------------------------- legacy backfill

def test_legacy_lot_and_realized_rows_are_backfilled_into_the_journal(tmp_path) -> None:
    db = tmp_path / "tax_lots.sqlite"
    raw = sqlite3.connect(str(db))
    raw.execute("""CREATE TABLE lots (lot_id TEXT PRIMARY KEY, symbol TEXT NOT NULL, quantity REAL NOT NULL,
                   price REAL NOT NULL, opened_at INTEGER NOT NULL, account TEXT DEFAULT 'main',
                   closed_qty REAL DEFAULT 0)""")
    raw.execute("""CREATE TABLE realized (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,
                   symbol TEXT NOT NULL, sold_lot TEXT NOT NULL, qty REAL NOT NULL, sale_price REAL NOT NULL,
                   cost_basis REAL NOT NULL, realized_pnl REAL NOT NULL, holding_days INTEGER NOT NULL,
                   term TEXT NOT NULL)""")
    opened = _day("2024-01-15")
    sold = _day("2025-03-03")
    raw.execute("INSERT INTO lots VALUES ('legacylot', 'PTEST', 10, 100, ?, 'main', 4)", [opened])
    raw.execute("INSERT INTO realized(ts, symbol, sold_lot, qty, sale_price, cost_basis, realized_pnl, "
                "holding_days, term) VALUES (?, 'PTEST', 'legacylot', 4, 120, 400, 80, ?, 'long')",
                [sold, (sold - opened) // 86400])
    raw.commit()
    raw.close()
    con = _con()
    rows = L.load_rows(con)
    assert [r["source"] for r in rows] == ["legacy", "legacy"]
    assert tax_lots.list_open_lots(symbol="PTEST")[0]["closed_qty"] == pytest.approx(4.0)
    summary = tax_lots.realized_summary()
    assert summary["long"]["n"] == 1
    assert summary["total_pnl"] == pytest.approx(80.0)
    assert len(L.load_rows(con)) == 2  # the backfill runs once


# ---------------------------------------------------------------- dividends

def test_manual_dividend_defaults_shares_to_the_ledger_position() -> None:
    con = _con()
    _buy(con, qty=10, price=100.0, day="2024-01-15")
    row = L.add_manual_dividend(con, symbol="PTEST", ex_date="2025-02-10", amount_per_share=0.5)
    assert row["source"] == "manual"
    assert row["shares"] is None
    state = L.replay(L.load_rows(con))
    assert L.held_at(state, "PTEST", L.parse_trade_date("2025-02-10", allow_future=True)) == pytest.approx(10.0)


def test_manual_dividend_on_the_same_ex_date_is_refused_and_delete_is_manual_only() -> None:
    con = _con()
    _buy(con)
    row = L.add_manual_dividend(con, symbol="PTEST", ex_date="2025-02-10", amount_per_share=0.5, shares=3)
    with pytest.raises(L.LedgerError) as caught:
        L.add_manual_dividend(con, symbol="PTEST", ex_date="2025-02-10", amount_per_share=0.6)
    assert caught.value.status == 409
    L.cache_provider_dividends(con, "PTEST", [{"date": "2025-05-10", "amount": 0.4}], 1_700_000_000)
    provider_row = L.list_dividends(con, source="yfinance")[0]
    with pytest.raises(L.LedgerError):
        L.delete_manual_dividend(con, provider_row["id"])
    L.delete_manual_dividend(con, row["id"])
    assert [d["source"] for d in L.list_dividends(con)] == ["yfinance"]


def test_dividend_amount_and_date_are_validated() -> None:
    con = _con()
    with pytest.raises(L.LedgerError):
        L.add_manual_dividend(con, symbol="PTEST", ex_date="2025-02-10", amount_per_share=0)
    with pytest.raises(L.LedgerError):
        L.add_manual_dividend(con, symbol="PTEST", ex_date="not a date", amount_per_share=1)


# ---------------------------------------------------------------- income

def _state_with(symbol="PTEST", qty=10, price=100.0, day="2024-01-15"):
    con = _con()
    _buy(con, symbol=symbol, qty=qty, price=price, day=day)
    return con, L.replay(L.load_rows(con))


def _days_ago(n: int) -> str:
    return (datetime.now(timezone.utc).date() - timedelta(days=n)).isoformat()


def test_income_uses_units_held_on_each_ex_date_not_todays_shares() -> None:
    con, _ = _state_with(qty=10, day="2024-01-15")
    early = _days_ago(200)
    _sell(con, qty=6, price=150.0, day=_days_ago(100))
    state = L.replay(L.load_rows(con))
    provider = {"PTEST": {"status": "live", "rows": [{"date": early, "amount": 1.0}], "reason": None}}
    report = LI.build_income(now=datetime.now(timezone.utc), state=state, manual_rows=[], provider=provider,
                             quotes={"PTEST": 140.0})
    assert report["income_ttm"] == pytest.approx(10.0)  # 10 units held on the ex-date, not the 4 left today
    assert report["complete"] is True
    assert report["yield_on_cost_pct"] == pytest.approx(10.0 / 400 * 100)  # 4 units left x 100 cost = 400
    assert report["yield_on_market_pct"] == pytest.approx(10.0 / (4 * 140.0) * 100)


def test_manual_row_replaces_provider_history_for_the_same_ex_date() -> None:
    con, _ = _state_with(qty=10, day="2024-01-15")
    day = _days_ago(50)
    manual = [{"symbol": "PTEST", "ex_date": day, "amount_per_share": 0.75, "shares": 4, "source": "manual"}]
    state = L.replay(L.load_rows(con))
    provider = {"PTEST": {"status": "live", "rows": [{"date": day, "amount": 0.5}], "reason": None}}
    report = LI.build_income(now=datetime.now(timezone.utc), state=state, manual_rows=manual, provider=provider,
                             quotes={})
    assert report["income_ttm"] == pytest.approx(0.75 * 4)
    assert [e["source"] for e in report["events"]] == ["manual"]
    assert report["yield_on_market_pct"] is None


def test_unavailable_history_makes_the_total_partial_and_never_zero() -> None:
    con, _ = _state_with(qty=10, day="2024-01-15")
    state = L.replay(L.load_rows(con))
    provider = {"PTEST": {"status": "unavailable", "rows": [], "reason": "yfinance down"}}
    report = LI.build_income(now=datetime.now(timezone.utc), state=state, manual_rows=[], provider=provider,
                             quotes={})
    assert report["income_ttm"] is None
    assert report["complete"] is False
    assert report["missing_symbols"] == ["PTEST"]
    assert report["yield_on_cost_pct"] is None


def test_cached_history_is_used_and_flagged_stale() -> None:
    con, _ = _state_with(qty=10, day="2024-01-15")
    state = L.replay(L.load_rows(con))
    day = _days_ago(30)
    provider = {"PTEST": {"status": "cached", "rows": [{"date": day, "amount": 0.5}],
                          "fetched_at": 1_700_000_000, "reason": "down"}}
    report = LI.build_income(now=datetime.now(timezone.utc), state=state, manual_rows=[], provider=provider,
                             quotes={})
    assert report["income_ttm"] == pytest.approx(5.0)
    assert report["stale_symbols"] == ["PTEST"]
    assert report["events"][0]["source"] == "cached"


def test_monthly_series_covers_twelve_months_and_empty_months_are_real_zeros() -> None:
    con, _ = _state_with(qty=10, day="2024-01-15")
    state = L.replay(L.load_rows(con))
    provider = {"PTEST": {"status": "live", "rows": [], "reason": None}}
    report = LI.build_income(now=datetime.now(timezone.utc), state=state, manual_rows=[], provider=provider,
                             quotes={})
    assert len(report["monthly"]) == 12
    assert all(m["income"] == 0.0 for m in report["monthly"])
    assert report["income_ttm"] == pytest.approx(0.0)


def test_empty_book_reports_no_income_instead_of_zero() -> None:
    report = LI.build_income(now=datetime.now(timezone.utc), state=L.Replay(), manual_rows=[], provider={},
                             quotes={})
    assert report["income_ttm"] is None
    assert report["complete"] is False
    assert "no ledger positions" in report["reason"]


def test_rows_from_events_keeps_positive_dated_amounts_only() -> None:
    events = {"dividends": {
        1: {"date": "2025-01-10", "amount": 0.25},
        2: {"date": "2025-04-10", "amount": 0.0},
        3: {"date": "bad", "amount": 0.3},
        4: {"date": "2025-07-10", "amount": "x"},
    }}
    assert ledger_routes.rows_from_events(events) == [{"date": "2025-01-10", "amount": 0.25}]
    assert ledger_routes.rows_from_events({}) == []


# ---------------------------------------------------------------- HTTP surface

@pytest.fixture()
def client(monkeypatch):
    async def no_history(symbol):
        return {"status": "unavailable", "rows": [], "fetched_at": None, "reason": "offline test"}

    async def no_quote(symbol):
        return None

    monkeypatch.setattr(ledger_routes, "fetch_history", no_history)
    monkeypatch.setattr(ledger_routes, "fetch_quote", no_quote)
    app = FastAPI()
    ledger_routes.register(app, AppDeps())
    return TestClient(app)


def test_post_buy_then_sell_via_routes_and_list(client) -> None:
    res = client.post("/api/ledger/transactions", json={"kind": "buy", "symbol": "ptest", "quantity": 10,
                                                        "price": 100, "date": "2024-01-15"})
    assert res.status_code == 200, res.text
    assert res.json()["rows"][0]["symbol"] == "PTEST"
    res = client.post("/api/ledger/transactions", json={"kind": "sell", "symbol": "PTEST", "quantity": 4,
                                                        "price": 120, "date": "2025-03-03"})
    assert res.status_code == 200, res.text
    assert res.json()["qty_filled"] == pytest.approx(4.0)
    listing = client.get("/api/ledger/transactions").json()
    assert listing["total"] == 2
    assert {row["kind"] for row in listing["rows"]} == {"buy", "sell"}


def test_route_validation_returns_400_and_conflicts_return_409(client) -> None:
    bad = client.post("/api/ledger/transactions", json={"kind": "buy", "symbol": "PTEST", "quantity": 0,
                                                        "price": 1, "date": "2024-01-15"})
    assert bad.status_code == 400
    missing_date = client.post("/api/ledger/transactions", json={"kind": "buy", "symbol": "PTEST",
                                                                 "quantity": 1, "price": 1})
    assert missing_date.status_code == 400
    unknown = client.post("/api/ledger/transactions", json={"kind": "transfer", "symbol": "PTEST"})
    assert unknown.status_code == 400
    client.post("/api/ledger/transactions", json={"kind": "buy", "symbol": "PTEST", "quantity": 2,
                                                  "price": 1, "date": "2024-01-15"})
    over = client.post("/api/ledger/transactions", json={"kind": "sell", "symbol": "PTEST", "quantity": 5,
                                                         "price": 1, "date": "2025-01-15"})
    assert over.status_code == 409
    assert "short" in over.json()["detail"]


def test_route_dry_run_does_not_write(client) -> None:
    client.post("/api/ledger/transactions", json={"kind": "buy", "symbol": "PTEST", "quantity": 10,
                                                  "price": 100, "date": "2024-01-15"})
    res = client.post("/api/ledger/transactions", json={"kind": "close", "symbol": "PTEST", "price": 130,
                                                        "date": "2025-01-15", "dry_run": True})
    assert res.status_code == 200
    body = res.json()
    assert body["dry_run"] is True
    assert body["impact"]["realized_pnl_delta"] == pytest.approx(300.0)
    assert client.get("/api/ledger/transactions").json()["total"] == 1


def test_route_put_and_delete_a_row(client) -> None:
    client.post("/api/ledger/transactions", json={"kind": "buy", "symbol": "PTEST", "quantity": 10,
                                                  "price": 100, "date": "2024-01-15"})
    buy_id = client.get("/api/ledger/transactions").json()["rows"][0]["id"]
    put = client.put(f"/api/ledger/transactions/{buy_id}", json={"quantity": 12, "notes": "fixed lot"})
    assert put.status_code == 200, put.text
    listing = client.get("/api/ledger/transactions").json()["rows"]
    assert listing[0]["quantity"] == pytest.approx(12.0)
    assert listing[0]["notes"] == "fixed lot"
    assert client.put(f"/api/ledger/transactions/{buy_id}", json={"quantity": -1}).status_code == 400
    assert client.put("/api/ledger/transactions/424242", json={"quantity": 1}).status_code == 404
    assert client.delete(f"/api/ledger/transactions/{buy_id}").status_code == 200
    assert client.get("/api/ledger/transactions").json()["total"] == 0


def test_route_dividend_post_list_and_income(client, monkeypatch) -> None:
    client.post("/api/ledger/transactions", json={"kind": "buy", "symbol": "PTEST", "quantity": 10,
                                                  "price": 100, "date": "2024-01-15"})
    ex = _days_ago(60)
    res = client.post("/api/ledger/dividends", json={"symbol": "PTEST", "ex_date": ex,
                                                     "amount_per_share": 0.5})
    assert res.status_code == 200, res.text
    assert res.json()["row"]["source"] == "manual"
    assert client.get("/api/ledger/dividends").json()["total"] == 1

    async def history(symbol):
        return {"status": "live", "rows": [{"date": _days_ago(20), "amount": 0.25}], "fetched_at": None,
                "reason": None}

    async def quote(symbol):
        return 150.0

    monkeypatch.setattr(ledger_routes, "fetch_history", history)
    monkeypatch.setattr(ledger_routes, "fetch_quote", quote)
    report = client.get("/api/ledger/income").json()
    assert report["income_ttm"] == pytest.approx(0.5 * 10 + 0.25 * 10)
    assert report["yield_on_market_pct"] == pytest.approx(7.5 / (10 * 150.0) * 100)
    assert report["complete"] is True
    assert report["sources"] == ["local_tax_lot_ledger", "manual", "yfinance"]

    # Provider history is cached: a later outage still answers with the saved rows, flagged as cached.
    async def down(symbol):
        return {"status": "unavailable", "rows": [], "fetched_at": None, "reason": "yfinance down"}

    monkeypatch.setattr(ledger_routes, "fetch_history", down)
    cached = client.get("/api/ledger/income").json()
    assert cached["stale_symbols"] == ["PTEST"]
    assert cached["income_ttm"] == pytest.approx(0.5 * 10 + 0.25 * 10)


def test_route_delete_dividend_refuses_provider_rows(client) -> None:
    client.post("/api/ledger/transactions", json={"kind": "buy", "symbol": "PTEST", "quantity": 1,
                                                  "price": 1, "date": "2024-01-15"})
    client.post("/api/ledger/dividends", json={"symbol": "PTEST", "ex_date": "2025-01-10",
                                               "amount_per_share": 0.1})
    manual_id = client.get("/api/ledger/dividends").json()["rows"][0]["id"]
    assert client.delete(f"/api/ledger/dividends/{manual_id}").status_code == 200
    con = _con()
    L.cache_provider_dividends(con, "PTEST", [{"date": "2025-02-10", "amount": 0.2}], 1)
    # The default list is the manual rows the pane edits; provider rows need an explicit source.
    provider_id = client.get("/api/ledger/dividends?source=yfinance").json()["rows"][0]["id"]
    assert client.delete(f"/api/ledger/dividends/{provider_id}").status_code == 409


def test_route_income_is_a_409_when_the_journal_is_inconsistent(client) -> None:
    con = _con()
    con.execute("INSERT INTO ledger_txns(kind, ts, symbol, lot_id, quantity, price, source, created_at) "
                "VALUES ('sell', ?, 'PTEST', 'ghost', 1, 1, 'manual', 1)", [_day("2025-01-10")])
    con.commit()
    res = client.get("/api/ledger/income")
    assert res.status_code == 409
