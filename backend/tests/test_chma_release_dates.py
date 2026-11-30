"""CHMA release dates from the NBS release list: title matching, page states, cache and gaps.

No test reaches the network. The list pages are the recorded one-page excerpt
(tests/fixtures/macro_w3/cn/nbs_zxfb_index_sample.html) or small in-test pages, and the
page reader is replaced. The disk cache is isolated per test.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro import govdata_adapter as gd
from showme.engine.data_sources.macro import nbs_release_calendar as nbs
from showme.engine.functions.macro import chma
from showme.engine.functions.macro.chma import CHMAFunction, SERIES_SPECS, build_series

FIX = Path(__file__).parent / "fixtures" / "macro_w3" / "cn"
SAMPLE = (FIX / "nbs_zxfb_index_sample.html").read_text(encoding="utf-8")


@pytest.fixture(autouse=True)
def _isolated_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gd, "CACHE_DIR", tmp_path / "cache")


def _li(title: str, date: str) -> str:
    return (
        f"<li><a class=\"fl pc_1600\" href=\"#\" target=\"_blank\" title='{title}'>{title}</a>"
        f"<span>\n  {date}\n</span></li>"
    )


def _page(items: list[tuple[str, str]], pages: int) -> str:
    body = "\n".join(_li(title, date) for title, date in items)
    return f'<ul>{body}</ul><script>createPageHTML({pages}, 0, "index", "html");</script>'


def _pages(monkeypatch: pytest.MonkeyPatch, answers: dict[int, tuple[str | None, str | None]]) -> None:
    async def fake(index: int, *_client: Any) -> tuple[str | None, str | None]:
        return answers.get(index, (None, "HTTP 404"))

    monkeypatch.setattr(nbs, "_get_page", fake)


def _sample_only(monkeypatch: pytest.MonkeyPatch) -> None:
    _pages(monkeypatch, {0: (SAMPLE, None)})


# ── title matching ───────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("title", "expected"),
    [
        ("2026年10月份居民消费价格同比上涨0.7%", ("cpi", 2026, 10)),
        ("2021年12月份工业生产者出厂价格同比上涨10.3% 环比下降1.2%", ("ppi", 2021, 12)),
        ("2026年11月中国采购经理指数运行情况", ("pmi", 2026, 11)),
        ("2026年三季度国内生产总值初步核算结果", ("gdp", 2026, 9)),
        ("2022年二季度和上半年国内生产总值初步核算结果", ("gdp", 2022, 6)),
        ("2021年四季度和全年国内生产总值（GDP）初步核算结果", ("gdp", 2021, 12)),
        ("2022年一季度国内生产总值初步核算结果", ("gdp", 2022, 3)),
    ],
)
def test_classify_title_maps_the_report_month(title: str, expected: tuple[str, int, int]) -> None:
    assert nbs.classify_title(title) == expected


@pytest.mark.parametrize(
    "title",
    [
        "2026年三季度全国规模以上工业产能利用率为73.1%",
        "10月份国民经济运行总体平稳、向新向优",
        "2021年我国“三新”经济增加值相当于国内生产总值的比重为17.25%",
        "2026年8月份70个大中城市商品住宅销售价格变动情况",
    ],
)
def test_classify_title_ignores_releases_that_are_not_these_reports(title: str) -> None:
    assert nbs.classify_title(title) is None


def test_build_index_keeps_the_earliest_release_of_a_month() -> None:
    index = nbs.build_index([
        {"date": "2026-11-20", "title": "2026年10月份居民消费价格更正"},
        {"date": "2026-11-09", "title": "2026年10月份居民消费价格同比上涨0.7%"},
    ])
    assert index == {("cpi", 2026, 10): "2026-11-09"}


def test_parse_list_page_reads_items_and_the_pager_count() -> None:
    page = nbs.parse_list_page(SAMPLE)
    assert page["pages"] == 1
    assert len(page["items"]) == 12
    assert page["items"][0] == {
        "date": "2026-11-09",
        "title": "2026年10月份居民消费价格同比上涨0.7%",
    }


# ── the release index ────────────────────────────────────────────────────


def test_fetch_release_index_dates_the_matched_months(monkeypatch: pytest.MonkeyPatch) -> None:
    _sample_only(monkeypatch)
    result = asyncio.run(nbs.fetch_release_index())
    assert result["status"] == "ok"
    assert result["reason"] is None
    assert (result["pages_read"], result["pages_total"]) == (1, 1)
    assert nbs.release_date_for(result["index"], "cpi", 2026, 10) == "2026-11-09"
    assert nbs.release_date_for(result["index"], "ppi", 2026, 10) == "2026-11-09"
    assert nbs.release_date_for(result["index"], "pmi", 2026, 11) == "2026-11-30"
    assert nbs.release_date_for(result["index"], "gdp", 2026, 9) == "2026-10-20"
    assert nbs.release_date_for(result["index"], "cpi", 2026, 8) is None
    assert result["covers_from"] == "2026-07-16"
    assert result["as_of"] == "2026-11-30"
    assert result["source"] == nbs.SOURCE_LABEL


def test_a_failed_page_is_a_partial_list_that_names_the_pages_read(monkeypatch: pytest.MonkeyPatch) -> None:
    _pages(monkeypatch, {
        0: (_page([("2026年10月份居民消费价格同比上涨0.7%", "2026-11-09")], pages=3), None),
        1: (None, "HTTP 500"),
        2: (_page([("2026年9月份居民消费价格同比上涨0.9%", "2026-10-14")], pages=3), None),
    })
    result = asyncio.run(nbs.fetch_release_index())
    assert result["status"] == "partial"
    assert (result["pages_read"], result["pages_total"]) == (2, 3)
    assert "read 2 of 3 NBS list pages" in result["reason"]
    assert "HTTP 500" in result["reason"]
    assert nbs.release_date_for(result["index"], "cpi", 2026, 9) == "2026-10-14"


def test_an_unreadable_first_page_is_unavailable_with_no_dates(monkeypatch: pytest.MonkeyPatch) -> None:
    _pages(monkeypatch, {0: (None, "HTTP 503")})
    result = asyncio.run(nbs.fetch_release_index())
    assert result["status"] == "unavailable"
    assert "HTTP 503" in result["reason"]
    assert result["index"] == {}
    assert result["pages_read"] == 0


def test_a_page_with_no_release_items_is_not_read_as_an_empty_list(monkeypatch: pytest.MonkeyPatch) -> None:
    _pages(monkeypatch, {0: ("<html>maintenance</html>", None)})
    result = asyncio.run(nbs.fetch_release_index())
    assert result["status"] == "unavailable"
    assert "no release items" in result["reason"]


def test_pages_read_in_one_call_are_cached_and_not_fetched_again(monkeypatch: pytest.MonkeyPatch) -> None:
    _sample_only(monkeypatch)
    first = asyncio.run(nbs.fetch_release_index())
    assert first["from_cache"] is False

    async def no_network(index: int, *_client: Any) -> tuple[str | None, str | None]:
        raise AssertionError("a cached page must not be fetched again")

    monkeypatch.setattr(nbs, "_get_page", no_network)
    second = asyncio.run(nbs.fetch_release_index())
    assert second["status"] == "ok"
    assert second["from_cache"] is True
    assert nbs.release_date_for(second["index"], "cpi", 2026, 10) == "2026-11-09"


def test_the_time_budget_stops_slow_pages_and_keeps_the_ones_read(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(nbs, "BUDGET_S", 0.05)

    async def slow(index: int, *_client: Any) -> tuple[str | None, str | None]:
        if index == 0:
            return _page([("2026年10月份居民消费价格同比上涨0.7%", "2026-11-09")], pages=2), None
        await asyncio.sleep(1.0)
        return _page([], pages=2), None

    monkeypatch.setattr(nbs, "_get_page", slow)
    result = asyncio.run(nbs.fetch_release_index())
    assert result["status"] == "partial"
    assert "not read within" in result["reason"]
    assert nbs.release_date_for(result["index"], "cpi", 2026, 10) == "2026-11-09"


def test_page_urls_follow_the_nbs_numbering() -> None:
    assert nbs.page_url(0) == "https://www.stats.gov.cn/sj/zxfb/index.html"
    assert nbs.page_url(1) == "https://www.stats.gov.cn/sj/zxfb/index_1.html"
    assert nbs.page_url(66) == "https://www.stats.gov.cn/sj/zxfb/index_66.html"


# ── CHMA rows: a month is dated, or its gap is named ────────────────────


def _cpi_spec() -> dict[str, Any]:
    return next(s for s in SERIES_SPECS if s["key"] == "cpi")


def _cpi_rows() -> list[dict[str, Any]]:
    return [
        {"REPORT_DATE": "2026-03-01 00:00:00", "NATIONAL_SAME": 0.1},
        {"REPORT_DATE": "2026-08-01 00:00:00", "NATIONAL_SAME": 0.8},
        {"REPORT_DATE": "2026-10-01 00:00:00", "NATIONAL_SAME": 0.7},
    ]


def _release(status: str, *, index: dict[str, str] | None = None, covers_from: str | None = "2026-07-16") -> dict:
    return {"status": status, "index": index or {}, "covers_from": covers_from, "reason": None}


def test_a_dated_month_carries_the_nbs_release_date_and_a_state() -> None:
    release = _release("ok", index={"cpi|2026|10": "2026-11-09"})
    obs = {o["date"]: o for o in build_series(_cpi_spec(), _cpi_rows(), release)}
    assert obs["2026-10-01"]["release_date"] == "2026-11-09"
    assert obs["2026-10-01"]["release_date_state"] == "dated"


def test_a_month_the_complete_list_does_not_name_is_not_listed_not_guessed() -> None:
    release = _release("ok", index={"cpi|2026|10": "2026-11-09"})
    obs = {o["date"]: o for o in build_series(_cpi_spec(), _cpi_rows(), release)}
    assert obs["2026-08-01"]["release_date"] is None
    assert obs["2026-08-01"]["release_date_state"] == "not_listed"


def test_a_month_older_than_the_read_list_is_before_the_list_window() -> None:
    release = _release("ok", covers_from="2026-07-16")
    obs = {o["date"]: o for o in build_series(_cpi_spec(), _cpi_rows(), release)}
    assert obs["2026-03-01"]["release_date"] is None
    assert obs["2026-03-01"]["release_date_state"] == "before_list_window"


def test_a_partial_list_cannot_prove_a_month_is_not_listed() -> None:
    release = _release("partial", covers_from="2026-07-16")
    obs = {o["date"]: o for o in build_series(_cpi_spec(), _cpi_rows(), release)}
    assert obs["2026-08-01"]["release_date_state"] == "list_incomplete"
    assert obs["2026-03-01"]["release_date_state"] == "list_incomplete"


def test_no_release_list_is_named_as_unavailable_on_every_month() -> None:
    for release in (None, _release("unavailable", covers_from=None)):
        obs = build_series(_cpi_spec(), _cpi_rows(), release)
        assert all(o["release_date"] is None for o in obs)
        assert all(o["release_date_state"] == "list_unavailable" for o in obs)


def test_quarterly_gdp_is_keyed_by_its_quarter_end_month() -> None:
    gdp = next(s for s in SERIES_SPECS if s["key"] == "gdp")
    rows = [{"REPORT_DATE": "2026-09-01 00:00:00", "SUM_SAME": 4.6}]
    release = _release("ok", index={"gdp|2026|09": "2026-10-20"})
    obs = build_series(gdp, rows, release)
    assert obs[-1]["release_date"] == "2026-10-20"
    assert obs[-1]["release_date_state"] == "dated"


def test_pmi_series_share_the_pmi_release_date() -> None:
    spec = next(s for s in SERIES_SPECS if s["key"] == "pmi_non_manufacturing")
    rows = [{"REPORT_DATE": "2026-09-01 00:00:00", "NMAKE_INDEX": 50.2}]
    release = _release("ok", index={"pmi|2026|09": "2026-09-30"})
    obs = build_series(spec, rows, release)
    assert obs[-1]["release_date"] == "2026-09-30"


def test_chma_is_registered_and_its_result_names_the_release_list() -> None:
    assert FunctionRegistry.get("CHMA") is CHMAFunction
    assert chma.CHMAFunction.code == "CHMA"


def test_chma_payload_states_the_release_list_read(monkeypatch: pytest.MonkeyPatch) -> None:
    _sample_only(monkeypatch)
    release = asyncio.run(nbs.fetch_release_index())
    payload = chma._payload(
        status="ok", reason=None, series=[], fetched_at="2026-11-30T00:00:00+00:00",
        requested="all", from_cache=False, release=release,
    )
    calendar = payload["release_calendar"]
    assert calendar["status"] == "ok"
    assert calendar["pages_read"] == 1
    assert calendar["source"] == nbs.SOURCE_LABEL
    assert "index" not in calendar
