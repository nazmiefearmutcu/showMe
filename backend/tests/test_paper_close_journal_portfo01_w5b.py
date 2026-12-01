"""portfo01 wave 5 (round 2): paper add and close write the book only through the journal projection.

Offline: the journal, the paper book and the runtime home live in a temporary directory.
The opt-in legacy TBV3 mirror is exercised from a fake state.json; no provider is called.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

import pytest  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from showme.engine.portfolio.state import PortfolioState  # noqa: E402
from showme.engine.services import ledger as L  # noqa: E402
from showme.engine.services import tax_lots  # noqa: E402
from showme.server_routes import AppDeps  # noqa: E402
from showme.server_routes import ledger as ledger_routes  # noqa: E402
from showme.server_routes import portfolio as portfolio_routes  # noqa: E402


@pytest.fixture(autouse=True)
def _isolated(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setattr(tax_lots, "_db_file", lambda: tmp_path / "tax_lots.sqlite")
    monkeypatch.delenv("SHOWME_IMPORT_LEGACY_TBV3", raising=False)
    yield


@pytest.fixture()
def client():
    app = FastAPI()
    portfolio_routes.register(app, AppDeps())
    ledger_routes.register(app, AppDeps())
    return TestClient(app)


def _open_quantity(symbol: str) -> float:
    con = tax_lots._db()
    try:
        return float(L.open_quantity(L.replay(L.load_rows(con)), symbol))
    finally:
        con.close()


def _legacy_state(tmp_path: Path, symbol: str, quantity: float, entry: float) -> None:
    runtime = tmp_path / "runtime"
    runtime.mkdir(parents=True, exist_ok=True)
    (runtime / "state.json").write_text(json.dumps({"positions": {symbol: {
        "symbol": symbol, "entry_price": entry, "quantity": quantity,
        "open_time": "2026-04-27T15:44:27+00:00", "current_signal": "NEUTRAL",
    }}}))


def test_paper_add_writes_the_journal_and_the_book_is_projected(client) -> None:
    res = client.post("/api/portfolio/positions", json={"symbol": "NEWCO", "quantity": 2, "avg_cost": 5})
    assert res.status_code == 200, res.text
    assert [p.instrument.symbol for p in PortfolioState().positions] == ["NEWCO"]
    assert _open_quantity("NEWCO") == pytest.approx(2.0)


def test_paper_close_records_the_close_through_the_projection(client) -> None:
    client.post("/api/portfolio/positions", json={"symbol": "ONLY", "quantity": 3, "avg_cost": 7})
    res = client.post("/api/portfolio/positions/ONLY/close", json={"exit_price": 9, "dry_run": False})
    assert res.status_code == 200, res.text
    body = res.json()
    book = PortfolioState()
    assert book.positions == []
    assert "ONLY" in book.closed_symbols
    [record] = [r for r in book.closed_positions if r["symbol"] == "ONLY"]
    assert record["exit_price"] == pytest.approx(9.0)
    assert record["realized_pnl"] == pytest.approx(6.0)
    assert record["dry_run"] is False
    assert body["record"]["realized_pnl"] == pytest.approx(6.0)
    assert body["remaining_positions"] == 0


def test_paper_close_preview_writes_no_close_history(client) -> None:
    client.post("/api/portfolio/positions", json={"symbol": "PREV", "quantity": 1, "avg_cost": 4})
    res = client.post("/api/portfolio/positions/PREV/close", json={"exit_price": 6, "dry_run": True})
    assert res.status_code == 200, res.text
    book = PortfolioState()
    assert [p.instrument.symbol for p in book.positions] == ["PREV"]
    assert "PREV" not in book.closed_symbols
    assert book.closed_positions == []


def test_legacy_mirror_is_booked_into_the_journal_before_the_book_is_written(client, tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("SHOWME_IMPORT_LEGACY_TBV3", "1")
    _legacy_state(tmp_path, "LEGA", 100.0, 0.5)
    res = client.post("/api/portfolio/positions", json={"symbol": "NEWCO", "quantity": 2, "avg_cost": 5})
    assert res.status_code == 200, res.text
    assert _open_quantity("LEGA") == pytest.approx(100.0)
    assert {p.instrument.symbol for p in PortfolioState().positions} == {"LEGA", "NEWCO"}


def test_legacy_only_position_can_be_closed_and_the_close_is_journaled(client, tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("SHOWME_IMPORT_LEGACY_TBV3", "1")
    _legacy_state(tmp_path, "LEGB", 10.0, 2.0)
    res = client.post("/api/portfolio/positions/LEGB/close", json={"exit_price": 3.0, "dry_run": False})
    assert res.status_code == 200, res.text
    assert _open_quantity("LEGB") == pytest.approx(0.0)
    book = PortfolioState()
    assert book.positions == []
    [record] = [r for r in book.closed_positions if r["symbol"] == "LEGB"]
    assert record["realized_pnl"] == pytest.approx(10.0)
