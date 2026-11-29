"""TRDF — UN Comtrade trade flows. The network is always mocked.

Covers ranking and gap handling, year-on-year, honest provider and empty states,
input validation, the commodity breakdown, the disk cache and the 429 retry.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

import httpx
import pytest

from showme.engine.data_sources.macro import comtrade_adapter as comtrade
from showme.engine.functions.macro.trdf import TRDFFunction

PARTNER_AREAS = {
    "results": [
        {"id": 0, "text": "World", "PartnerCodeIsoAlpha3": "WLD"},
        {"id": 4, "text": "Afghanistan", "PartnerCodeIsoAlpha3": "AFG"},
        {"id": 156, "text": "China", "PartnerCodeIsoAlpha3": "CHN"},
        {"id": 276, "text": "Germany", "PartnerCodeIsoAlpha3": "DEU"},
        {"id": 842, "text": "USA", "PartnerCodeIsoAlpha3": "USA"},
    ]
}
HS_REFERENCE = {
    "results": [
        {"id": "TOTAL", "text": "Total - All H6 commodities", "aggrLevel": 0},
        {"id": "01", "text": "Live animals", "aggrLevel": 2},
        {"id": "27", "text": "Mineral fuels", "aggrLevel": 2},
        {"id": "84", "text": "Machinery", "aggrLevel": 2},
    ]
}


def _row(partner: int, flow: str, value: float | None, cmd: str = "TOTAL") -> dict[str, Any]:
    return {"partnerCode": partner, "flowCode": flow, "primaryValue": value, "cmdCode": cmd}


CURRENT_ROWS = [
    _row(0, "X", 100.0), _row(0, "M", 200.0),
    _row(4, "X", 10.0), _row(4, "M", 5.0),
    _row(156, "X", 30.0), _row(156, "M", 60.0),
    _row(276, "X", 20.0), _row(276, "M", None),
]
PRIOR_ROWS = [
    _row(0, "X", 90.0), _row(0, "M", 180.0),
    _row(156, "X", 25.0), _row(156, "M", 50.0),
]
CHAPTER_ROWS = [
    _row(0, "X", 5.0, "84"), _row(0, "M", 9.0, "84"),
    _row(0, "X", 1.0, "01"), _row(0, "M", None, "01"),
    _row(0, "X", 7.0, "27"), _row(0, "M", 2.0, "27"),
]


class FakeComtrade:
    """Stand-in for the HTTP layer. ``years`` maps a period to its rows; None means rate limited.

    AG2 (chapter) requests answer ``chapters``. A period that is not in ``years`` answers HTTP 400.
    """

    def __init__(self, *, years=None, chapters=None, areas=PARTNER_AREAS, hs=HS_REFERENCE):
        self.years = {2023: CURRENT_ROWS, 2022: PRIOR_ROWS} if years is None else years
        self.chapters = CHAPTER_ROWS if chapters is None else chapters
        self.areas = areas
        self.hs = hs
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def __call__(self, url: str, params: dict[str, Any]):
        self.calls.append((url, dict(params)))
        if url == comtrade.PARTNER_AREAS_URL:
            return (self.areas, None) if self.areas is not None else (None, "comtrade HTTP 503")
        if url == comtrade.HS_REFERENCE_URL:
            return (self.hs, None) if self.hs is not None else (None, "comtrade HTTP 503")
        if url != comtrade.PREVIEW_URL:
            raise AssertionError(f"unexpected url {url}")
        if params["cmdCode"] == "AG2":
            return {"data": self.chapters, "error": ""}, None
        period = params["period"]
        if period not in self.years:
            return None, "comtrade HTTP 400"
        rows = self.years[period]
        if rows is None:
            return None, "comtrade rate limited (HTTP 429)"
        return {"data": rows, "error": ""}, None


@pytest.fixture(autouse=True)
def _isolated_cache(tmp_path, monkeypatch):
    monkeypatch.setattr(comtrade, "cache_dir", lambda: tmp_path / "comtrade-cache")
    monkeypatch.setattr(comtrade, "MIN_GAP_S", 0)
    monkeypatch.setattr(comtrade, "RETRY_WAIT_S", 0)


def _fake(monkeypatch, fake: FakeComtrade) -> FakeComtrade:
    monkeypatch.setattr(comtrade, "_http_get_json", fake)
    return fake


def _run(**params) -> Any:
    import asyncio

    return asyncio.run(TRDFFunction().execute(**params))


def _partner(data, code):
    return next(row for row in data["partners"] if row["partner_code"] == code)


def test_ranks_partners_by_total_excluding_world_and_computes_share(monkeypatch):
    _fake(monkeypatch, FakeComtrade())
    result = _run(reporter="USA", year=2023, flow="both")
    data = result.data

    assert data["status"] == "ok"
    assert data["reporter"] == {"code": 842, "iso3": "USA", "name": "USA"}
    assert [row["partner_code"] for row in data["partners"]] == [156, 4, 276]  # Germany total is a gap, sorted last
    assert all(row["partner_code"] != 0 for row in data["partners"])
    china = _partner(data, 156)
    assert china["partner"] == "China"
    assert china["iso3"] == "CHN"
    assert china["total_usd"] == 90.0
    assert china["balance_usd"] == -30.0
    assert china["share"] == pytest.approx(90.0 / 300.0)
    assert china["yoy"] == pytest.approx(90.0 / 75.0 - 1)
    assert data["totals"]["total_usd"] == 300.0
    assert data["totals"]["prior_total_usd"] == 270.0
    assert result.sources == ["un_comtrade:preview"]
    assert data["as_of"] == "2023"


def test_missing_import_is_a_gap_not_a_zero(monkeypatch):
    _fake(monkeypatch, FakeComtrade())
    germany = _partner(_run(reporter="USA", year=2023).data, 276)
    assert germany["exports_usd"] == 20.0
    assert germany["imports_usd"] is None
    assert germany["total_usd"] is None
    assert germany["balance_usd"] is None
    assert germany["share"] is None
    assert germany["yoy"] is None


def test_exports_flow_ranks_by_exports_and_shares_against_world_exports(monkeypatch):
    _fake(monkeypatch, FakeComtrade())
    data = _run(reporter="USA", year=2023, flow="exports").data
    assert [row["partner_code"] for row in data["partners"]] == [156, 276, 4]
    assert _partner(data, 156)["share"] == pytest.approx(30.0 / 100.0)
    assert data["flow"] == "exports"


def test_single_flow_keeps_total_balance_and_yoy_and_fetches_both_flows(monkeypatch):
    fake = _fake(monkeypatch, FakeComtrade())
    data = _run(reporter="USA", year=2023, flow="exports").data
    china = _partner(data, 156)
    assert china["total_usd"] == 90.0
    assert china["balance_usd"] == -30.0
    assert china["yoy"] == pytest.approx(90.0 / 75.0 - 1)
    preview_flows = {
        params["flowCode"]
        for url, params in fake.calls
        if url == comtrade.PREVIEW_URL and params["cmdCode"] == "TOTAL"
    }
    assert preview_flows == {"X,M"}


def test_top_n_limits_rows_but_keeps_the_full_count(monkeypatch):
    _fake(monkeypatch, FakeComtrade())
    data = _run(reporter="USA", year=2023, top_n=1).data
    assert len(data["partners"]) == 1
    assert data["partner_count"] == 3


def test_missing_prior_year_leaves_yoy_null_and_warns(monkeypatch):
    _fake(monkeypatch, FakeComtrade(years={2023: CURRENT_ROWS}))
    result = _run(reporter="USA", year=2023)
    assert result.data["status"] == "ok"
    assert result.data["yoy_status"] == "unavailable"
    assert _partner(result.data, 156)["yoy"] is None
    assert any("Year-on-year" in warning for warning in result.warnings)


def test_rate_limited_current_year_is_provider_unavailable_not_zeros(monkeypatch):
    _fake(monkeypatch, FakeComtrade(years={2023: None, 2022: PRIOR_ROWS}))
    result = _run(reporter="USA", year=2023)
    assert result.data["status"] == "provider_unavailable"
    assert "rate limited" in result.data["reason"]
    assert result.data["partners"] == []
    assert result.data["totals"] is None
    assert result.sources == []


def test_empty_year_is_no_data_with_honest_reason(monkeypatch):
    _fake(monkeypatch, FakeComtrade(years={2023: [], 2022: PRIOR_ROWS}))
    result = _run(reporter="USA", year=2023)
    assert result.data["status"] == "no_data"
    assert "may not be published yet" in result.data["reason"]
    assert result.data["partners"] == []


def test_commodity_breakdown_is_sorted_with_names_and_gaps(monkeypatch):
    _fake(monkeypatch, FakeComtrade())
    chapters = _run(reporter="USA", year=2023).data["commodities"]
    assert [row["code"] for row in chapters] == ["84", "27", "01"]
    assert chapters[0]["name"] == "Machinery"
    assert chapters[0]["total_usd"] == 14.0
    assert chapters[2]["imports_usd"] is None
    assert chapters[2]["total_usd"] is None


def test_commodity_filter_requests_that_chapter_and_names_it(monkeypatch):
    fake = _fake(monkeypatch, FakeComtrade())
    data = _run(reporter="USA", year=2023, commodity="84").data
    preview_calls = [params for url, params in fake.calls if url == comtrade.PREVIEW_URL]
    assert preview_calls[0]["cmdCode"] == "84"
    assert data["commodity_name"] == "Machinery"


def test_chapter_request_is_world_only_and_aggregated(monkeypatch):
    fake = _fake(monkeypatch, FakeComtrade())
    _run(reporter="USA", year=2023)
    chapter_call = next(params for url, params in fake.calls if params.get("cmdCode") == "AG2")
    assert chapter_call["partnerCode"] == 0
    assert chapter_call["flowCode"] == "X,M"


def test_default_year_is_two_years_back(monkeypatch):
    # Comtrade publishes annual data with a lag of well over a year.
    expected = datetime.now(UTC).year - 2
    _fake(monkeypatch, FakeComtrade(years={expected: CURRENT_ROWS, expected - 1: PRIOR_ROWS}))
    data = _run(reporter="USA").data
    assert data["status"] == "ok"
    assert data["year"] == expected
    assert data["prior_year"] == expected - 1


@pytest.mark.parametrize(
    ("params", "needle"),
    [
        ({"reporter": "USA", "year": 2023, "flow": "sideways"}, "Flow must be"),
        ({"reporter": "USA", "year": 2023, "commodity": "ABC"}, "Commodity must be"),
        ({"reporter": "USA", "year": 1800}, "Year must be"),
        ({"reporter": "ZZZ", "year": 2023}, "Unknown reporter"),
    ],
)
def test_bad_inputs_are_input_errors_before_any_call(monkeypatch, params, needle):
    fake = _fake(monkeypatch, FakeComtrade())
    result = _run(**params)
    assert result.data["status"] == "input_error"
    assert needle in result.data["reason"]
    assert result.data["partners"] == []
    preview_calls = [url for url, _ in fake.calls if url == comtrade.PREVIEW_URL]
    assert preview_calls == []


def test_numeric_reporter_works_without_the_country_table(monkeypatch):
    _fake(monkeypatch, FakeComtrade(areas=None, hs=None))
    result = _run(reporter="842", year=2023)
    assert result.data["status"] == "ok"
    assert result.data["reporter"]["code"] == 842
    assert result.data["reporter"]["iso3"] is None
    assert any("Partner names unavailable" in warning for warning in result.warnings)


def test_iso_reporter_without_the_country_table_is_unavailable(monkeypatch):
    _fake(monkeypatch, FakeComtrade(areas=None))
    result = _run(reporter="USA", year=2023)
    assert result.data["status"] == "provider_unavailable"
    assert "numeric UN M49 code" in result.data["reason"]


def test_second_identical_request_is_served_from_cache(monkeypatch):
    fake = _fake(monkeypatch, FakeComtrade())
    _run(reporter="USA", year=2023)
    first_calls = len(fake.calls)
    second = _run(reporter="USA", year=2023)
    assert len(fake.calls) == first_calls  # every reference and preview answer came from disk
    assert second.data["cached"] is True
    assert second.data["status"] == "ok"


def test_empty_or_failed_answers_are_not_cached(monkeypatch):
    fake = _fake(monkeypatch, FakeComtrade(years={2023: None, 2022: PRIOR_ROWS}))
    _run(reporter="USA", year=2023)
    first = len([1 for url, _ in fake.calls if url == comtrade.PREVIEW_URL])
    _run(reporter="USA", year=2023)
    second = len([1 for url, _ in fake.calls if url == comtrade.PREVIEW_URL])
    assert second > first  # the failed year is asked again rather than remembered


def _transport_client(monkeypatch, handler):
    real = httpx.AsyncClient

    def factory(**kwargs):
        return real(transport=httpx.MockTransport(handler), **kwargs)

    monkeypatch.setattr(comtrade.httpx, "AsyncClient", factory)


def test_http_429_is_retried_once_then_succeeds(monkeypatch):
    import asyncio

    calls = {"n": 0}

    def handler(request):
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(429, json={"message": "Rate limit is exceeded"})
        return httpx.Response(200, json={"data": CURRENT_ROWS, "error": ""})

    _transport_client(monkeypatch, handler)
    payload, error = asyncio.run(comtrade._http_get_json(comtrade.PREVIEW_URL, {"period": 2023}))
    assert error is None
    assert payload["data"] == CURRENT_ROWS
    assert calls["n"] == 2


def test_persistent_429_reports_rate_limit(monkeypatch):
    import asyncio

    _transport_client(monkeypatch, lambda request: httpx.Response(429, json={"message": "slow down"}))
    payload, error = asyncio.run(comtrade._http_get_json(comtrade.PREVIEW_URL, {"period": 2023}))
    assert payload is None
    assert "429" in error


def test_unreachable_provider_is_reported(monkeypatch):
    import asyncio

    def handler(request):
        raise httpx.ConnectError("no route", request=request)

    _transport_client(monkeypatch, handler)
    payload, error = asyncio.run(comtrade._http_get_json(comtrade.PREVIEW_URL, {"period": 2023}))
    assert payload is None
    assert "unreachable" in error


def test_seed_is_discoverable_with_the_trdf_code():
    from showme.manifest.seeds.trdf_seed import trdf

    assert trdf.code == "TRDF"
    assert trdf.provider_chain.primary == "un_comtrade"


def test_reporter_iso3_prefers_the_current_area_over_a_historical_one():
    from showme.engine.functions.macro.trdf import _partner_directory

    rows = [
        {"id": 842, "text": "USA", "PartnerCodeIsoAlpha3": "USA", "entryExpiredDate": None},
        {"id": 841, "text": "USA and Puerto Rico (...1980)", "PartnerCodeIsoAlpha3": "USA", "entryExpiredDate": "1980-12-31"},
    ]
    by_iso3, _names, _iso = _partner_directory(rows)
    assert by_iso3["USA"] == 842


def test_top_n_above_the_old_cap_returns_every_partner_for_show_all(monkeypatch):
    _fake(monkeypatch, FakeComtrade())
    data = _run(reporter="USA", year=2023, top_n=300).data
    assert data["top_n"] == 300
    assert len(data["partners"]) == data["partner_count"] == 3


def test_top_n_is_clamped_to_the_all_partners_ceiling(monkeypatch):
    _fake(monkeypatch, FakeComtrade())
    data = _run(reporter="USA", year=2023, top_n=5000).data
    assert data["top_n"] == 300


def test_top_n_defaults_to_fifteen_when_absent(monkeypatch):
    _fake(monkeypatch, FakeComtrade())
    assert _run(reporter="USA", year=2023).data["top_n"] == 15
