"""portfo01 review fixes: split-restated provider income, dividend list scope, paper-book bridge.

Offline: the tax-lot ledger and the paper book live in a temporary directory and no
provider is called.
"""

from __future__ import annotations

import sys
from datetime import datetime, timezone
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
from showme.engine.services import ledger_income as LI  # noqa: E402
from showme.engine.services import tax_lots  # noqa: E402
from showme.server_routes import AppDeps  # noqa: E402
from showme.server_routes import ledger as ledger_routes  # noqa: E402
from showme.server_routes import portfolio as portfolio_routes  # noqa: E402

NOW = datetime(2024, 12, 31, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def _isolated(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setattr(tax_lots, "_db_file", lambda: tmp_path / "tax_lots.sqlite")
    yield


def _con():
    return tax_lots._db()


def _day(text: str) -> int:
    return L.parse_trade_date(text, name="date")


def _offline(monkeypatch) -> None:
    async def no_history(symbol):
        return {"status": "unavailable", "rows": [], "fetched_at": None, "reason": "offline test"}

    async def no_quote(symbol):
        return None

    monkeypatch.setattr(ledger_routes, "fetch_history", no_history)
    monkeypatch.setattr(ledger_routes, "fetch_quote", no_quote)


@pytest.fixture()
def client(monkeypatch):
    _offline(monkeypatch)
    app = FastAPI()
    ledger_routes.register(app, AppDeps())
    return TestClient(app)


@pytest.fixture()
def paper_client(monkeypatch):
    _offline(monkeypatch)
    app = FastAPI()
    portfolio_routes.register(app, AppDeps())
    ledger_routes.register(app, AppDeps())
    return TestClient(app)


def _paper_position(symbol: str, quantity: float, avg_cost: float) -> None:
    book = PortfolioState()
    book.add_position(PortfolioPosition(
        instrument=Instrument(symbol=symbol, asset_class=AssetClass.EQUITY, currency="USD"),
        quantity=quantity, avg_cost=avg_cost, currency="USD", account="main", opened_at_known=False,
    ))


def _open_qty(symbol: str) -> float:
    con = _con()
    try:
        return float(L.open_quantity(L.replay(L.load_rows(con)), symbol))
    finally:
        con.close()


# ---------------------------------------------------------------- split-restated provider income

def _bought_then_split() -> L.Replay:
    con = _con()
    L.record_buy(con, symbol="SPLT", quantity=10, price=100.0, ts=_day("2024-01-15"))
    L.record_split(con, symbol="SPLT", ratio=2, ts=_day("2024-06-01"))
    state = L.replay(L.load_rows(con))
    con.close()
    return state


def test_provider_amount_is_restated_for_a_later_split() -> None:
    # Provider history is split-adjusted to the post-split share basis, so 0.50 per
    # post-split share on 2024-03-01 is 0.50 x 20 shares, when the book held 10 pre-split.
    state = _bought_then_split()
    provider = {"SPLT": {"status": "live", "rows": [{"date": "2024-03-01", "amount": 0.5}], "reason": None}}
    report = LI.build_income(now=NOW, state=state, manual_rows=[], provider=provider, quotes={})
    assert report["income_ttm"] == pytest.approx(10.0)
    assert report["events"][0]["shares"] == pytest.approx(20.0)


def test_manual_dividend_is_not_restated_because_it_is_entered_as_seen() -> None:
    state = _bought_then_split()
    manual = [{"symbol": "SPLT", "ex_date": "2024-03-01", "amount_per_share": 0.5, "shares": None,
               "source": "manual"}]
    report = LI.build_income(now=NOW, state=state, manual_rows=manual, provider={}, quotes={})
    assert report["income_ttm"] is None  # provider history is missing, so the total is not claimed
    report_ok = LI.build_income(
        now=NOW, state=state, manual_rows=manual,
        provider={"SPLT": {"status": "live", "rows": [], "reason": None}}, quotes={},
    )
    assert report_ok["income_ttm"] == pytest.approx(5.0)


# ---------------------------------------------------------------- dividend list scope

def test_dividend_list_defaults_to_the_manual_rows_the_pane_edits(client) -> None:
    client.post("/api/ledger/transactions", json={"kind": "buy", "symbol": "DLST", "quantity": 10,
                                                  "price": 100, "date": "2024-01-15"})
    res = client.post("/api/ledger/dividends", json={"symbol": "DLST", "ex_date": "2024-03-01",
                                                     "amount_per_share": 0.5})
    assert res.status_code == 200, res.text
    con = _con()
    L.cache_provider_dividends(con, "DLST", [{"date": "2024-06-01", "amount": 0.4}], 1700000000)
    con.close()

    default = client.get("/api/ledger/dividends").json()
    assert default["total"] == 1
    assert {r["source"] for r in default["rows"]} == {"manual"}
    assert client.get("/api/ledger/dividends?source=yfinance").json()["total"] == 1
    assert client.get("/api/ledger/dividends?source=all").json()["total"] == 2
    assert client.get("/api/ledger/dividends?source=bogus").status_code == 400


# ---------------------------------------------------------------- paper book bridge

def test_paper_close_sells_only_the_paper_quantity_and_keeps_extra_journal_units(paper_client) -> None:
    con = _con()
    L.record_buy(con, symbol="PKEP", quantity=10, price=50.0, ts=_day("2024-01-15"))
    con.close()
    _paper_position("PKEP", 4.0, 50.0)
    res = paper_client.post("/api/portfolio/positions/PKEP/close", json={"exit_price": 60, "dry_run": False})
    assert res.status_code == 200, res.text
    assert res.json()["ledger"]["status"] == "booked"
    assert _open_qty("PKEP") == pytest.approx(6.0)


def test_paper_close_dry_run_previews_the_paper_quantity_only(paper_client) -> None:
    con = _con()
    L.record_buy(con, symbol="PKDR", quantity=10, price=50.0, ts=_day("2024-01-15"))
    con.close()
    _paper_position("PKDR", 4.0, 50.0)
    res = paper_client.post("/api/portfolio/positions/PKDR/close", json={"exit_price": 60, "dry_run": True})
    ledger = res.json()["ledger"]
    assert ledger["status"] == "ready"
    assert ledger["impact"]["symbols"]["PKDR"]["after"]["open_quantity"] == pytest.approx(6.0)
    assert _open_qty("PKDR") == pytest.approx(10.0)


def test_paper_add_rollback_keeps_a_same_symbol_position_already_in_the_book(paper_client, monkeypatch) -> None:
    _paper_position("RBAK", 4.0, 10.0)

    def fail_real_write(con, symbol, quantity, avg_cost, ts, account, notes, *, dry_run):
        if dry_run:
            return {"lot_id": None, "added": [], "impact": None}
        raise L.LedgerError("simulated write failure", status=409)

    monkeypatch.setattr(portfolio_routes, "_record_buy", fail_real_write)
    res = paper_client.post("/api/portfolio/positions", json={"symbol": "RBAK", "quantity": 2, "avg_cost": 12})
    assert res.status_code == 409
    book = PortfolioState()
    assert [p.quantity for p in book.positions if p.instrument.symbol == "RBAK"] == [4.0]


def test_paper_gap_reports_the_journal_quantity_when_it_holds_more(paper_client) -> None:
    con = _con()
    L.record_buy(con, symbol="PGAP", quantity=10, price=50.0, ts=_day("2024-01-15"))
    con.close()
    _paper_position("PGAP", 4.0, 50.0)
    _paper_position("PMIS", 3.0, 20.0)
    rows = {r["symbol"]: r for r in paper_client.get("/api/ledger/paper-gap").json()["rows"]}
    assert "PGAP" not in rows
    assert rows["PMIS"]["missing_quantity"] == pytest.approx(3.0)
    assert rows["PMIS"]["ledger_quantity"] == pytest.approx(0.0)
