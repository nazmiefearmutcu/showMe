"""TAXR tax-year realized report (parity portfolio-tax-report).

Runs against a temporary tax_lots.sqlite; nothing touches the user's ledger or the network.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.portfolio import taxr as taxr_mod
from showme.engine.services import tax_lots
from showme.manifest import REGISTRY, load_seeds


@pytest.fixture(scope="module", autouse=True)
def _seeds() -> None:
    load_seeds()


@pytest.fixture
def ledger(tmp_path, monkeypatch):
    path = tmp_path / "tax_lots.sqlite"
    monkeypatch.setattr(tax_lots, "_db_file", lambda: path)
    return path


def _run(**params):
    return asyncio.run(taxr_mod.TAXRFunction().execute(instrument=None, **params))


def _now() -> datetime:
    return datetime.now(timezone.utc)


def test_taxr_is_registered_and_described() -> None:
    # The app routes by registry code; a class that is only instantiated in tests is not enough.
    assert FunctionRegistry.get("TAXR") is not None
    assert taxr_mod.TAXRFunction.description.strip()


def test_taxr_has_a_manifest_that_matches_its_code() -> None:
    assert REGISTRY.get("TAXR") is not None


def test_empty_ledger_year_is_status_empty(ledger) -> None:
    res = _run(year="1971")
    assert res.data["status"] == "empty"
    assert res.data["rows"] == []
    assert res.sources == ["local_tax_lot_ledger"]


def test_bad_year_is_an_input_error_not_a_zero_report(ledger) -> None:
    res = _run(year="twenty")
    assert res.data["status"] == "input_error"
    assert res.data["rows"] == []


def test_realized_split_and_rows_for_the_year(ledger) -> None:
    year = _now().year
    old = _now() - timedelta(days=400)
    lot_long = tax_lots.open_lot(symbol="AAA", quantity=10, price=10.0, opened_at=old)
    tax_lots.sell(symbol="AAA", quantity=10, price=15.0, method="FIFO")
    lot_short = tax_lots.open_lot(symbol="BBB", quantity=5, price=20.0, opened_at=_now() - timedelta(days=10))
    tax_lots.sell(symbol="BBB", quantity=5, price=18.0, method="FIFO")
    res = _run(year=str(year))
    data = res.data
    assert data["status"] == "ok"
    assert data["year"] == year
    assert data["long"]["pnl"] == pytest.approx(50.0)
    assert data["short"]["pnl"] == pytest.approx(-10.0)
    assert data["total_pnl"] == pytest.approx(40.0)
    assert data["count"] == 2
    terms = {r["symbol"]: r["term"] for r in data["rows"]}
    assert terms == {"AAA": "long", "BBB": "short"}
    assert lot_long != lot_short


def test_loss_sale_with_purchase_inside_window_is_flagged(ledger) -> None:
    sale_day = _now() - timedelta(days=5)
    tax_lots.open_lot(symbol="CCC", quantity=10, price=50.0, opened_at=sale_day - timedelta(days=60))
    tax_lots.sell(symbol="CCC", quantity=10, price=40.0, method="FIFO")
    # a re-purchase 10 days after the sale is inside the 30-day window
    tax_lots.open_lot(symbol="CCC", quantity=10, price=39.0, opened_at=sale_day + timedelta(days=5))
    res = _run(year=str(_now().year))
    row = res.data["rows"][0]
    assert row["realized_pnl"] < 0
    assert row["wash_sale_flag"] is True
    assert "30-day" in row["wash_sale_reason"]
    assert res.data["wash_sale_flagged"] == 1


def test_loss_sale_without_nearby_purchase_is_not_flagged(ledger) -> None:
    sale_day = _now() - timedelta(days=5)
    tax_lots.open_lot(symbol="DDD", quantity=10, price=50.0, opened_at=sale_day - timedelta(days=90))
    tax_lots.sell(symbol="DDD", quantity=10, price=40.0, method="FIFO")
    res = _run(year=str(_now().year))
    row = res.data["rows"][0]
    assert row["wash_sale_flag"] is False
    assert res.data["wash_sale_flagged"] == 0


def test_gain_sale_has_no_wash_sale_test(ledger) -> None:
    sale_day = _now() - timedelta(days=5)
    tax_lots.open_lot(symbol="EEE", quantity=10, price=10.0, opened_at=sale_day - timedelta(days=90))
    tax_lots.sell(symbol="EEE", quantity=10, price=20.0, method="FIFO")
    res = _run(year=str(_now().year))
    assert res.data["rows"][0]["wash_sale_flag"] is None


def test_default_year_is_current_utc_year(ledger) -> None:
    res = _run()
    assert res.data["year"] == _now().year
