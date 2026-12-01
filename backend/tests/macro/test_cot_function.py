"""COT — CFTC Commitments of Traders: registration, honesty and calculation contract.

The CFTC API is never called: a fake adapter serves the weekly rows the real
Socrata payload would carry (newest first, as the adapter returns them).
"""

from __future__ import annotations

import asyncio
import datetime as dt
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro.cftc_cot_adapter import CotProviderError
from showme.engine.functions.macro import _cot_math as math_mod
from showme.engine.functions.macro.cot import COTFunction, LOOKBACK_WEEKS
from showme.manifest.registry import REGISTRY
from showme.manifest.seeds.cot_seed import cot as cot_manifest


def _raw(
    date: dt.date,
    *,
    comm_long: Any = 100,
    comm_short: Any = 50,
    spec_long: Any = 300,
    spec_short: Any = 100,
    oi: Any = 1000,
) -> dict[str, Any]:
    return {
        "report_date_as_yyyy_mm_dd": f"{date.isoformat()}T00:00:00.000",
        "market_and_exchange_names": "GOLD - COMMODITY EXCHANGE INC.",
        "commodity_name": "GOLD",
        "open_interest_all": "" if oi is None else str(oi),
        "prod_merc_positions_long": "" if comm_long is None else str(comm_long),
        "prod_merc_positions_short": "" if comm_short is None else str(comm_short),
        "m_money_positions_long_all": "" if spec_long is None else str(spec_long),
        "m_money_positions_short_all": "" if spec_short is None else str(spec_short),
    }


def _weeks_desc(count: int, latest: dt.date = dt.date(2026, 11, 17)) -> list[dt.date]:
    return [latest - dt.timedelta(weeks=i) for i in range(count)]


class FakeAdapter:
    """Serves canned rows; ``error`` makes every call fail like an unreachable API."""

    def __init__(
        self,
        history: list[dict[str, Any]] | None = None,
        *,
        search: list[dict[str, Any]] | None = None,
        error: Exception | None = None,
        state: str = "fresh",
    ) -> None:
        self.history = history or []
        self.search_rows = search or []
        self.error = error
        self.state = state
        self.calls: list[tuple[str, Any]] = []

    async def market_history(self, report_type: str, code: str, limit: int) -> tuple[list[dict[str, Any]], str]:
        self.calls.append(("history", (report_type, code, limit)))
        if self.error is not None:
            raise self.error
        return self.history[:limit], self.state

    async def search_markets(self, report_type: str, text: str) -> tuple[list[dict[str, Any]], str]:
        self.calls.append(("search", (report_type, text)))
        if self.error is not None:
            raise self.error
        return self.search_rows, self.state


class ForbiddenAdapter:
    """Fails the test if the handler reaches the provider when it must not."""

    async def market_history(self, *_args: Any) -> Any:  # pragma: no cover - must not run
        raise AssertionError("provider must not be called for invalid input")

    async def search_markets(self, *_args: Any) -> Any:  # pragma: no cover - must not run
        raise AssertionError("provider must not be called for invalid input")


def _run(fn: COTFunction, **params: Any) -> dict[str, Any]:
    return asyncio.run(fn.execute(**params)).data


def _fn(adapter: Any) -> COTFunction:
    fn = COTFunction()
    fn._cot_adapter = adapter  # type: ignore[attr-defined]
    return fn


def test_function_is_registered_for_the_catalog() -> None:
    assert FunctionRegistry.get("COT") is not None
    assert FunctionRegistry.get("cot") is COTFunction


def test_function_carries_a_one_line_description() -> None:
    assert COTFunction.description
    assert "\n" not in COTFunction.description


def test_manifest_is_registered_and_declares_only_read_inputs() -> None:
    assert "COT" in REGISTRY
    manifest = REGISTRY.get("COT")
    assert manifest.code == "COT"
    assert manifest.code == cot_manifest.code
    declared = {spec.name for spec in manifest.inputs}
    assert declared == {"market", "query", "report_type", "lookback"}


def test_normalised_week_has_null_net_when_a_leg_is_missing() -> None:
    rows = [_raw(dt.date(2026, 11, 17), spec_short=None)]
    data = _run(_fn(FakeAdapter(rows)), market="088691", report_type="disaggregated")
    latest = data["latest"]
    assert latest["speculative_short"] is None
    assert latest["speculative_net"] is None
    assert latest["commercial_net"] == 50


def test_missing_open_interest_is_null_not_zero() -> None:
    rows = [_raw(dt.date(2026, 11, 17), oi=None)]
    data = _run(_fn(FakeAdapter(rows)), market="088691", report_type="disaggregated")
    assert data["latest"]["open_interest"] is None


def test_week_on_week_change_is_null_for_the_first_served_week() -> None:
    dates = _weeks_desc(3)
    rows = [_raw(d, spec_long=300 + 10 * i) for i, d in enumerate(dates)]
    data = _run(_fn(FakeAdapter(rows)), market="088691", report_type="disaggregated")
    first, second, last = data["history"][0], data["history"][1], data["history"][-1]
    assert first["speculative_net_chg"] is None
    # Rows are newest-first, so the older week carries the larger value: going forward the net falls by 10.
    assert second["speculative_net_chg"] == -10
    assert last["speculative_net_chg"] == -10


def test_history_is_chronological_and_deduplicated_by_date() -> None:
    dates = _weeks_desc(4)
    rows = [_raw(d) for d in dates] + [_raw(dates[0], spec_long=999)]
    data = _run(_fn(FakeAdapter(rows)), market="088691", report_type="disaggregated")
    served = [row["date"] for row in data["history"]]
    assert served == sorted(served)
    assert len(served) == len(set(served)) == 4


def test_percentile_is_withheld_below_fifty_two_weeks() -> None:
    dates = _weeks_desc(30)
    rows = [_raw(d) for d in dates]
    data = _run(_fn(FakeAdapter(rows)), market="088691", report_type="disaggregated")
    sentiment = data["sentiment"]
    assert sentiment["commercial"]["percentile"] is None
    assert sentiment["speculative"]["percentile"] is None
    assert sentiment["commercial"]["bias"].endswith("insufficient history")
    assert sentiment["note"] and "30 weeks" in sentiment["note"]


def test_percentile_ranks_the_latest_net_over_three_years() -> None:
    # Speculator net rises every week, so the latest week is the highest in the window.
    dates = _weeks_desc(200)
    rows = [_raw(d, spec_long=1000 - i, spec_short=0) for i, d in enumerate(dates)]
    data = _run(_fn(FakeAdapter(rows)), market="088691", report_type="disaggregated", lookback="MAX")
    spec = data["sentiment"]["speculative"]
    assert spec["percentile"] == 100.0
    assert spec["sample_weeks"] == math_mod.PERCENTILE_WINDOW_WEEKS
    assert spec["window_weeks"] == math_mod.PERCENTILE_WINDOW_WEEKS
    assert spec["bias"] == "net long, crowded long end"
    assert spec["reading"] == "trend bullish"


def test_side_comes_from_the_sign_not_the_percentile() -> None:
    # A net short at the top of its range is still net short (QA: -4,591 read "net long").
    assert math_mod.commercial_read(100.0, -4591)["bias"] == "net short, top of 3-year range"
    assert math_mod.commercial_read(100.0, -4591)["reading"] == "contrarian bearish"
    # A net long in the lower part of its range is still net long (QA: 102,942 read "net short").
    assert math_mod.speculative_read(20.5, 102942)["bias"] == "net long, leaning short"
    assert math_mod.speculative_read(10.0, 5000)["bias"] == "net long, crowded short end"
    assert math_mod.speculative_read(None, 5000)["bias"] == "net long, insufficient history"


def test_commercial_reading_is_contrarian_at_the_extremes() -> None:
    assert math_mod.commercial_read(90.0)["reading"] == "contrarian bearish"
    assert math_mod.commercial_read(10.0)["reading"] == "contrarian bullish"
    assert math_mod.commercial_read(50.0)["reading"] == "contrarian neutral"
    assert math_mod.commercial_read(None)["bias"] == "insufficient history"


def test_lookback_limits_the_served_history_and_fetches_three_years_at_least() -> None:
    adapter = FakeAdapter([_raw(d) for d in _weeks_desc(300)])
    data = _run(_fn(adapter), market="088691", report_type="disaggregated", lookback="1Y")
    assert len(data["history"]) == LOOKBACK_WEEKS["1Y"]
    _, (_, _, limit) = adapter.calls[0]
    assert limit == max(LOOKBACK_WEEKS["1Y"], math_mod.PERCENTILE_WINDOW_WEEKS)


def test_report_envelope_names_source_and_as_of() -> None:
    rows = [_raw(d) for d in _weeks_desc(10)]
    data = _run(_fn(FakeAdapter(rows)), market="088691", report_type="legacy")
    assert data["status"] == "ok"
    assert data["as_of"] == _weeks_desc(1)[0].isoformat()
    assert "6dca-aqww" in data["source"]
    assert data["report_type"] == "legacy"
    assert data["group_labels"]["commercial"]


def test_unpublished_market_is_empty_and_flagged_not_zeroed() -> None:
    data = _run(_fn(FakeAdapter([])), market="088691", report_type="tff")
    assert data["status"] == "empty"
    assert data["not_published"] is True
    assert data["history"] == []
    assert data["sentiment"] is None


def test_provider_outage_is_provider_unavailable_with_no_rows() -> None:
    data = _run(_fn(FakeAdapter(error=CotProviderError("CFTC down"))), market="088691")
    assert data["status"] == "provider_unavailable"
    assert "CFTC down" in data["reason"]
    assert data["history"] == []
    assert data["latest"] is None


def test_stale_cache_is_served_with_a_warning_naming_its_report_date() -> None:
    rows = [_raw(d) for d in _weeks_desc(5)]
    result = asyncio.run(_fn(FakeAdapter(rows, state="stale")).execute(market="088691"))
    assert result.data["status"] == "ok"
    assert result.metadata["data_mode"] == "cached_snapshot"
    assert result.warnings and "cached report" in result.warnings[0]
    assert result.data["as_of"] in result.warnings[0]


def test_invalid_market_code_is_input_error_without_a_provider_call() -> None:
    data = _run(_fn(ForbiddenAdapter()), market="GOLD!!")
    assert data["status"] == "input_error"
    assert data["history"] == []


def test_invalid_report_type_is_input_error_without_a_provider_call() -> None:
    data = _run(_fn(ForbiddenAdapter()), market="088691", report_type="weekly")
    assert data["status"] == "input_error"


def test_invalid_lookback_is_input_error_without_a_provider_call() -> None:
    data = _run(_fn(ForbiddenAdapter()), market="088691", lookback="2Y")
    assert data["status"] == "input_error"


def test_search_mode_lists_unique_market_codes() -> None:
    search_rows = [
        {"cftc_contract_market_code": "088691", "market_and_exchange_names": "GOLD - COMMODITY EXCHANGE INC.", "commodity_name": "GOLD"},
        {"cftc_contract_market_code": "088691", "market_and_exchange_names": "GOLD - COMMODITY EXCHANGE INC.", "commodity_name": "GOLD"},
        {"cftc_contract_market_code": "13874A", "market_and_exchange_names": "E-MINI S&P 500", "commodity_name": "STOCK INDICES"},
    ]
    adapter = FakeAdapter(search=search_rows)
    data = _run(_fn(adapter), query="gold ")
    assert data["mode"] == "search"
    assert data["status"] == "ok"
    assert [m["code"] for m in data["search"]] == ["088691", "13874A"]
    assert adapter.calls[0] == ("search", ("disaggregated", "GOLD"))


def test_search_text_is_sanitised_before_reaching_soql() -> None:
    adapter = FakeAdapter(search=[])
    data = _run(_fn(adapter), query="x' OR 1=1 --")
    _, (_, text) = adapter.calls[0]
    assert "'" not in text and "=" not in text
    assert data["status"] == "empty"


def test_search_needs_two_characters() -> None:
    data = _run(_fn(ForbiddenAdapter()), query="g")
    assert data["status"] == "input_error"


def test_search_with_no_matches_is_empty_not_an_error() -> None:
    data = _run(_fn(FakeAdapter(search=[])), query="zzzz")
    assert data["status"] == "empty"
    assert data["search"] == []


def test_search_outage_is_provider_unavailable() -> None:
    data = _run(_fn(FakeAdapter(error=CotProviderError("timeout"))), query="gold")
    assert data["status"] == "provider_unavailable"
    assert data["search"] == []


def test_missing_market_defaults_to_gold_for_the_table() -> None:
    adapter = FakeAdapter([_raw(d) for d in _weeks_desc(3)])
    data = _run(_fn(adapter))
    assert data["status"] == "ok"
    assert data["market"]["code"] == "088691"


def test_tff_report_reads_dealer_and_leveraged_fund_legs() -> None:
    raw = {
        "report_date_as_yyyy_mm_dd": "2026-11-17T00:00:00.000",
        "market_and_exchange_names": "EURO FX",
        "commodity_name": "CURRENCY",
        "open_interest_all": "500",
        "dealer_positions_long_all": "120",
        "dealer_positions_short_all": "80",
        "lev_money_positions_long": "200",
        "lev_money_positions_short": "260",
    }
    data = _run(_fn(FakeAdapter([raw])), market="099741", report_type="tff")
    assert data["latest"]["commercial_net"] == 40
    assert data["latest"]["speculative_net"] == -60
    assert data["group_labels"]["speculative"] == "Leveraged funds (speculators)"


@pytest.mark.parametrize("report_type", ["legacy", "disaggregated", "tff"])
def test_every_report_type_is_queried_against_its_own_dataset(report_type: str) -> None:
    adapter = FakeAdapter([_raw(d) for d in _weeks_desc(2)])
    data = _run(_fn(adapter), market="088691", report_type=report_type)
    assert data["report_type"] == report_type
    assert data["status"] == "ok"


def test_stale_market_search_is_flagged_with_a_warning() -> None:
    search_rows = [
        {
            "cftc_contract_market_code": "088691",
            "market_and_exchange_names": "GOLD - COMMODITY EXCHANGE INC.",
            "commodity_name": "GOLD",
        }
    ]
    result = asyncio.run(_fn(FakeAdapter(search=search_rows, state="stale")).execute(query="gold"))
    assert result.data["status"] == "ok"
    assert result.metadata["data_mode"] == "cached_snapshot"
    assert result.warnings and "cached market search" in result.warnings[0]


def test_latest_week_with_a_missing_leg_is_not_published_not_short_history() -> None:
    dates = _weeks_desc(60)
    rows = [_raw(dates[0], comm_long=None)] + [_raw(d) for d in dates[1:]]
    data = _run(_fn(FakeAdapter(rows)), market="088691")
    comm = data["sentiment"]["commercial"]
    assert comm["net"] is None
    assert comm["bias"] == "not published"
    assert comm["percentile"] is None
    assert data["sentiment"]["speculative"]["bias"] != "not published"
