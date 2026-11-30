"""OVDV lookback presets and start/end date range for the realized-vol history.

The ATM anchor is realized vol of free yfinance daily closes. ``lookback`` (1D, 5D,
1M, 3M, 1Y) and ``start_date`` / ``end_date`` choose the history window the closes are
drawn from. Network is mocked: yfinance is a fake that records the request it gets.
"""

from __future__ import annotations

import asyncio
import json
import math
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

import pandas as pd

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.fx import _funcs as fx
from showme.engine.functions.fx._ovdv_history import LOOKBACK_DAYS, ovdv_history_request

TODAY = date(2026, 11, 30)


def _run(coro):
    return asyncio.run(coro)


class _FakeYFinance:
    def __init__(self, frame: pd.DataFrame | None) -> None:
        self.frame = frame
        self.requests: list = []

    async def fetch(self, request):
        self.requests.append(request)
        return self.frame


def _fn(frame: pd.DataFrame | None) -> tuple[SimpleNamespace, _FakeYFinance]:
    yf = _FakeYFinance(frame)
    return SimpleNamespace(deps=SimpleNamespace(yfinance=yf)), yf


def _dated_frame(start: date, n: int) -> pd.DataFrame:
    days = [start + timedelta(days=i) for i in range(n)]
    closes = [1.10 * math.exp(0.003 * math.sin(i / 5.0)) for i in range(n)]
    index = pd.DatetimeIndex([datetime(d.year, d.month, d.day, tzinfo=timezone.utc) for d in days])
    return pd.DataFrame({"Close": closes}, index=index)


def _closes(n: int) -> list[float]:
    out = [1.10]
    for i in range(1, n):
        out.append(out[-1] * math.exp(0.004 * math.sin(i / 7.0) + (0.0005 if i % 3 else -0.0003)))
    return out


# --- window parser ----------------------------------------------------------


def test_no_inputs_is_the_default_1y_lookback_and_legacy_400_day_fetch():
    req = ovdv_history_request({}, today=TODAY)
    assert req.source == "default"
    assert req.lookback == "1Y" and req.lookback_source == "seed_default"
    assert req.fetch_start == TODAY - timedelta(days=400)
    assert req.warnings == ()


def test_history_days_still_drives_the_default_window():
    req = ovdv_history_request({"history_days": 120}, today=TODAY)
    assert req.fetch_start == TODAY - timedelta(days=120)


def test_each_lookback_preset_counts_back_its_calendar_days():
    for preset, days in LOOKBACK_DAYS.items():
        req = ovdv_history_request({"lookback": preset.lower()}, today=TODAY)
        assert req.source == "lookback"
        assert req.lookback == preset and req.lookback_source == "user"
        assert req.fetch_start == TODAY - timedelta(days=days)


def test_unknown_lookback_is_named_and_falls_back_to_the_default():
    req = ovdv_history_request({"lookback": "2Y"}, today=TODAY)
    assert req.lookback == "1Y" and req.lookback_source == "seed_default"
    assert any("lookback=2Y is not a preset" in w for w in req.warnings)


def test_start_date_overrides_the_lookback_and_says_so():
    req = ovdv_history_request({"lookback": "3M", "start_date": "2026-06-01"}, today=TODAY)
    assert req.source == "date_range"
    assert req.start == date(2026, 6, 1) and req.lookback is None
    assert req.fetch_start == date(2026, 6, 1)
    assert any("start_date overrides the lookback" in w for w in req.warnings)


def test_end_date_only_counts_the_lookback_back_from_it():
    req = ovdv_history_request({"end_date": "2026-09-30"}, today=TODAY)
    assert req.source == "lookback" and req.end == date(2026, 9, 30)
    assert req.fetch_start == date(2026, 9, 30) - timedelta(days=400)


def test_inverted_range_is_ignored_and_named():
    req = ovdv_history_request({"start_date": "2026-09-01", "end_date": "2026-08-01"}, today=TODAY)
    assert req.source == "default"
    assert any("is after end_date" in w for w in req.warnings)


def test_malformed_date_is_named_not_guessed():
    req = ovdv_history_request({"start_date": "01/06/2026"}, today=TODAY)
    assert req.start is None and req.source == "default"
    assert any("start_date=01/06/2026 is not a YYYY-MM-DD date" in w for w in req.warnings)


def test_contains_is_inclusive_on_both_ends():
    req = ovdv_history_request({"start_date": "2026-06-01", "end_date": "2026-06-30"}, today=TODAY)
    assert req.contains(date(2026, 6, 1)) and req.contains(date(2026, 6, 30))
    assert not req.contains(date(2026, 5, 31)) and not req.contains(date(2026, 7, 1))


# --- fetch wiring -----------------------------------------------------------


def test_close_series_fetches_from_the_lookback_start():
    fn, yf = _fn(_dated_frame(TODAY - timedelta(days=40), 30))
    closes = _run(fx._close_series(fn, "EURUSD", {"lookback": "1M"}))
    assert len(closes) == 30
    request = yf.requests[0]
    now_day = datetime.now(timezone.utc).date()
    assert request.start.date() == now_day - timedelta(days=LOOKBACK_DAYS["1M"])
    assert request.end is None


def test_close_series_applies_a_date_range_to_dated_history():
    frame = _dated_frame(date(2026, 1, 1), 300)
    fn, yf = _fn(frame)
    closes = _run(
        fx._close_series(fn, "EURUSD", {"start_date": "2026-03-01", "end_date": "2026-03-31"})
    )
    in_range = frame[(frame.index >= "2026-03-01") & (frame.index <= "2026-03-31 23:59:59")]
    assert len(closes) == len(in_range) == 31
    request = yf.requests[0]
    assert request.start.date() == date(2026, 3, 1)
    assert request.end.date() == date(2026, 4, 1)


def test_date_range_over_undated_history_returns_no_closes():
    undated = pd.DataFrame({"Close": [1.1, 1.2, 1.15, 1.18, 1.2, 1.22]})
    fn, _ = _fn(undated)
    closes = _run(fx._close_series(fn, "EURUSD", {"start_date": "2026-03-01"}))
    assert closes == []


def test_no_provider_returns_no_closes():
    assert _run(fx._close_series(SimpleNamespace(deps=None), "EURUSD", {})) == []


# --- handler ----------------------------------------------------------------


def _patch_closes(monkeypatch, n: int, seen: list | None = None) -> None:
    async def _fake(fn, pair, params):  # noqa: ARG001
        if seen is not None:
            seen.append(dict(params))
        return _closes(n)

    monkeypatch.setattr(fx, "_close_series", _fake)


def test_handler_reports_the_default_history_window(monkeypatch):
    _patch_closes(monkeypatch, 300)
    result = _run(fx.OVDVFunction().execute(pair="EURUSD"))
    history = result.data["history"]
    assert history["source"] == "default"
    assert history["lookback"] == "1Y" and history["lookback_source"] == "seed_default"


def test_handler_passes_lookback_and_dates_to_the_history_fetch(monkeypatch):
    seen: list = []
    _patch_closes(monkeypatch, 120, seen)
    result = _run(
        fx.OVDVFunction().execute(pair="EURUSD", lookback="3M", start_date="2026-06-01", end_date="2026-06-30")
    )
    assert seen and seen[0]["start_date"] == "2026-06-01"
    assert result.data["history"]["source"] == "date_range"
    assert result.data["history"]["start_date"] == "2026-06-01"
    assert result.data["history"]["end_date"] == "2026-06-30"
    assert any("start_date overrides the lookback" in w for w in result.warnings)


def test_one_day_lookback_is_unavailable_and_names_the_return_count(monkeypatch):
    _patch_closes(monkeypatch, 2)
    result = _run(fx.OVDVFunction().execute(pair="EURUSD", lookback="1D"))
    assert result.data["vol_source"] == "none"
    blob = json.dumps(result.data, default=str) + " ".join(result.warnings)
    assert "daily return(s); realized vol needs at least 4" in blob
    assert "no reference vol is substituted" in blob


def test_handler_names_a_bad_lookback_in_its_warnings(monkeypatch):
    _patch_closes(monkeypatch, 300)
    result = _run(fx.OVDVFunction().execute(pair="EURUSD", lookback="10Y"))
    assert any("lookback=10Y is not a preset" in w for w in result.warnings)


# --- registration and seed contract ----------------------------------------


def test_ovdv_is_registered_so_the_app_can_answer_it():
    assert FunctionRegistry.get("OVDV") is not None


def test_seed_declares_lookback_and_date_range_controls():
    from showme.manifest.seeds.ovdv_seed import ovdv

    manifest = ovdv  # the @manifest() decorator already returns the FunctionManifest
    by_name = {spec.name: spec for spec in manifest.inputs}
    assert by_name["lookback"].options == ["1D", "5D", "1M", "3M", "1Y"]
    assert by_name["start_date"].control.value == "text"
    assert by_name["end_date"].control.value == "text"
    assert manifest.defaults["lookback"] == "1Y"
    assert "history" in manifest.field_dict
