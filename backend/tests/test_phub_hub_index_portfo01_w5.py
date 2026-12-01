"""portfo01 wave 5: PHUB, the analytics hub index. Offline; the ledger lives in a temporary home."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

import pytest  # noqa: E402

from showme.engine.core.base_function import FunctionRegistry  # noqa: E402
from showme.engine.functions.portfolio import hub  # noqa: E402
from showme.engine.services import ledger as L  # noqa: E402
from showme.engine.services import tax_lots  # noqa: E402


@pytest.fixture(autouse=True)
def _isolated(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setattr(tax_lots, "_db_file", lambda: tmp_path / "tax_lots.sqlite")
    yield


def _buy(symbol: str, quantity: float = 10, price: float = 100, date: str = "2024-01-15") -> None:
    con = tax_lots._db()
    try:
        L.record_buy(con, symbol=symbol, quantity=quantity, price=price, ts=L.parse_trade_date(date, name="date"))
    finally:
        con.close()


def _run() -> dict:
    result = asyncio.run(FunctionRegistry.get("PHUB")().execute())
    return result.data


def _section(data: dict, section_id: str) -> dict:
    return next(row for row in data["sections"] if row["id"] == section_id)


def test_phub_is_registered_under_its_code() -> None:
    assert FunctionRegistry.get("PHUB") is not None


def test_phub_is_listed_in_the_portfolio_category_with_a_description() -> None:
    cls = FunctionRegistry.get("PHUB")
    assert cls.category == "portfolio"
    assert cls.description


def test_empty_ledger_leaves_every_section_unready_with_a_reason() -> None:
    data = _run()
    assert data["status"] == "empty_ledger"
    assert data["open_lots"] == 0
    assert all(row["ready"] is False for row in data["sections"])
    assert all(row["reason"] for row in data["sections"])


def test_one_open_symbol_fills_the_pnav_sections_but_not_optimisation() -> None:
    _buy("AAA")
    data = _run()
    assert data["status"] == "ready"
    assert data["open_symbols"] == ["AAA"]
    assert data["open_lots"] == 1
    assert data["earliest_open"] == "2024-01-15"
    assert _section(data, "overview")["ready"] is True
    assert _section(data, "rebased")["code"] == "PNAV"
    opt = _section(data, "optimization")
    assert opt["ready"] is False
    assert "at least two" in opt["reason"]


def test_two_open_symbols_make_optimisation_ready() -> None:
    _buy("AAA")
    _buy("BBB", date="2024-03-01")
    data = _run()
    assert _section(data, "optimization")["ready"] is True
    assert _section(data, "optimization")["code"] == "PORT_OPT"


def test_a_fully_closed_book_reports_no_open_lots() -> None:
    _buy("AAA", quantity=5)
    con = tax_lots._db()
    try:
        L.record_sell(con, symbol="AAA", quantity=5, price=120, ts=L.parse_trade_date("2024-06-01", name="date"))
    finally:
        con.close()
    data = _run()
    assert data["status"] == "no_open_lots"
    assert all(row["ready"] is False for row in data["sections"])


def test_result_states_its_source_and_as_of() -> None:
    result = asyncio.run(FunctionRegistry.get("PHUB")().execute())
    assert result.sources == ["local_tax_lot_ledger"]
    assert result.metadata["as_of"]
    assert result.metadata["live"] is False


def test_section_table_is_the_documented_six_tabs() -> None:
    assert [row[0] for row in hub.HUB_SECTIONS] == ["overview", "benchmark", "optimization", "rebased", "drawdowns", "rolling"]


def test_phub_is_reachable_after_full_function_discovery() -> None:
    from showme.engine.services.function_factory import _ensure_functions_registered

    _ensure_functions_registered()
    assert FunctionRegistry.get("PHUB") is not None
