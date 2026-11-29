"""TAUC prices and Fiscal Data actions (macro-treasury-fiscal-data).

Network is never touched: the yield curve feed, the Fiscal Data client and the
HTTP client are all fakes. Pins:

  - the TAUC function is registered (a missing registration answers "unknown function");
  - ``prices`` returns a weekday par-yield table where a day with no feed value is a
    gap (null yields, gap=true, never interpolated);
  - ``prices`` says so honestly when the feed fails or is not configured;
  - ``fiscal`` validates the dataset id, sends a record_date filter, normalises rows and
    reports provider failure with a reason instead of rows;
  - the provider's ``query_dataset`` refuses unknown dataset ids before any request.
"""
from __future__ import annotations

import asyncio
from datetime import date, datetime, timedelta, timezone
from typing import Any

import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.functions.bond import tauc as tauc_module
from showme.engine.functions.bond.tauc import TAUCFunction, build_par_yield_table
from showme.providers import treasury_direct as td
from showme.providers.base import AdapterError


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


def test_tauc_is_registered() -> None:
    assert FunctionRegistry.get("TAUC") is not None


# ---- prices: the weekday table and gaps -------------------------------------


def _curve(dates_to_values: dict[date, float | None], tenors: tuple[str, ...] = ("2 Yr", "10 Yr")) -> pd.DataFrame:
    rows = []
    if not dates_to_values:
        return pd.DataFrame()
    for day, value in dates_to_values.items():
        rows.append({"Date": pd.Timestamp(day), **{t: (value if value is not None else float("nan")) for t in tenors}})
    frame = pd.DataFrame(rows).set_index("Date").sort_index()
    return frame


def test_weekday_table_marks_missing_and_nan_days_as_gaps() -> None:
    today = date(2026, 11, 27)  # Friday
    # Mon 23 has a value; Tue 24 is present but NaN (feed gap); Wed 25 has a value;
    # Thu 26 is missing from the feed entirely; Fri 27 has a value.
    frame = _curve({
        date(2026, 11, 23): 4.01,
        date(2026, 11, 24): None,
        date(2026, 11, 25): 4.05,
        date(2026, 11, 27): 4.10,
    })
    table = build_par_yield_table(frame, days=7, today=today)

    rows = table["rows"]
    assert [r["date"] for r in rows] == [
        "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27",
    ]
    assert [r["gap"] for r in rows] == [False, True, False, True, False]
    gap_rows = [r for r in rows if r["gap"]]
    for row in gap_rows:
        assert row["2 Yr"] is None and row["10 Yr"] is None
    assert rows[0]["2 Yr"] == pytest.approx(4.01)
    assert rows[4]["10 Yr"] == pytest.approx(4.10)
    assert table["observed"] == 3
    assert table["gaps"] == 2
    assert table["as_of"] == "2026-11-27"


def test_weekends_are_not_rows() -> None:
    today = date(2026, 11, 29)  # Sunday
    table = build_par_yield_table(_curve({}), days=7, today=today)
    assert all(date.fromisoformat(r["date"]).weekday() < 5 for r in table["rows"])
    assert table["observed"] == 0
    assert table["gaps"] == len(table["rows"])


def test_prices_action_returns_table_with_gaps_as_nulls() -> None:
    today = datetime.now(timezone.utc).date()
    # Feed: the most recent weekday only; every other weekday in the window is a gap.
    last_weekday = today
    while last_weekday.weekday() >= 5:
        last_weekday -= timedelta(days=1)

    class _Feed:
        async def yield_curve(self) -> pd.DataFrame:
            return _curve({last_weekday: 4.25}, tenors=("1 Mo", "10 Yr"))

    result = _run(TAUCFunction(FunctionDeps(ustreasury=_Feed())).execute(action="prices", horizon_days=14))
    data = result.data
    assert data["status"] == "ok"
    assert data["action"] == "prices"
    assert data["tenors"][:2] == ["1 Mo", "10 Yr"]
    assert data["summary"]["source_mode"] == "ustreasury_yield_curve"
    assert data["as_of"] == last_weekday.isoformat()
    gap_rows = [r for r in data["rows"] if r["gap"]]
    assert gap_rows, "a 14-day window with one feed day must contain gaps"
    assert all(r["10 Yr"] is None and r["1 Mo"] is None for r in gap_rows)
    observed = [r for r in data["rows"] if not r["gap"]]
    assert [r["10 Yr"] for r in observed] == [4.25]
    assert result.sources == ["ustreasury"]


def test_prices_with_no_feed_rows_is_empty_state_with_reason() -> None:
    class _EmptyFeed:
        async def yield_curve(self) -> pd.DataFrame:
            return pd.DataFrame()

    result = _run(TAUCFunction(FunctionDeps(ustreasury=_EmptyFeed())).execute(action="prices", horizon_days=7))
    assert result.data["status"] == "empty"
    assert result.data["n"] == 0
    assert "gap" in str(result.data.get("reason") or "")
    assert all(r["gap"] for r in result.data["rows"])


def test_prices_feed_failure_is_provider_unavailable_without_rows() -> None:
    class _BrokenFeed:
        async def yield_curve(self) -> pd.DataFrame:
            raise RuntimeError("upstream down")

    result = _run(TAUCFunction(FunctionDeps(ustreasury=_BrokenFeed())).execute(action="prices"))
    assert result.data["status"] == "provider_unavailable"
    assert result.data["rows"] == []
    assert "RuntimeError" in str(result.data["reason"])
    assert result.sources == []


def test_prices_without_adapter_says_not_configured() -> None:
    result = _run(TAUCFunction(FunctionDeps()).execute(action="prices"))
    assert result.data["status"] == "provider_unavailable"
    assert "not configured" in str(result.data["reason"])


# ---- fiscal: dataset selector, filter, rows and honest failure --------------


class _FiscalClient:
    def __init__(self, payload: Any = None, error: Exception | None = None) -> None:
        self.payload = payload
        self.error = error
        self.calls: list[dict[str, Any]] = []

    async def query_dataset(self, dataset: str, filters=None, fields=None, sort=None, page_size=500):  # noqa: ANN001
        self.calls.append({"dataset": dataset, "filters": filters, "sort": sort, "page_size": page_size})
        if self.error is not None:
            raise self.error
        return self.payload


def test_fiscal_debt_to_the_penny_normalises_rows_and_sends_record_date_filter() -> None:
    client = _FiscalClient({"data": [
        {"record_date": "2026-11-25", "tot_pub_debt_out_amt": "38000000000000.12",
         "debt_held_public_amt": "30000000000000.00", "intragov_hold_amt": "8000000000000.00"},
        {"record_date": "2026-11-24", "tot_pub_debt_out_amt": "", "debt_held_public_amt": None,
         "intragov_hold_amt": "x"},
    ]})
    result = _run(TAUCFunction(FunctionDeps(extras={"treasury_direct": client})).execute(
        action="fiscal", dataset="debt_to_the_penny", horizon_days=90,
    ))
    call = client.calls[0]
    assert call["dataset"] == "debt_to_the_penny"
    assert call["filters"]["record_date"].startswith("gte:")
    assert call["sort"] == "-record_date"
    data = result.data
    assert data["status"] == "ok"
    assert data["unit"] == "USD"
    assert data["dataset_label"] == "Debt to the Penny"
    # Sorted ascending by record_date; the empty amount is a gap (null), not zero.
    assert [r["record_date"] for r in data["rows"]] == ["2026-11-24", "2026-11-25"]
    assert data["rows"][0]["value"] is None
    assert data["rows"][0]["intragov_hold"] is None
    assert data["rows"][1]["value"] == pytest.approx(38000000000000.12)
    assert data["rows"][1]["debt_held_public"] == pytest.approx(30000000000000.0)
    assert data["as_of"] == "2026-11-25"
    assert result.sources == ["treasury_fiscal_data"]


def test_fiscal_interest_expense_uses_category_and_millions_unit() -> None:
    client = _FiscalClient({"data": [
        {"record_date": "2026-10-31", "expense_catg_desc": "", "security_type_desc": "Bills",
         "expense_amt": "12345.6"},
    ]})
    result = _run(TAUCFunction(FunctionDeps(extras={"treasury_direct": client})).execute(
        action="fiscal", dataset="interest_expense",
    ))
    assert client.calls[0]["dataset"] == "interest_expense"
    assert result.data["unit"] == "USD millions"
    assert result.data["rows"][0]["category"] == "Bills"
    assert result.data["rows"][0]["value"] == pytest.approx(12345.6)


def test_fiscal_unknown_dataset_is_input_error_and_makes_no_call() -> None:
    client = _FiscalClient({"data": []})
    result = _run(TAUCFunction(FunctionDeps(extras={"treasury_direct": client})).execute(action="fiscal", dataset="nope"))
    assert client.calls == []
    assert result.data["status"] == "input_error"
    assert result.data["rows"] == []


def test_fiscal_failure_is_provider_unavailable_with_reason() -> None:
    client = _FiscalClient(error=AdapterError("treasury_direct dataset read failed: timeout"))
    result = _run(TAUCFunction(FunctionDeps(extras={"treasury_direct": client})).execute(action="fiscal"))
    assert result.data["status"] == "provider_unavailable"
    assert result.data["rows"] == []
    assert "AdapterError" in str(result.data["reason"])


def test_fiscal_empty_answer_is_empty_not_ok() -> None:
    client = _FiscalClient({"data": []})
    result = _run(TAUCFunction(FunctionDeps(extras={"treasury_direct": client})).execute(action="fiscal"))
    assert result.data["status"] == "empty"
    assert "no Debt to the Penny rows" in str(result.data["reason"])


def test_fiscal_unexpected_shape_is_unavailable() -> None:
    client = _FiscalClient({"meta": {}})
    result = _run(TAUCFunction(FunctionDeps(extras={"treasury_direct": client})).execute(action="fiscal"))
    assert result.data["status"] == "provider_unavailable"
    assert "unexpected shape" in str(result.data["reason"])


# ---- provider: query_dataset refuses unknown ids and builds the right URL ----


def test_query_dataset_rejects_unknown_id_before_any_request(monkeypatch: pytest.MonkeyPatch) -> None:
    async def boom():  # noqa: ANN202
        raise AssertionError("no HTTP client may be created for an unknown dataset")

    monkeypatch.setattr(td, "get_client", boom)
    adapter = td.TreasuryDirectAdapter()
    with pytest.raises(AdapterError):
        _run(adapter.query_dataset("not_a_dataset"))


def test_query_dataset_builds_fiscal_url_and_filter(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict[str, Any] = {}

    class _Resp:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict[str, Any]:
            return {"data": [{"record_date": "2026-11-25"}]}

    class _Client:
        async def get(self, url: str, params: dict[str, Any] | None = None) -> _Resp:
            captured["url"] = url
            captured["params"] = params
            return _Resp()

    async def fake_get_client():  # noqa: ANN202
        return _Client()

    monkeypatch.setattr(td, "get_client", fake_get_client)
    envelope = _run(td.TreasuryDirectAdapter().query_dataset(
        "interest_expense", filters={"record_date": "gte:2026-01-01"}, sort="-record_date", page_size=50,
    ))
    assert envelope == {"data": [{"record_date": "2026-11-25"}]}
    assert captured["url"].endswith("/v2/accounting/od/interest_expense")
    assert captured["params"]["filter"] == "record_date:gte:2026-01-01"
    assert captured["params"]["sort"] == "-record_date"
    assert captured["params"]["page[size]"] == 50


def test_tauc_module_exposes_fiscal_specs() -> None:
    assert set(tauc_module.FISCAL_SPECS) == {"debt_to_the_penny", "interest_expense"}


# ---- review fixes: feed year coverage, Fiscal truncation -----------------------


def test_window_days_in_a_year_the_feed_did_not_return_are_not_gaps() -> None:
    """The feed is one calendar year. Days of an uncovered year are left out, not shown as feed gaps."""
    today = date(2026, 1, 6)  # Tuesday, early January: the window reaches into 2025
    frame = _curve({date(2026, 1, 2): 4.0, date(2026, 1, 5): 4.1})
    table = build_par_yield_table(frame, days=10, today=today)
    assert all(date.fromisoformat(r["date"]).year == 2026 for r in table["rows"])
    assert table["coverage_years"] == [2026]
    assert table["uncovered_days"] == 3  # Mon 29, Tue 30 and Wed 31 December 2025 are in the window
    assert table["observed"] == 2


def test_prices_reports_uncovered_window_days_in_the_reason() -> None:
    """The feed returns 2025 only; the live window is in 2026, so nothing is covered and the reason says so."""

    class _Feed:
        async def yield_curve(self) -> pd.DataFrame:
            return _curve({date(2025, 12, 31): 4.1})

    result = _run(TAUCFunction(FunctionDeps(ustreasury=_Feed())).execute(action="prices", horizon_days=10))
    assert result.data["status"] == "empty"
    assert result.data["uncovered_days"] > 0
    assert "not shown" in str(result.data["reason"])
    assert result.data["coverage_years"] == [2025]
    assert result.data["rows"] == []


def test_fiscal_answer_at_the_record_cap_says_older_records_are_missing() -> None:
    raw = [
        {"record_date": f"2026-{(i // 28) + 1:02d}-{(i % 28) + 1:02d}", "expense_catg_desc": "Bills",
         "security_type_desc": "Bills", "expense_amt": "1"}
        for i in range(500)
    ]
    client = _FiscalClient({"data": raw, "meta": {"total-count": 1200}})
    result = _run(TAUCFunction(FunctionDeps(extras={"treasury_direct": client})).execute(
        action="fiscal", dataset="interest_expense",
    ))
    assert result.data["truncated"] is True
    assert result.data["total_records"] == 1200
    assert "older records" in result.data["truncation_note"].lower()
    assert result.warnings and "only the newest 500" in result.warnings[0]


def test_fiscal_complete_answer_is_not_marked_truncated() -> None:
    client = _FiscalClient({"data": [
        {"record_date": "2026-11-25", "tot_pub_debt_out_amt": "1", "meta": None},
    ], "meta": {"total-count": 1}})
    result = _run(TAUCFunction(FunctionDeps(extras={"treasury_direct": client})).execute(
        action="fiscal", dataset="debt_to_the_penny",
    ))
    assert result.data["truncated"] is False
    assert result.warnings == []
