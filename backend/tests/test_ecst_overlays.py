"""ECST overlays: compare_series list, NBER recession periods, honest unavailable states.

No network: every FRED call goes to an in-memory fake.
"""

from __future__ import annotations

import asyncio
from datetime import date

import pandas as pd
import pytest

import showme.engine.functions.macro.ecst as ecst_mod
from showme.engine.core.base_function import FunctionDeps
from showme.engine.functions.macro.ecst_overlays import (
    MAX_COMPARE_SERIES,
    fetch_recessions,
    parse_compare_series,
    recession_periods,
)


def _monthly(values: list[float | None], start: str = "2001-01-01") -> pd.DataFrame:
    dates = pd.date_range(start=start, periods=len(values), freq="MS")
    return pd.DataFrame({"date": dates, "value": values})


class _FakeFred:
    """Serves frames by series id; ids in ``fail`` raise like a provider outage."""

    def __init__(self, frames: dict[str, pd.DataFrame], fail: set[str] | None = None):
        self.frames = frames
        self.fail = fail or set()
        self.calls: list[str] = []

    async def series(self, sid, start=None, frequency=None, vintage=None, **_kwargs):
        self.calls.append(sid)
        if sid in self.fail:
            raise RuntimeError(f"keyless FRED CSV unavailable for {sid!r}")
        if sid not in self.frames:
            raise RuntimeError(f"no fixture for {sid!r}")
        out = self.frames[sid].copy()
        if start:
            out = out[out["date"] >= pd.Timestamp(start)]
        return out

    async def info(self, sid):
        return {"title": f"{sid} title", "units": "Index", "frequency": "monthly"}


def _run(fred, **params):
    original = ecst_mod.fred_with_keyless_fallback
    ecst_mod.fred_with_keyless_fallback = lambda deps_fred, client=None: fred
    try:
        return asyncio.run(ecst_mod.ECSTFunction(FunctionDeps()).execute(**params))
    finally:
        ecst_mod.fred_with_keyless_fallback = original


# --- parse_compare_series ---------------------------------------------------


def test_parse_compare_series_keeps_order_and_drops_main_and_duplicates():
    got = parse_compare_series(" gdpc1, UNRATE ,unrate,CPIAUCSL,", main_sid="CPIAUCSL")
    assert got == ["GDPC1", "UNRATE"]


def test_parse_compare_series_excludes_single_compare_with():
    got = parse_compare_series("DGS2,GDPC1", main_sid="DGS10", single_compare="DGS2")
    assert got == ["GDPC1"]


def test_parse_compare_series_empty_means_no_extras():
    assert parse_compare_series(None, main_sid="DGS10") == []
    assert parse_compare_series("  ", main_sid="DGS10") == []


def test_parse_compare_series_rejects_bad_ids():
    with pytest.raises(ValueError, match="unsupported compare_series id"):
        parse_compare_series("GDP;DROP", main_sid="DGS10")


def test_parse_compare_series_caps_the_count():
    ids = ",".join(f"S{i}" for i in range(MAX_COMPARE_SERIES + 1))
    with pytest.raises(ValueError, match="at most"):
        parse_compare_series(ids, main_sid="DGS10")


# --- recession_periods ------------------------------------------------------


def test_recession_run_spans_first_day_to_last_day_of_its_months():
    frame = _monthly([0, 1, 1, 1, 0, 0, 1, 0])
    periods = recession_periods(frame)
    assert periods == [
        {"start": "2001-02-01", "end": "2001-04-30"},
        {"start": "2001-07-01", "end": "2001-07-31"},
    ]


def test_missing_month_breaks_a_recession_run_and_is_not_bridged():
    frame = pd.DataFrame(
        {
            "date": pd.to_datetime(["2008-01-01", "2008-02-01", "2008-04-01"]),
            "value": [1, 1, 1],
        }
    )
    periods = recession_periods(frame)
    assert periods == [
        {"start": "2008-01-01", "end": "2008-02-29"},
        {"start": "2008-04-01", "end": "2008-04-30"},
    ]


def test_gap_values_are_ignored_not_read_as_zero_or_one():
    frame = _monthly([1, None, 1])
    assert recession_periods(frame) == [
        {"start": "2001-01-01", "end": "2001-01-31"},
        {"start": "2001-03-01", "end": "2001-03-31"},
    ]


def test_no_recession_months_gives_no_periods():
    assert recession_periods(_monthly([0, 0, 0])) == []
    assert recession_periods(pd.DataFrame()) == []


# --- fetch_recessions -------------------------------------------------------


def test_fetch_recessions_reports_as_of_and_last_period():
    fred = _FakeFred({"USREC": _monthly([0, 1, 0, 1, 1])})
    out = asyncio.run(fetch_recessions(fred, start_date=None, timeout=5))
    assert out["status"] == "ok"
    assert out["source"].startswith("FRED USREC")
    assert out["as_of"] == "2001-05-01"
    assert out["last_period"] == {"start": "2001-04-01", "end": "2001-05-31"}


def test_fetch_recessions_drops_periods_that_ended_before_the_window():
    fred = _FakeFred({"USREC": _monthly([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])})
    out = asyncio.run(fetch_recessions(fred, start_date="2001-06-01", timeout=5))
    assert [p["start"] for p in out["periods"]] == ["2002-01-01"]


def test_fetch_recessions_unavailable_when_provider_fails():
    fred = _FakeFred({}, fail={"USREC"})
    out = asyncio.run(fetch_recessions(fred, start_date=None, timeout=5))
    assert out["status"] == "unavailable"
    assert out["periods"] == []
    assert "USREC unavailable" in out["reason"]


def test_fetch_recessions_unavailable_without_a_source():
    out = asyncio.run(fetch_recessions(None, start_date=None, timeout=5))
    assert out["status"] == "unavailable"
    assert out["as_of"] is None


# --- ECST handler wiring ----------------------------------------------------


def _macro_fred() -> _FakeFred:
    today = pd.Timestamp(date.today()).to_period("M").to_timestamp()
    dates = pd.date_range(end=today, periods=24, freq="MS")
    base = pd.DataFrame({"date": dates, "value": [100.0 + i for i in range(24)]})
    return _FakeFred(
        {
            "CPIAUCSL": base,
            "GDPC1": base.assign(value=[200.0 + 2 * i for i in range(24)]),
            "UNRATE": base.assign(value=[5.0 + (i % 3) for i in range(24)]),
            "USREC": base.assign(value=[1 if 10 <= i <= 12 else 0 for i in range(24)]),
        }
    )


def test_default_request_carries_recessions_and_no_comparisons():
    res = _run(_macro_fred(), series_id="CPIAUCSL", date_range="5Y")
    assert res.data["comparisons"] == []
    rec = res.data["recessions"]
    assert rec["status"] == "ok"
    assert rec["periods"], "the fixture flags a run of months"
    assert rec["as_of"] is not None


def test_compare_series_returns_each_extra_on_its_own_rows():
    fred = _macro_fred()
    res = _run(fred, series_id="CPIAUCSL", date_range="5Y", compare_series="GDPC1,UNRATE")
    comps = {c["series_id"]: c for c in res.data["comparisons"]}
    assert set(comps) == {"GDPC1", "UNRATE"}
    assert comps["GDPC1"]["status"] == "ok"
    assert comps["GDPC1"]["source_mode"] == "fred"
    assert isinstance(comps["GDPC1"]["rows"][0]["value"], float)
    assert "GDPC1" in fred.calls and "UNRATE" in fred.calls


def test_unreadable_compare_series_is_listed_unavailable_with_a_warning():
    fred = _macro_fred()
    fred.fail = {"UNRATE"}
    res = _run(fred, series_id="CPIAUCSL", date_range="5Y", compare_series="UNRATE")
    comp = res.data["comparisons"][0]
    assert comp["status"] == "provider_unavailable"
    assert comp["rows"] == []
    assert any("compare series UNRATE unavailable" in w for w in res.warnings)
    assert res.data["status"] == "ok"


def test_invalid_compare_series_is_an_explicit_input_error_without_provider_calls():
    fred = _macro_fred()
    res = _run(fred, series_id="CPIAUCSL", compare_series="GDP;DROP")
    assert res.data["status"] == "input_error"
    assert res.data["rows"] == []
    assert fred.calls == []


def test_recession_read_failure_does_not_break_the_main_series():
    fred = _macro_fred()
    fred.fail = {"USREC"}
    res = _run(fred, series_id="CPIAUCSL", date_range="5Y")
    assert res.data["status"] == "ok"
    assert res.data["recessions"]["status"] == "unavailable"
    assert res.data["recessions"]["periods"] == []


def test_compare_with_reports_its_unit_for_the_axis_choice():
    fred = _macro_fred()
    res = _run(fred, series_id="CPIAUCSL", date_range="5Y", compare_with="UNRATE")
    assert res.data["compare_unit"] == "Index"
