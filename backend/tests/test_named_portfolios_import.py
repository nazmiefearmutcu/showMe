"""Named portfolios: CRUD, JSON/CSV import dry run and commit, export, template,
the PORT valuation of a named book, and saved CIDX definitions.

Everything runs against a temporary SHOWME_HOME; no network is touched (the
yfinance adapter is a fake).
"""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from showme.engine.core.base_function import FunctionDeps
from showme.engine.functions.portfolio.port import PORTFunction
from showme.engine.services import portfolio_import as imp
from showme.engine.services import portfolio_store as store
from showme.server import build_app


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    app = build_app(engine_root=None)
    return TestClient(app)


def _create(client, name="Core book"):
    r = client.post("/api/portfolio/named", json={"name": name})
    assert r.status_code == 200, r.text
    return r.json()["portfolio"]


# ---------------------------------------------------------------- CRUD


def test_create_list_rename_delete_round_trip(client):
    created = _create(client, "Core book")
    assert created["name"] == "Core book"
    assert created["base_ccy"] == "USD"
    assert created["position_count"] == 0

    listed = client.get("/api/portfolio/named").json()["portfolios"]
    assert [p["id"] for p in listed] == [created["id"]]

    renamed = client.patch(f"/api/portfolio/named/{created['id']}", json={"name": "Retirement"})
    assert renamed.status_code == 200
    assert renamed.json()["portfolio"]["name"] == "Retirement"

    gone = client.delete(f"/api/portfolio/named/{created['id']}")
    assert gone.status_code == 200 and gone.json()["deleted"] is True
    assert client.get("/api/portfolio/named").json()["portfolios"] == []
    assert client.get(f"/api/portfolio/named/{created['id']}").status_code == 404


def test_duplicate_name_is_rejected_with_409(client):
    _create(client, "Dup")
    r = client.post("/api/portfolio/named", json={"name": "Dup"})
    assert r.status_code == 409
    assert "already exists" in r.json()["detail"]


def test_blank_name_is_rejected(client):
    r = client.post("/api/portfolio/named", json={"name": "   "})
    assert r.status_code == 400


def test_rename_unknown_portfolio_is_404(client):
    r = client.patch("/api/portfolio/named/does-not-exist", json={"name": "x"})
    assert r.status_code == 404


# ------------------------------------------------------------- import


JSON_DOC = {
    "format": "showme-portfolio",
    "version": 1,
    "name": "Imported",
    "positions": [
        {"symbol": "aapl", "quantity": 10, "avg_cost": 150.0, "asset_class": "equity", "sector": "Tech"},
        {"symbol": "MSFT", "quantity": 5, "avg_cost": None},
        {"symbol": "BAD SYMBOL", "quantity": 1, "avg_cost": 2},
        {"symbol": "XYZ", "quantity": 0, "avg_cost": 3},
        {"symbol": "AAPL", "quantity": 3, "avg_cost": 140},
        {"symbol": "TRYX", "quantity": 2, "avg_cost": 30, "currency": "ZZZ"},
    ],
    "ledger": [
        {"date": "2024-01-15", "symbol": "AAPL", "side": "buy", "quantity": 10, "price": 150, "fees": 1},
        {"date": "2024-02-31", "symbol": "AAPL", "side": "buy", "quantity": 1, "price": 150},
        {"date": "2024-03-01", "symbol": "MSFT", "side": "hold", "quantity": 1, "price": 1},
    ],
}


def test_preview_returns_one_row_per_input_with_validation(client):
    p = _create(client)
    r = client.post(
        f"/api/portfolio/named/{p['id']}/import/preview",
        json={"format": "json", "mode": "merge", "text": json.dumps(JSON_DOC)},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["committed"] is False
    preview = body["preview"]
    positions = [row for row in preview["rows"] if row["kind"] == "position"]
    ledger = [row for row in preview["rows"] if row["kind"] == "ledger"]
    assert len(positions) == 6  # one per input row
    assert len(ledger) == 3

    by_row = {row["row"]: row for row in positions}
    assert by_row[1]["status"] == "ok"
    assert by_row[1]["value"]["symbol"] == "AAPL"
    assert by_row[2]["status"] == "warning"  # no cost basis is a warning, not an error
    assert any("no cost basis" in m for m in by_row[2]["messages"])
    assert by_row[3]["status"] == "error"  # invalid ticker
    assert by_row[4]["status"] == "error"  # zero quantity
    assert by_row[5]["status"] == "error"  # duplicate of row 1
    assert any("duplicate of row 1" in m for m in by_row[5]["messages"])
    assert by_row[6]["status"] == "warning"  # unknown currency stays unconverted
    assert any("FX rate" in m for m in by_row[6]["messages"])

    ledger_by_row = {row["row"]: row for row in ledger}
    assert ledger_by_row[1]["status"] == "ok"
    assert ledger_by_row[2]["status"] == "error"  # 2024-02-31 is not a date
    assert ledger_by_row[3]["status"] == "error"  # side must be buy or sell

    assert preview["counts"]["error"] == 5
    assert preview["fx_unconverted_rows"] == 1
    assert preview["would_write"]["positions"] == 3  # AAPL, MSFT, TRYX (rows 1, 2, 6)
    assert preview["would_write"]["ledger"] == 1
    assert any("FX rate" in w or "unconverted" in w for w in preview["warnings"])


def test_preview_does_not_write(client):
    p = _create(client)
    client.post(
        f"/api/portfolio/named/{p['id']}/import/preview",
        json={"format": "json", "mode": "merge", "text": json.dumps(JSON_DOC)},
    )
    detail = client.get(f"/api/portfolio/named/{p['id']}").json()
    assert detail["positions"] == []
    assert detail["ledger"] == []


def test_commit_merge_writes_valid_rows_and_skips_repeat_ledger(client):
    p = _create(client)
    url = f"/api/portfolio/named/{p['id']}/import"
    first = client.post(url, json={"format": "json", "mode": "merge", "text": json.dumps(JSON_DOC)})
    assert first.status_code == 200, first.text
    written = first.json()["written"]
    assert written == {"positions_written": 3, "ledger_written": 1, "ledger_skipped": 0}

    detail = client.get(f"/api/portfolio/named/{p['id']}").json()
    symbols = sorted(row["symbol"] for row in detail["positions"])
    assert symbols == ["AAPL", "MSFT", "TRYX"]
    aapl = next(row for row in detail["positions"] if row["symbol"] == "AAPL")
    assert aapl["quantity"] == 10.0  # the later AAPL row in the file is a duplicate and is not imported
    assert aapl["asset_class"] == "equity"
    assert aapl["sector"] == "Tech"

    # Importing the same ledger again is a no-op for the ledger; positions upsert.
    second = client.post(url, json={"format": "json", "mode": "merge", "text": json.dumps(JSON_DOC)})
    assert second.status_code == 200
    preview_rows = second.json()["preview"]["rows"]
    ledger_row = next(r for r in preview_rows if r["kind"] == "ledger" and r["row"] == 1)
    assert ledger_row["status"] == "warning"
    assert any("already in the ledger" in m for m in ledger_row["messages"])
    assert second.json()["written"]["ledger_written"] == 0
    assert client.get(f"/api/portfolio/named/{p['id']}").json()["ledger"][0]["quantity"] == 10.0


def test_commit_replace_clears_existing_rows(client):
    p = _create(client)
    url = f"/api/portfolio/named/{p['id']}/import"
    client.post(url, json={"format": "json", "mode": "merge", "text": json.dumps(JSON_DOC)})
    replacement = {"positions": [{"symbol": "NVDA", "quantity": 2, "avg_cost": 400}], "ledger": []}
    r = client.post(url, json={"format": "json", "mode": "replace", "text": json.dumps(replacement)})
    assert r.status_code == 200, r.text
    detail = client.get(f"/api/portfolio/named/{p['id']}").json()
    assert [row["symbol"] for row in detail["positions"]] == ["NVDA"]
    assert detail["ledger"] == []


def test_csv_positions_and_ledger_import(client):
    p = _create(client)
    csv_positions = (
        "# a comment line is ignored\n"
        "symbol,quantity,avg_cost,currency,account,asset_class\n"
        "SPY,4,450,USD,ira,etf\n"
        "QQQ,not-a-number,300,USD,ira,etf\n"
    )
    preview = client.post(
        f"/api/portfolio/named/{p['id']}/import/preview",
        json={"format": "csv", "kind": "positions", "mode": "merge", "text": csv_positions},
    ).json()["preview"]
    assert [row["status"] for row in preview["rows"]] == ["ok", "error"]
    assert preview["rows"][0]["value"]["account"] == "ira"

    csv_ledger = "date,symbol,side,quantity,price\n2024-05-02,SPY,buy,4,450\n"
    r = client.post(
        f"/api/portfolio/named/{p['id']}/import",
        json={"format": "csv", "kind": "ledger", "mode": "merge", "text": csv_ledger},
    )
    assert r.status_code == 200, r.text
    assert r.json()["written"]["ledger_written"] == 1


def test_csv_missing_required_column_is_a_clear_error(client):
    p = _create(client)
    r = client.post(
        f"/api/portfolio/named/{p['id']}/import/preview",
        json={"format": "csv", "kind": "positions", "mode": "merge", "text": "ticker,qty\nSPY,1\n"},
    )
    assert r.status_code == 400
    assert "missing column" in r.json()["detail"]


def test_import_rejects_unknown_format_and_missing_text(client):
    p = _create(client)
    r = client.post(
        f"/api/portfolio/named/{p['id']}/import/preview",
        json={"format": "xlsx", "mode": "merge", "text": "x"},
    )
    assert r.status_code == 400
    r = client.post(f"/api/portfolio/named/{p['id']}/import/preview", json={"format": "json"})
    assert r.status_code == 400


def test_import_to_unknown_portfolio_is_404(client):
    r = client.post(
        "/api/portfolio/named/nope/import/preview",
        json={"format": "json", "mode": "merge", "text": "[]"},
    )
    assert r.status_code == 404


# ------------------------------------------------------------- export


def test_export_json_contains_positions_and_full_ledger(client):
    p = _create(client)
    client.post(
        f"/api/portfolio/named/{p['id']}/import",
        json={"format": "json", "mode": "merge", "text": json.dumps(JSON_DOC)},
    )
    r = client.get(f"/api/portfolio/named/{p['id']}/export?format=json")
    assert r.status_code == 200
    assert "attachment" in r.headers["content-disposition"]
    doc = r.json()
    assert doc["format"] == "showme-portfolio"
    assert {row["symbol"] for row in doc["positions"]} == {"AAPL", "MSFT", "TRYX"}
    assert len(doc["ledger"]) == 1
    assert "not stored" in doc["note"] or "Prices are not stored" in doc["note"]


def test_export_json_round_trips_through_import(client):
    src = _create(client, "Source")
    client.post(
        f"/api/portfolio/named/{src['id']}/import",
        json={"format": "json", "mode": "merge", "text": json.dumps(JSON_DOC)},
    )
    exported = client.get(f"/api/portfolio/named/{src['id']}/export?format=json").text
    dst = _create(client, "Copy")
    r = client.post(
        f"/api/portfolio/named/{dst['id']}/import",
        json={"format": "json", "mode": "replace", "text": exported},
    )
    assert r.status_code == 200, r.text
    assert r.json()["written"]["positions_written"] == 3
    assert r.json()["written"]["ledger_written"] == 1


def test_export_csv_positions_and_ledger(client):
    p = _create(client)
    client.post(
        f"/api/portfolio/named/{p['id']}/import",
        json={"format": "json", "mode": "merge", "text": json.dumps(JSON_DOC)},
    )
    pos = client.get(f"/api/portfolio/named/{p['id']}/export?format=csv&kind=positions")
    assert pos.headers["content-type"].startswith("text/csv")
    assert pos.text.splitlines()[0] == ",".join(imp.POSITION_COLUMNS)
    led = client.get(f"/api/portfolio/named/{p['id']}/export?format=csv&kind=ledger")
    assert led.text.splitlines()[0] == ",".join(imp.LEDGER_COLUMNS)
    assert len(led.text.splitlines()) == 2


def test_template_is_blank_and_in_repo(client):
    tmpl = client.get("/api/portfolio/named/template?format=json")
    assert tmpl.status_code == 200
    doc = tmpl.json()
    assert doc["positions"] == [] and doc["ledger"] == []
    assert "_help" in doc
    csv_tmpl = client.get("/api/portfolio/named/template?format=csv&kind=positions").text
    header = [ln for ln in csv_tmpl.splitlines() if ln and not ln.startswith("#")][0]
    assert header.split(",") == list(imp.POSITION_COLUMNS)
    assert "AAPL" not in csv_tmpl  # no demo holdings


# ------------------------------------------------------- pure validation


def test_build_preview_flags_missing_fx_and_keeps_rows_out_of_error(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    preview = imp.build_preview(
        fmt="json", kind="positions", mode="merge", base_ccy="USD",
        text=json.dumps([{"symbol": "EURUSD", "quantity": 1, "avg_cost": 1.1, "currency": "EUR"}]),
        existing_positions=[], existing_ledger=[],
    )
    row = preview["rows"][0]
    assert row["status"] == "ok"  # EUR has a mapped rate, so no FX warning
    preview2 = imp.build_preview(
        fmt="json", kind="positions", mode="merge", base_ccy="USD",
        text=json.dumps([{"symbol": "ABC", "quantity": 1, "avg_cost": 1.1, "currency": "QQQ"}]),
        existing_positions=[], existing_ledger=[],
    )
    assert preview2["rows"][0]["status"] == "warning"


def test_build_preview_rejects_non_showme_document():
    with pytest.raises(ValueError, match="not a showMe portfolio document"):
        imp.build_preview(
            fmt="json", kind="positions", mode="merge", base_ccy="USD",
            text=json.dumps({"format": "fincept", "positions": []}),
            existing_positions=[], existing_ledger=[],
        )


# ------------------------------------------------------------- PORT valuation


class _FakeYf:
    def __init__(self, prices):
        self.prices = prices
        self.calls = []

    async def fetch(self, request):
        sym = request.instrument.symbol
        self.calls.append(sym)
        if sym not in self.prices:
            raise RuntimeError("no quote")
        return SimpleNamespace(last=self.prices[sym])


def test_port_values_named_portfolio_from_stored_rows(client):
    p = _create(client, "Valued")
    client.post(
        f"/api/portfolio/named/{p['id']}/import",
        json={"format": "json", "mode": "merge", "text": json.dumps({
            "positions": [
                {"symbol": "AAPL", "quantity": 10, "avg_cost": 100, "asset_class": "equity"},
                {"symbol": "NOPRICE", "quantity": 4, "avg_cost": 50, "asset_class": "equity"},
                {"symbol": "NOCOST", "quantity": 2, "asset_class": "equity"},
            ]})},
    )
    fake = _FakeYf({"AAPL": 150.0, "NOCOST": 10.0})
    result = asyncio.run(PORTFunction(FunctionDeps(yfinance=fake)).execute(portfolio_id=p["id"], ccy="USD"))
    data = result.data
    assert data["named_portfolio"]["name"] == "Valued"
    rows = {row["symbol"]: row for row in data["positions"]}
    assert rows["AAPL"]["market_value"] == pytest.approx(1500.0)
    assert rows["AAPL"]["price_source"] == "quote"
    assert rows["NOPRICE"]["market_value"] is None  # unpriced, never marked at cost
    assert rows["NOPRICE"]["quote_missing"] is True
    assert data["totals"]["n_unpriced"] == 1
    # No cost basis is unknown, not zero: the row is marked but has no cost or P&L.
    assert rows["NOCOST"]["market_value"] == pytest.approx(20.0)
    assert rows["NOCOST"]["unrealized_pnl"] is None
    assert rows["NOCOST"]["avg_cost"] is None
    assert any("no cost basis" in w and "NOCOST" in w for w in result.warnings)
    assert data["totals"]["total_equity"] is None  # no cash is tracked for a named book
    assert any("NOPRICE" in w for w in result.warnings)


def test_port_quotes_crypto_and_leaves_unquotable_bond_unpriced(client):
    p = _create(client, "Mixed classes")
    client.post(
        f"/api/portfolio/named/{p['id']}/import",
        json={"format": "json", "mode": "merge", "text": json.dumps({
            "positions": [
                {"symbol": "BTC", "quantity": 2, "avg_cost": 10000, "asset_class": "crypto"},
                {"symbol": "US10Y", "quantity": 5, "avg_cost": 100, "asset_class": "bond"},
            ]})},
    )
    fake = _FakeYf({"BTC": 60000.0})
    result = asyncio.run(PORTFunction(FunctionDeps(yfinance=fake)).execute(portfolio_id=p["id"], ccy="USD"))
    rows = {row["symbol"]: row for row in result.data["positions"]}
    assert rows["BTC"]["market_value"] == pytest.approx(120000.0)
    assert rows["BTC"]["price_source"] == "quote"
    assert rows["US10Y"]["market_value"] is None  # provider cannot quote it: unpriced, not at cost
    assert rows["US10Y"]["quote_missing"] is True


def test_port_unknown_named_portfolio_is_input_error(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    result = asyncio.run(PORTFunction(FunctionDeps()).execute(portfolio_id="missing"))
    assert result.data["status"] == "input_error"
    assert "was not found" in result.data["reason"]


# ------------------------------------------------------- saved CIDX definitions


def _cidx_body(**overrides):
    body = {
        "name": "Quality tilt",
        "symbols": "AAPL, MSFT, JNJ",
        "method": "equal",
        "rebalance": "quarterly",
        "benchmark": "SPY",
        "cap": 0.1,
    }
    body.update(overrides)
    return body


def test_cidx_definition_round_trip(client):
    r = client.post("/api/portfolio/cidx-definitions", json=_cidx_body())
    assert r.status_code == 200, r.text
    saved = r.json()["definition"]
    assert saved["symbols"] == ["AAPL", "MSFT", "JNJ"]
    assert saved["method"] == "equal"
    assert saved["fundamentals"] is None

    listed = client.get("/api/portfolio/cidx-definitions").json()["definitions"]
    assert [d["name"] for d in listed] == ["Quality tilt"]

    update = client.put(
        f"/api/portfolio/cidx-definitions/{saved['id']}",
        json=_cidx_body(method="inverse_vol", symbols=["AAPL", "MSFT"]),
    )
    assert update.status_code == 200, update.text
    updated = update.json()["definition"]
    assert updated["method"] == "inverse_vol"
    assert updated["symbols"] == ["AAPL", "MSFT"]
    assert updated["created"] == saved["created"]
    assert updated["updated"] >= saved["updated"]

    deleted = client.delete(f"/api/portfolio/cidx-definitions/{saved['id']}")
    assert deleted.status_code == 200
    assert client.get("/api/portfolio/cidx-definitions").json()["definitions"] == []
    assert client.delete(f"/api/portfolio/cidx-definitions/{saved['id']}").status_code == 404


def test_cidx_same_name_updates_in_place(client):
    first = client.post("/api/portfolio/cidx-definitions", json=_cidx_body()).json()["definition"]
    second = client.post("/api/portfolio/cidx-definitions", json=_cidx_body(rebalance="annual")).json()["definition"]
    assert second["id"] == first["id"]
    rows = client.get("/api/portfolio/cidx-definitions").json()["definitions"]
    assert len(rows) == 1 and rows[0]["rebalance"] == "annual"


def test_cidx_fundamental_method_keeps_only_supplied_positive_values(client):
    body = _cidx_body(name="Fund", method="fundamental", fundamentals='{"AAPL": 1000, "MSFT": -5, "JNJ": "x"}')
    saved = client.post("/api/portfolio/cidx-definitions", json=body).json()["definition"]
    assert saved["fundamentals"] == {"AAPL": 1000.0}


def test_cidx_fundamental_without_values_is_rejected(client):
    body = _cidx_body(name="NoFund", method="fundamental", fundamentals="")
    r = client.post("/api/portfolio/cidx-definitions", json=body)
    assert r.status_code == 400
    assert "fundamental" in r.json()["detail"]


@pytest.mark.parametrize(
    "overrides, fragment",
    [
        ({"symbols": "AAPL"}, "between 2 and 40"),
        ({"symbols": "AAPL, BAD$"}, "invalid symbol"),
        ({"method": "magic"}, "method must be one of"),
        ({"rebalance": "weekly"}, "rebalance must be one of"),
        ({"benchmark": "NOPE"}, "benchmark must be one of"),
        ({"cap": 1.5}, "cap must be between 0 and 1"),
    ],
)
def test_cidx_validation_messages(client, overrides, fragment):
    r = client.post("/api/portfolio/cidx-definitions", json=_cidx_body(**overrides))
    assert r.status_code == 400
    assert fragment in r.json()["detail"]


def test_cidx_store_reads_back_after_reopen(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    saved = store.save_cidx_definition(_cidx_body(name="Persisted"))
    again = store.get_cidx_definition(saved["id"])
    assert again is not None and again["name"] == "Persisted"
    assert again["symbols"] == ["AAPL", "MSFT", "JNJ"]


def test_cidx_get_single_definition_and_404(client):
    saved = client.post("/api/portfolio/cidx-definitions", json=_cidx_body(name="Single")).json()["definition"]
    got = client.get(f"/api/portfolio/cidx-definitions/{saved['id']}")
    assert got.status_code == 200
    assert got.json()["definition"]["name"] == "Single"
    assert client.get("/api/portfolio/cidx-definitions/missing").status_code == 404


# ------------------------------------------------------------ review fixes


def test_create_rejects_a_base_currency_that_is_not_iso(client):
    r = client.post("/api/portfolio/named", json={"name": "Bad ccy", "base_ccy": "EURO"})
    assert r.status_code == 400
    assert "base_ccy" in r.json()["detail"]
    ok = client.post("/api/portfolio/named", json={"name": "Good ccy", "base_ccy": "eur"})
    assert ok.status_code == 200
    assert ok.json()["portfolio"]["base_ccy"] == "EUR"


def test_named_options_and_futures_are_not_quoted_as_equities():
    from showme.engine.core.instrument import AssetClass
    from showme.engine.functions.portfolio.port import _named_quote_class

    assert _named_quote_class("option") is AssetClass.DERIVATIVE
    assert _named_quote_class("future") is AssetClass.DERIVATIVE
    assert _named_quote_class("crypto") is AssetClass.CRYPTO
    assert _named_quote_class("") is AssetClass.EQUITY
    assert _named_quote_class("unknown-label") is AssetClass.EQUITY


def test_index_metrics_excess_uses_only_the_overlapping_dates():
    import pandas as pd

    from showme.analytical import custom_index as ci

    idx = pd.bdate_range("2026-01-05", periods=5)
    level = pd.Series([100.0, 110.0, 120.0, 130.0, 140.0], index=idx)
    # The benchmark has no close on the first index day, so the overlap starts one day later.
    bench = pd.Series([float("nan"), 100.0, 100.0, 100.0, 150.0], index=idx)
    m = ci.index_metrics(level, bench)
    assert m["total_return"] == pytest.approx(0.40)
    assert m["benchmark_total_return"] == pytest.approx(0.50)
    assert m["excess_total_return"] == pytest.approx((140.0 / 110.0 - 1.0) - 0.50)
