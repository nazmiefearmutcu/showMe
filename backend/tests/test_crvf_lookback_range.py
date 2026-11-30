"""CRVF lookback presets and start/end date range (surface-control-panel).

Offline: FRED is reached only through an injected fake HTTP client or a fake
keyed adapter, and the module-level FRED CSV cache is reset per test.
"""

from __future__ import annotations

import asyncio
import sys
from datetime import date, timedelta
from pathlib import Path

import pandas as pd
import pytest

_HERE = Path(__file__).resolve()
_BACKEND_DIR = _HERE.parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry  # noqa: E402
from showme.engine.functions._fred_csv import reset_fred_csv_cache  # noqa: E402
from showme.engine.functions.bond import crvf as crvf_module  # noqa: E402
from showme.engine.functions.bond.crvf import CRVFFunction, _date_request, _history_days  # noqa: E402

_FIRST = date(2024, 1, 1)
_LAST = date(2026, 11, 5)


def _run(coro):
    return asyncio.run(coro)


def _base(series_id: str) -> float:
    return 3.5 if series_id == "DGS10" else 3.0


def _value(series_id: str, day: date) -> float:
    """Deterministic daily level: rises 0.001 per calendar day from the first day."""
    return _base(series_id) + 0.001 * (day - _FIRST).days


def _days(first: date, last: date) -> list[date]:
    out: list[date] = []
    day = first
    while day <= last:
        out.append(day)
        day += timedelta(days=1)
    return out


@pytest.fixture(autouse=True)
def _fresh_fred_cache():
    reset_fred_csv_cache()
    yield
    reset_fred_csv_cache()


class _Resp:
    def __init__(self, text: str) -> None:
        self.text = text

    def raise_for_status(self) -> None:
        return None


class _DailyFredCSV:
    """Keyless fredgraph.csv stand-in with one observation per day, every series."""

    def __init__(self) -> None:
        self.urls: list[str] = []

    async def get(self, url, timeout=None):
        self.urls.append(url)
        series = url.rsplit("id=", 1)[-1]
        lines = ["observation_date,value"]
        lines += [f"{d.isoformat()},{_value(series, d):.6f}" for d in _days(_FIRST, _LAST)]
        return _Resp("\n".join(lines) + "\n")


def _fn(client=None, fred=None) -> CRVFFunction:
    fn = CRVFFunction(FunctionDeps(fred=fred) if fred is not None else FunctionDeps())
    if client is not None:
        fn._http_client = client
    return fn


def _curves(res) -> dict[str, dict]:
    return {c["id"]: c for c in res.data["curves"]}


def _point(curve: dict, tenor: str) -> dict:
    return next(p for p in curve["points"] if p["tenor"] == tenor)


# ── registration and manifest ────────────────────────────────────────


def test_crvf_is_registered_so_the_app_can_answer_it():
    assert FunctionRegistry.get("CRVF") is not None


def test_seed_declares_lookback_and_date_inputs_with_the_preset_options():
    from showme.manifest.seeds.crvf_seed import crvf

    by_name = {spec.name: spec for spec in crvf.inputs}
    assert by_name["lookback"].options == ["1D", "5D", "1M", "3M", "1Y"]
    assert by_name["start_date"].required is False
    assert by_name["end_date"].required is False
    # Unset by default: the default request keeps the five-snapshot overlay.
    assert "lookback" not in crvf.defaults
    assert "start_date" not in crvf.defaults
    assert "end_date" not in crvf.defaults


# ── request parsing ──────────────────────────────────────────────────


def test_valid_lookback_and_dates_parse_without_warnings():
    req = _date_request({"lookback": "3m", "end_date": "2026-06-10"})
    assert req.lookback == "3M"
    assert req.end == "2026-06-10"
    assert req.start is None
    assert req.warnings == ()
    assert req.active


def test_unknown_lookback_and_malformed_dates_are_reported_and_ignored():
    req = _date_request({"lookback": "2Y", "start_date": "11/05/2026", "end_date": "2026-02-30"})
    assert req.lookback is None
    assert req.start is None and req.end is None
    assert not req.active
    text = " ".join(req.warnings)
    assert "lookback=2Y" in text
    assert "start_date=11/05/2026" in text
    assert "end_date=2026-02-30" in text


def test_start_after_end_is_ignored_and_start_overrides_lookback():
    reversed_req = _date_request({"start_date": "2026-06-01", "end_date": "2026-01-01"})
    assert reversed_req.start is None
    assert any("is after" in w for w in reversed_req.warnings)
    overridden = _date_request({"start_date": "2026-01-15", "lookback": "1M"})
    assert overridden.lookback is None
    assert overridden.start == "2026-01-15"
    assert any("overrides the lookback" in w for w in overridden.warnings)


def test_history_window_widens_to_reach_an_early_start_date():
    today = _history_days(_date_request({}))
    assert today == 400
    req = _date_request({"start_date": "2015-01-02"})
    from datetime import datetime, timezone

    needed = (datetime.now(timezone.utc).date() - date(2015, 1, 2)).days
    assert _history_days(req) >= needed


# ── keyless FRED history: lookback presets ───────────────────────────


def test_lookback_1y_compares_the_curve_with_the_level_365_days_back():
    res = _run(_fn(_DailyFredCSV()).execute(country="US", lookback="1Y"))
    assert res.data["summary"]["source_mode"] == "fred"
    assert res.data["date_range"]["lookback"] == "1Y"
    assert res.data["date_range"]["lookback_days"] == 365
    curves = _curves(res)
    assert list(curves) == ["today", "lookback"]
    assert curves["lookback"]["target_date"] == "2025-11-05"
    point = _point(curves["lookback"], "10Y")
    assert point["as_of"] == "2025-11-05"
    assert point["yield"] == pytest.approx(_value("DGS10", date(2025, 11, 5)), abs=1e-5)
    assert res.data["date_range"]["comparison_date"] == "2025-11-05"


def test_lookback_5d_uses_seven_calendar_days_back_from_the_latest_curve():
    res = _run(_fn(_DailyFredCSV()).execute(country="US", lookback="5D"))
    assert res.data["date_range"]["lookback_days"] == 7
    assert _curves(res)["lookback"]["target_date"] == "2026-10-29"


def test_default_request_keeps_the_five_snapshot_overlay():
    res = _run(_fn(_DailyFredCSV()).execute(country="US"))
    assert [c["id"] for c in res.data["curves"]] == ["today", "1w", "1m", "3m", "1y"]
    assert res.data["curves"][0]["label"] == "Today"
    assert res.data["date_range"]["applied"] is False


# ── keyless FRED history: start and end dates ────────────────────────


def test_end_date_draws_the_curve_as_published_on_that_day():
    res = _run(_fn(_DailyFredCSV()).execute(country="US", end_date="2026-06-10"))
    rows = {r["tenor"]: r for r in res.data["rows"]}
    assert rows["10Y"]["as_of"] == "2026-06-10"
    assert rows["10Y"]["yield"] == pytest.approx(_value("DGS10", date(2026, 6, 10)), abs=1e-5)
    assert res.data["summary"]["snapshot_anchor"] == "2026-06-10"
    assert res.data["date_range"]["anchor_date"] == "2026-06-10"
    # An end date alone keeps the five snapshots, anchored on the chosen date.
    curves = res.data["curves"]
    assert [c["id"] for c in curves] == ["today", "1w", "1m", "3m", "1y"]
    assert curves[0]["label"] == "As of 2026-06-10"
    assert curves[0]["target_date"] == "2026-06-10"


def test_end_date_after_the_last_observation_is_an_explicit_empty_state():
    res = _run(_fn(_DailyFredCSV()).execute(country="US", end_date="2026-12-20"))
    assert res.data["status"] == "empty"
    assert res.data["rows"] == []
    assert "2026-12-20" in res.data["reason"]
    assert res.metadata["live"] is False


def test_end_date_inside_the_tolerance_reports_the_observation_date_not_the_request():
    res = _run(_fn(_DailyFredCSV()).execute(country="US", end_date="2026-11-07"))
    rows = {r["tenor"]: r for r in res.data["rows"]}
    assert rows["10Y"]["as_of"] == "2026-11-05"


def test_start_date_compares_against_that_day_and_overrides_the_lookback():
    res = _run(_fn(_DailyFredCSV()).execute(country="US", start_date="2026-01-15", lookback="1M"))
    assert res.data["date_range"]["start_date"] == "2026-01-15"
    assert res.data["date_range"]["lookback"] is None
    assert res.data["date_range"]["comparison_date"] == "2026-01-15"
    assert list(_curves(res)) == ["today", "range-start"]
    assert any("overrides the lookback" in w for w in res.warnings)


def test_invalid_inputs_fall_back_to_the_default_overlay_and_say_so():
    res = _run(
        _fn(_DailyFredCSV()).execute(
            country="US", lookback="2Y", start_date="11/05/2026", end_date="2026-02-30",
        )
    )
    assert res.data["date_range"]["applied"] is False
    assert [c["id"] for c in res.data["curves"]] == ["today", "1w", "1m", "3m", "1y"]
    text = " ".join(res.warnings)
    assert "lookback=2Y" in text and "start_date=11/05/2026" in text and "end_date=2026-02-30" in text


# ── honest states for requests that cannot be served ─────────────────


def test_unwired_country_with_a_date_range_is_unavailable_without_a_network_call():
    # EA, JP and CA have dated history (see test_crvf_dated_sovereign.py); other countries do not.
    client = _DailyFredCSV()
    res = _run(_fn(client).execute(country="TR", lookback="1Y"))
    assert res.data["status"] == "provider_unavailable"
    assert res.data["rows"] == []
    assert client.urls == []



def test_model_curve_with_a_date_range_is_unavailable_not_a_substitute():
    client = _DailyFredCSV()
    res = _run(_fn(client).execute(country="US", live_curve=False, end_date="2026-06-10"))
    assert res.data["status"] == "provider_unavailable"
    assert res.data["rows"] == []
    assert res.sources == []
    assert client.urls == []


def test_compare_overlays_are_drawn_on_a_dated_request_from_their_own_history(monkeypatch):
    # A dated request reads the compare curve's dated history instead of the latest-only curve.
    async def _ecb_history(start):
        return {"10Y": [("2026-06-10", 2.7)]}, None

    async def _no_latest_fetch():
        raise AssertionError("a dated request must not fetch the latest compare curve")

    monkeypatch.setitem(crvf_module._SOVEREIGN_HISTORY_FETCH, "EA", _ecb_history)
    monkeypatch.setitem(crvf_module._SOVEREIGN_FETCH, "EA", _no_latest_fetch)
    res = _run(_fn(_DailyFredCSV()).execute(country="US", compare=["EA"], end_date="2026-06-10"))
    assert res.data["compare_status"] == [
        {"id": "EA", "status": "ok", "tenors": 1, "as_of": "2026-06-10"}
    ]
    assert any(c["id"] == "ea-anchor" for c in res.data["curves"])
    assert not any(c["id"] == "ea-latest" for c in res.data["curves"])



# ── keyed adapter: the same presets from its own history ─────────────


class _KeyedDailyFred:
    """Keyed adapter stand-in: full daily history per series; ignores the start window."""

    api_key = "test-key"

    async def yield_curve_observations(self):
        return {
            sid: (_value(sid, _LAST), pd.Timestamp(_LAST))
            for sid in ("DGS10", "DGS2", "DGS3MO", "DGS30")
        }

    async def series(self, series_id, start=None):
        idx = pd.DatetimeIndex([pd.Timestamp(d) for d in _days(_FIRST, _LAST)])
        return pd.DataFrame({"value": [_value(series_id, d.date()) for d in idx]}, index=idx)


def test_keyed_adapter_serves_the_lookback_from_its_own_history():
    res = _run(_fn(fred=_KeyedDailyFred()).execute(country="US", lookback="1Y"))
    assert res.data["summary"]["source_mode"] == "fred"
    point = _point(_curves(res)["lookback"], "10Y")
    assert point["as_of"] == "2025-11-05"
    assert point["yield"] == pytest.approx(_value("DGS10", date(2025, 11, 5)), abs=1e-5)


def test_lookback_without_history_draws_no_comparison_and_says_why():
    class _NoHistory(_KeyedDailyFred):
        async def series(self, series_id, start=None):
            raise RuntimeError("history down")

    res = _run(_fn(fred=_NoHistory()).execute(country="US", lookback="3M"))
    assert res.data["summary"]["source_mode"] == "fred"
    assert "lookback" not in _curves(res)
    assert any("no comparison curve" in w for w in res.warnings)
