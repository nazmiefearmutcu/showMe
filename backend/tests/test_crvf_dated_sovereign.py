"""CRVF dated views for the keyless official curves (EA, JP, CA) and dated compare overlays.

Offline: every official history is a monkeypatched fake, the sovereign adapter's
HTTP ``_get_text`` and disk cache are stubbed, and FRED is a fake keyed adapter,
so no request leaves the process.
"""

from __future__ import annotations

import asyncio
import json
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
from showme.engine.data_sources.macro import govdata_adapter as gd  # noqa: E402
from showme.engine.data_sources.macro import sovereign_curve_adapter as cv  # noqa: E402
from showme.engine.functions.bond import crvf as crvf_module  # noqa: E402
from showme.engine.functions.bond.crvf import CRVFFunction, _history_start  # noqa: E402
from showme.manifest.seeds import crvf_seed  # noqa: E402

_FIRST = date(2024, 1, 1)
_LAST = date(2026, 11, 5)


def _run(coro):
    return asyncio.run(coro)


def _days(first: date, last: date) -> list[date]:
    out: list[date] = []
    day = first
    while day <= last:
        out.append(day)
        day += timedelta(days=1)
    return out


def _daily(base: float, step: float = 0.001) -> list[tuple[str, float]]:
    """One observation per calendar day, rising ``step`` per day from ``_FIRST``."""
    return [(d.isoformat(), round(base + step * (d - _FIRST).days, 6)) for d in _days(_FIRST, _LAST)]


def _fn(fred=None) -> CRVFFunction:
    return CRVFFunction(FunctionDeps(fred=fred) if fred is not None else FunctionDeps())


def _curves(res) -> dict[str, dict]:
    return {c["id"]: c for c in res.data["curves"]}


def _point(curve: dict, tenor: str) -> dict:
    return next(p for p in curve["points"] if p["tenor"] == tenor)


def _history_fetch(curve_obs):
    """A fake dated history fetch: returns the same full history for any start day."""

    async def fetch(start):
        return curve_obs, None

    return fetch


def _failing_history(reason: str):
    async def fetch(start):
        return None, reason

    return fetch


JGB_HISTORY = {
    "1Y": _daily(0.5),
    "2Y": _daily(0.9),
    "10Y": _daily(1.8),
}
ECB_HISTORY = {
    "3M": _daily(2.0),
    "2Y": _daily(2.2),
    "10Y": _daily(2.7),
}
BOC_HISTORY = {
    "2Y": _daily(3.0),
    "10Y": _daily(3.4),
}


@pytest.fixture(autouse=True)
def _no_disk_cache(monkeypatch):
    """The sovereign adapter caches to disk; tests keep the cache empty and in memory."""
    store: dict[str, object] = {}
    monkeypatch.setattr(gd, "cache_get", lambda key, ttl: store.get(repr(sorted(key.items()))))
    monkeypatch.setattr(gd, "cache_put", lambda key, payload: store.__setitem__(repr(sorted(key.items())), payload))


class _FakeKeyedFred:
    """Keyed FRED adapter stand-in with daily history for the curve and compare series."""

    api_key = "test-key"

    async def yield_curve_observations(self):
        return {sid: (_value(sid, _LAST), pd.Timestamp(_LAST)) for sid in ("DGS10", "DGS2", "DGS3MO", "DGS30")}

    async def series(self, series_id, start=None):
        idx = pd.DatetimeIndex([pd.Timestamp(d) for d in _days(_FIRST, _LAST)])
        return pd.DataFrame({"value": [_value(series_id, d.date()) for d in idx]}, index=idx)


def _value(series_id: str, day: date) -> float:
    base = 3.5 if series_id == "DGS10" else 3.0
    return base + 0.001 * (day - _FIRST).days


# ── registration and manifest ────────────────────────────────────────


def test_crvf_is_registered_so_the_app_can_answer_it():
    assert FunctionRegistry.get("CRVF") is not None


def test_seed_declares_the_dated_inputs_and_no_dead_provider_mode_control():
    names = [spec.name for spec in crvf_seed.crvf.inputs]
    assert {"lookback", "start_date", "end_date"} <= set(names)
    assert "provider_mode" not in names
    assert "provider_mode" not in crvf_seed.crvf.defaults


def test_history_start_is_the_first_day_of_the_month_so_cached_history_is_reused():
    start = _history_start(400)
    parsed = date.fromisoformat(start)
    assert parsed.day == 1
    assert parsed <= date.today() - timedelta(days=400)


# ── adapter: dated history requests ─────────────────────────────────


def test_ecb_history_request_asks_for_every_observation_from_the_start_day(monkeypatch):
    seen: list[dict] = []

    async def fake_get(url, params=None, *, encoding=None):
        seen.append(dict(params or {}))
        return "KEY,TIME_PERIOD,OBS_VALUE\nYC.B.U2.EUR.4F.G_N_A.SV_C_YM.SR_10Y,2026-06-10,3.1\n", None

    monkeypatch.setattr(cv, "_get_text", fake_get)
    curve, error = _run(cv.fetch_ecb_aaa_curve(start="2025-01-01"))
    assert error is None
    assert seen == [{"format": "csvdata", "startPeriod": "2025-01-01"}]
    assert curve["10Y"] == [("2026-06-10", 3.1)]


def test_ecb_latest_request_is_unchanged_and_asks_for_the_last_five_observations(monkeypatch):
    seen: list[dict] = []

    async def fake_get(url, params=None, *, encoding=None):
        seen.append(dict(params or {}))
        return "KEY,TIME_PERIOD,OBS_VALUE\n", None

    monkeypatch.setattr(cv, "_get_text", fake_get)
    _run(cv.fetch_ecb_aaa_curve())
    assert seen == [{"format": "csvdata", "lastNObservations": 5}]


def test_boc_history_request_passes_the_start_date(monkeypatch):
    seen: list[dict] = []
    payload = {
        "observations": [
            {"d": "2026-06-10", "BD.CDN.10YR.DQ.YLD": {"v": "3.2"}},
            {"d": "2026-06-11", "BD.CDN.10YR.DQ.YLD": {"v": ""}},
        ]
    }

    async def fake_get(url, params=None, *, encoding=None):
        seen.append(dict(params or {}))
        return json.dumps(payload), None

    monkeypatch.setattr(cv, "_get_text", fake_get)
    curve, error = _run(cv.fetch_boc_curve(start="2024-01-01"))
    assert error is None
    assert seen == [{"start_date": "2024-01-01"}]
    assert curve == {"10Y": [("2026-06-10", 3.2)]}


# ── JP and EA and CA dated views ────────────────────────────────────


def test_jp_lookback_draws_the_mof_curve_now_and_one_year_ago(monkeypatch):
    monkeypatch.setitem(crvf_module._SOVEREIGN_HISTORY_FETCH, "JP", _history_fetch(JGB_HISTORY))
    res = _run(_fn().execute(country="JP", lookback="1Y"))
    assert "status" not in res.data
    assert res.data["summary"]["source_mode"] == "sovereign_official"
    assert res.sources == ["mof_jgb"]
    curves = _curves(res)
    assert list(curves) == ["today", "lookback"]
    assert curves["lookback"]["target_date"] == "2025-11-05"
    assert _point(curves["lookback"], "10Y")["yield"] == pytest.approx(
        1.8 + 0.001 * (date(2025, 11, 5) - _FIRST).days, abs=1e-6
    )
    assert _point(curves["today"], "10Y")["as_of"] == "2026-11-05"
    assert curves["today"]["source"].startswith("Japan: Ministry of Finance")
    assert res.data["date_range"]["lookback"] == "1Y"
    assert res.data["date_range"]["comparison_date"] == "2025-11-05"


def test_ea_end_date_draws_the_ecb_curve_as_published_on_that_day(monkeypatch):
    monkeypatch.setitem(crvf_module._SOVEREIGN_HISTORY_FETCH, "EA", _history_fetch(ECB_HISTORY))
    res = _run(_fn().execute(country="EA", end_date="2025-06-10"))
    rows = {r["tenor"]: r for r in res.data["rows"]}
    assert rows["10Y"]["as_of"] == "2025-06-10"
    assert rows["10Y"]["yield"] == pytest.approx(2.7 + 0.001 * (date(2025, 6, 10) - _FIRST).days, abs=1e-6)
    assert res.data["summary"]["snapshot_anchor"] == "2025-06-10"
    # The end-date view keeps the five snapshots, anchored on the requested date.
    assert {"today", "1w", "1m", "3m", "1y"} <= set(_curves(res))


def test_ca_start_date_compares_against_that_day_and_overrides_the_lookback(monkeypatch):
    monkeypatch.setitem(crvf_module._SOVEREIGN_HISTORY_FETCH, "CA", _history_fetch(BOC_HISTORY))
    res = _run(_fn().execute(country="CA", start_date="2026-01-15", lookback="1M"))
    assert res.data["date_range"]["start_date"] == "2026-01-15"
    assert res.data["date_range"]["lookback"] is None
    assert any("overrides the lookback" in w for w in res.warnings)
    comparison = _curves(res)["range-start"]
    assert comparison["target_date"] == "2026-01-15"
    assert comparison["label"] == "From 2026-01-15"
    assert res.sources == ["boc_benchmark"]


def test_dated_ea_request_with_no_observation_near_the_date_is_an_explicit_empty_state(monkeypatch):
    sparse = {"10Y": [("2024-03-01", 2.5)]}
    monkeypatch.setitem(crvf_module._SOVEREIGN_HISTORY_FETCH, "EA", _history_fetch(sparse))
    res = _run(_fn().execute(country="EA", end_date="2026-06-10"))
    assert res.data["status"] == "empty"
    assert res.data["rows"] == []
    assert "Euro area AAA (ECB)" in res.data["reason"]


def test_failed_dated_history_is_unavailable_and_substitutes_no_latest_curve(monkeypatch):
    monkeypatch.setitem(crvf_module._SOVEREIGN_HISTORY_FETCH, "EA", _failing_history("ECB HTTP 503"))
    res = _run(_fn().execute(country="EA", lookback="1Y"))
    assert res.data["status"] == "provider_unavailable"
    assert res.data["rows"] == []
    assert not res.data.get("curves")
    assert "No curve is substituted" in res.data["reason"]
    assert "ECB HTTP 503" in res.data["reason"]


def test_dated_request_for_a_model_curve_is_still_unavailable_not_a_substitute(monkeypatch):
    monkeypatch.setitem(crvf_module._SOVEREIGN_HISTORY_FETCH, "JP", _history_fetch(JGB_HISTORY))
    res = _run(_fn().execute(country="JP", live_curve=False, lookback="1Y"))
    assert res.data["status"] == "provider_unavailable"
    assert res.data["rows"] == []


def test_non_us_dated_request_for_an_unwired_country_stays_unavailable_without_a_call(monkeypatch):
    calls: list[str] = []

    async def spy(start):
        calls.append("called")
        return None, "should not be called"

    monkeypatch.setitem(crvf_module._SOVEREIGN_HISTORY_FETCH, "EA", spy)
    res = _run(_fn().execute(country="TR", lookback="1Y"))
    assert res.data["status"] == "provider_unavailable"
    assert calls == []


# ── dated compare overlays ──────────────────────────────────────────


def test_dated_us_primary_draws_an_ea_overlay_on_the_same_dates(monkeypatch):
    monkeypatch.setitem(crvf_module._SOVEREIGN_HISTORY_FETCH, "EA", _history_fetch(ECB_HISTORY))
    res = _run(_fn(fred=_FakeKeyedFred()).execute(country="US", lookback="1Y", compare=["EA"]))
    curves = _curves(res)
    assert {"today", "lookback", "ea-anchor", "ea-comparison"} <= set(curves)
    assert curves["ea-anchor"]["target_date"] == "2026-11-05"
    assert curves["ea-comparison"]["target_date"] == "2025-11-05"
    assert curves["ea-comparison"]["source"].startswith("Euro area AAA (ECB)")
    assert res.data["compare_status"] == [
        {"id": "EA", "status": "ok", "tenors": 3, "as_of": "2026-11-05"}
    ]
    assert not any(s["status"] == "not_in_range" for s in res.data["compare_status"])


def test_dated_ea_primary_draws_a_us_fred_overlay_on_the_same_dates(monkeypatch):
    monkeypatch.setitem(crvf_module._SOVEREIGN_HISTORY_FETCH, "EA", _history_fetch(ECB_HISTORY))
    res = _run(_fn(fred=_FakeKeyedFred()).execute(country="EA", lookback="3M", compare=["US"]))
    curves = _curves(res)
    assert {"today", "lookback", "us-anchor", "us-comparison"} <= set(curves)
    assert curves["us-comparison"]["target_date"] == date.fromisoformat(curves["lookback"]["target_date"]).isoformat()
    assert curves["us-anchor"]["source"] == "FRED DGS* Treasury curve"
    assert res.data["compare_status"][0]["status"] == "ok"


def test_failed_dated_compare_curve_is_reported_and_left_off_the_chart(monkeypatch):
    monkeypatch.setitem(crvf_module._SOVEREIGN_HISTORY_FETCH, "EA", _failing_history("ECB HTTP 500"))
    monkeypatch.setitem(crvf_module._SOVEREIGN_HISTORY_FETCH, "CA", _history_fetch(BOC_HISTORY))
    res = _run(_fn(fred=_FakeKeyedFred()).execute(country="US", lookback="1Y", compare=["EA", "CA"]))
    status = {s["id"]: s for s in res.data["compare_status"]}
    assert status["EA"]["status"] == "provider_unavailable"
    assert "ECB HTTP 500" in status["EA"]["reason"]
    assert status["CA"]["status"] == "ok"
    curves = _curves(res)
    assert "ea-anchor" not in curves
    assert "ca-anchor" in curves
    assert "today" in curves  # the primary is still drawn


def test_dated_compare_never_fetches_the_latest_only_path(monkeypatch):
    async def latest_only(*args, **kwargs):
        raise AssertionError("a dated request must read the dated history, not the latest curve")

    monkeypatch.setitem(crvf_module._SOVEREIGN_FETCH, "EA", latest_only)
    monkeypatch.setitem(crvf_module._SOVEREIGN_HISTORY_FETCH, "EA", _history_fetch(ECB_HISTORY))
    res = _run(_fn(fred=_FakeKeyedFred()).execute(country="US", end_date="2026-06-10", compare=["EA"]))
    assert res.data["compare_status"][0]["status"] == "ok"


def test_undated_compare_keeps_the_latest_official_overlay(monkeypatch):
    monkeypatch.setitem(crvf_module._SOVEREIGN_FETCH, "EA", lambda: _ok_latest(ECB_HISTORY))
    res = _run(_fn(fred=_FakeKeyedFred()).execute(country="US", compare=["EA"]))
    assert any(c["id"] == "ea-latest" for c in res.data["curves"])


async def _ok_latest(curve):
    return curve, None


def test_dated_official_curve_places_every_maturity_on_its_true_year(monkeypatch):
    history = {"40Y": _daily(2.0), "10Y": _daily(1.8)}
    monkeypatch.setitem(crvf_module._SOVEREIGN_HISTORY_FETCH, "JP", _history_fetch(history))
    res = _run(_fn().execute(country="JP", end_date="2026-06-10"))
    years = {p["tenor"]: p["tenor_years"] for p in _curves(res)["today"]["points"]}
    assert years == {"10Y": 10.0, "40Y": 40.0}
