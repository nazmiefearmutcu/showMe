"""DEXP review fixes: pacing under concurrency, cards over the whole history,
period parsing for BLS quarters and half-years, BLS span limits, FRED search
fallback rows, truncation flags and comma-decimal refusal. Fully offline.
"""

from __future__ import annotations

import asyncio
import json
from datetime import date
from pathlib import Path
from typing import Any, Callable

import httpx
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro import explorer as dispatch
from showme.engine.data_sources.macro.explorer import bls, common
from showme.engine.functions.macro.dexp import _cards

FIX = Path(__file__).parent / "fixtures" / "dexp"
_REAL_PACE = common._pace


async def _no_pace(host: str, min_gap_s: float) -> None:  # noqa: ARG001
    return None


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    common.clear_cache()
    monkeypatch.setattr(common, "_pace", _no_pace)
    monkeypatch.setattr(common, "_TRANSPORT", None)
    for env in ("FRED_API_KEY", "BLS_API_KEY", "EIA_API_KEY"):
        monkeypatch.delenv(env, raising=False)
    yield
    common.clear_cache()


def _serve(monkeypatch, responder: Callable[[httpx.Request], httpx.Response]) -> list[httpx.Request]:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return responder(request)

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(handler))
    return seen


def _json(payload: Any) -> httpx.Response:
    return httpx.Response(200, json=payload)


def _fixture_json(name: str) -> dict[str, Any]:
    return json.loads((FIX / name).read_text(encoding="utf-8"))


def _execute(**params):
    return asyncio.run(FunctionRegistry.get("DEXP")().execute(None, **params))


# ---------------------------------------------------------------- pacing and parsing


def test_concurrent_calls_to_one_host_queue_instead_of_bursting(monkeypatch):
    monkeypatch.setattr(common, "_next_slot", {})
    waits: list[float] = []

    async def record_sleep(seconds: float) -> None:
        waits.append(seconds)

    monkeypatch.setattr(common.asyncio, "sleep", record_sleep)

    async def run() -> None:
        await asyncio.gather(*(_REAL_PACE("queue-test.example", 1.0) for _ in range(3)))

    asyncio.run(run())
    # The first call goes at once; the next two wait one and two gaps.
    assert len(waits) == 2
    assert waits[0] == pytest.approx(1.0, abs=0.1)
    assert waits[1] == pytest.approx(2.0, abs=0.1)


def test_to_number_refuses_thousands_separators_instead_of_inventing_decimals():
    assert common.to_number("1,234") is None
    assert common.to_number("11,50") == 11.5


def test_clean_rows_repeated_period_keeps_a_real_value_over_a_later_gap():
    rows, _ = common.clean_rows([("2024-01-01", 1.0), ("2024-01-01", None)])
    assert rows == [{"date": "2024-01-01", "value": 1.0}]
    rows, _ = common.clean_rows([("2024-01-01", None), ("2024-01-01", 2.0)])
    assert rows == [{"date": "2024-01-01", "value": 2.0}]


# ---------------------------------------------------------------- cards


def test_year_earlier_change_on_a_negative_base_reads_in_the_right_direction():
    cards = {c["key"]: c for c in _cards(
        [{"date": "2023-01-01", "value": -2.0}, {"date": "2024-01-01", "value": -1.0}], "%",
    )}
    assert cards["yoy"]["value"] == pytest.approx(1.0)
    assert cards["yoy"]["pct"] == pytest.approx(50.0)


def test_cards_use_the_whole_history_so_a_short_window_keeps_the_year_earlier_value(monkeypatch):
    today = date.today()
    months: list[str] = []
    year, month = today.year, today.month - 1
    for _ in range(30):
        if month == 0:
            year, month = year - 1, 12
        months.append(f"{year:04d}-{month:02d}-01")
        month -= 1
    months.reverse()
    csv_text = "observation_date,TESTX\n" + "".join(
        f"{day},{1.0 + index * 0.1:.2f}\n" for index, day in enumerate(months)
    )
    _serve(monkeypatch, lambda request: httpx.Response(200, text=csv_text, headers={"content-type": "text/csv"}))
    result = _execute(provider="fred", series_id="TESTX", date_range="1Y")
    assert result.data["data_state"] == "ok"
    cards = {c["key"]: c for c in result.data["cards"]}
    assert cards["yoy"]["value"] is not None, "the year-earlier month is outside the window but still real"
    assert cards["yoy"]["as_of"] == months[-13]
    # The table and chart stay inside the requested year.
    assert all(item["date"] >= result.data["window_start"] for item in result.data["series"]["observations"])


# ---------------------------------------------------------------- BLS periods and span


@pytest.mark.parametrize(
    ("year", "period", "expected"),
    [
        ("2024", "M01", "2024-01-01"),
        ("2024", "M12", "2024-12-01"),
        ("2024", "M13", None),
        ("2024", "Q01", "2024-01-01"),
        ("2024", "Q04", "2024-10-01"),
        ("2024", "Q05", None),
        ("2024", "S01", "2024-01-01"),
        ("2024", "S02", "2024-07-01"),
        ("2024", "S03", None),
        ("2024", "A01", "2024-01-01"),
        ("2024", "X01", None),
        ("2024", "Mxx", None),
    ],
)
def test_bls_period_labels_map_to_period_starts(year, period, expected):
    assert bls._period_iso(year, period) == expected


def test_bls_quarterly_series_is_read_not_dropped(monkeypatch):
    payload = {
        "status": "REQUEST_SUCCEEDED",
        "message": [],
        "Results": {"series": [{"seriesID": "PRS85006092", "data": [
            {"year": "2024", "period": "Q02", "value": "1.5"},
            {"year": "2024", "period": "Q01", "value": "1.2"},
        ]}]},
    }
    _serve(monkeypatch, lambda request: _json(payload))
    result = asyncio.run(bls.fetch_series("PRS85006092", start_year=2014, end_year=2024))
    assert [item["date"] for item in result.series["observations"]] == ["2024-01-01", "2024-04-01"]
    assert [item["value"] for item in result.series["observations"]] == [1.2, 1.5]
    assert result.series["frequency"] == "quarterly"


def test_bls_keyless_request_is_capped_at_ten_years_and_says_so(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json({
        "status": "REQUEST_SUCCEEDED", "Results": {"series": [{"data": [
            {"year": "2024", "period": "M01", "value": "3.7"},
        ]}]},
    }))
    result = asyncio.run(bls.fetch_series("LNS14000000", start_year=None, end_year=2024))
    body = json.loads(seen[0].content)
    assert body["startyear"] == "2015"
    assert body["endyear"] == "2024"
    assert any("showing 2015-2024" in note for note in result.notes)


def test_bls_with_a_key_allows_twenty_years(monkeypatch):
    monkeypatch.setenv("BLS_API_KEY", "test-key-not-real")
    seen = _serve(monkeypatch, lambda request: _json({
        "status": "REQUEST_SUCCEEDED", "Results": {"series": [{"data": [
            {"year": "2024", "period": "M01", "value": "3.7"},
        ]}]},
    }))
    result = asyncio.run(bls.fetch_series("LNS14000000", start_year=2006, end_year=2024))
    assert json.loads(seen[0].content)["startyear"] == "2006"
    assert not any("at most" in note for note in result.notes)


# ---------------------------------------------------------------- search fallback and truncation


def test_fred_fallback_rows_are_addressed_as_dbnomics_paths(monkeypatch):
    payload = _fixture_json("dbnomics_search.json")
    _serve(monkeypatch, lambda request: _json(payload))
    rows, _source, notes = asyncio.run(dispatch.search("fred", "unemployment"))
    assert notes
    assert rows
    for row in rows:
        assert row["provider"] == "dbnomics"
        assert row["series_id"] == row["id"]
        assert row["id"].count("/") == 2


def test_search_answer_carries_the_fallback_note_and_no_truncation(monkeypatch):
    payload = _fixture_json("dbnomics_search.json")
    _serve(monkeypatch, lambda request: _json(payload))
    result = _execute(mode="search", provider="fred", query="gdp")
    assert "FRED_API_KEY" in (result.data["note"] or "")
    assert result.data["truncated"] is False


def test_search_reports_truncation_when_the_limit_is_reached(monkeypatch):
    rows = [{"provider_code": "IMF", "dataset_code": "IFS", "code": f"S{i}", "series_name": f"Series {i}"}
            for i in range(30)]
    _serve(monkeypatch, lambda request: _json({"results": {"docs": rows}}))
    result = _execute(mode="search", provider="dbnomics", query="inflation")
    assert result.data["count"] == 30
    assert result.data["truncated"] is True
    assert result.data["note"] is None


def test_dataset_series_browse_reports_truncation(monkeypatch):
    docs = [{"code": f"M.X.{i}", "series_name": f"S{i}", "frequency": "monthly"} for i in range(100)]
    _serve(monkeypatch, lambda request: _json({"series": {"docs": docs}}))
    result = _execute(mode="datasets", dbn_provider="IMF", dbn_dataset="IFS")
    assert result.data["count"] == 100
    assert result.data["truncated"] is True


def test_dataset_series_browse_small_list_is_not_truncated(monkeypatch):
    docs = [{"code": "A", "series_name": "A"}, {"code": "B", "series_name": "B"}]
    _serve(monkeypatch, lambda request: _json({"series": {"docs": docs}}))
    result = _execute(mode="datasets", dbn_provider="IMF", dbn_dataset="IFS")
    assert result.data["truncated"] is False


# ---------------------------------------------------------------- EIA and StatCan history limits


def test_eia_asks_for_the_newest_rows_first_and_says_when_history_was_cut(monkeypatch):
    from showme.engine.data_sources.macro.explorer import ons_statcan_bcb_eia as national

    monkeypatch.setenv("EIA_API_KEY", "test-key-not-real")
    desc_rows = [
        {"period": f"2024-01-0{day}", "value": float(day), "units": "$/MMBtu", "series-description": "Henry Hub"}
        for day in (3, 2, 1)
    ]
    seen = _serve(monkeypatch, lambda request: _json({"response": {"total": "7000", "data": desc_rows}}))
    result = asyncio.run(national.fetch_eia("RNGWHHD", start=None))
    assert seen[0].url.params.get("sort[0][direction]") == "desc"
    assert any("newest 3 of 7000" in note for note in result.notes)
    assert [item["date"] for item in result.series["observations"]] == ["2024-01-01", "2024-01-02", "2024-01-03"]
    assert result.series["observations"][-1]["value"] == 3.0


def test_statcan_says_when_only_the_latest_periods_are_answered(monkeypatch):
    from showme.engine.data_sources.macro.explorer import ons_statcan_bcb_eia as national

    points = [{"refPer": f"{2000 + i // 12}-{i % 12 + 1:02d}-01", "value": float(i)} for i in range(240)]
    _serve(monkeypatch, lambda request: _json([{"status": "SUCCESS", "object": {"vectorDataPoint": points}}]))
    result = asyncio.run(national.fetch_statcan("v41690973"))
    assert any("latest 240 periods" in note for note in result.notes)
