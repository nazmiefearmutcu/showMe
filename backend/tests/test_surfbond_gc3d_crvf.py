"""Surface bond package: GC3D datasets (nominal, real, breakeven, forward) and CRVF overlay.

FRED is never reached: every test injects a fake keyless CSV client that
answers per series id from a fixed table.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import pytest

from showme.engine.core.base_function import FunctionDeps
from showme.engine.functions._fred_csv import reset_fred_csv_cache
from showme.engine.functions.bond._curve_surface import (
    breakeven_points,
    crosscheck,
    forward_points,
    series_from_frame,
    snapshot_value,
)


def _run(coro):
    return asyncio.run(coro)


class _Resp:
    def __init__(self, text: str) -> None:
        self.text = text

    def raise_for_status(self) -> None:
        return None


class _TableClient:
    """Answers each FRED series id from ``table``: sid -> [(days_ago, value)]."""

    def __init__(self, table: dict[str, list[tuple[int, float]]]) -> None:
        self._table = table
        self.calls: list[str] = []

    async def get(self, url, timeout=None):
        self.calls.append(url)
        sid = url.split("id=")[1].split("&")[0]
        today = datetime.now(timezone.utc).date()
        rows = self._table.get(sid, [])
        body = "\n".join(f"{today - timedelta(days=d)},{v}" for d, v in rows)
        return _Resp("observation_date,value\n" + body)


@pytest.fixture(autouse=True)
def _fresh_cache():
    reset_fred_csv_cache()
    yield
    reset_fred_csv_cache()


# ── pure helpers ──────────────────────────────────────────────────────────


def test_series_from_frame_drops_nan_and_keeps_dates() -> None:
    import pandas as pd

    frame = pd.DataFrame({"value": [4.1, float("nan"), 4.3]},
                         index=pd.to_datetime(["2026-01-02", "2026-01-03", "2026-01-04"]))
    assert series_from_frame(frame) == {"2026-01-02": 4.1, "2026-01-04": 4.3}


def test_breakeven_is_nominal_minus_real_on_shared_dates_only() -> None:
    nominal = {"10Y": {"2026-01-02": 4.5, "2026-01-03": 4.6}}
    real = {"10Y": {"2026-01-02": 2.0}}
    points = breakeven_points(nominal, real, {"10Y": 10.0})
    assert [(p["date"], round(p["value"], 6)) for p in points] == [("2026-01-02", 2.5)]
    assert points[0]["yield"] == points[0]["value"]


def test_forward_uses_stated_simple_formula() -> None:
    # f = (y2*t2 - y1*t1) / (t2 - t1) with y in percent: (4.5*10 - 4.0*2) / 8
    nominal = {"2Y": {"2026-01-02": 4.0}, "10Y": {"2026-01-02": 4.5}}
    points = forward_points(nominal, ["2Y", "10Y"], {"2Y": 2.0, "10Y": 10.0})
    assert len(points) == 1
    assert points[0]["tenor"] == "2Y→10Y"
    assert points[0]["value"] == pytest.approx(4.625)
    assert points[0]["tenor_years"] == pytest.approx(6.0)


def test_forward_skips_missing_legs_instead_of_zero() -> None:
    nominal = {"2Y": {"2026-01-02": 4.0}, "10Y": {"2026-01-03": 4.5}}
    assert forward_points(nominal, ["2Y", "10Y"], {"2Y": 2.0, "10Y": 10.0}) == []


def test_crosscheck_reports_bp_and_none_without_overlap() -> None:
    model = {"5Y": {"2026-01-02": 2.50}}
    published = {"5Y": {"2026-01-02": 2.48}}
    result = crosscheck(model, published)
    assert result["n"] == 1
    assert result["max_abs_diff_bp"] == pytest.approx(2.0)
    empty = crosscheck(model, {"5Y": {"2026-02-02": 2.0}})
    assert empty == {"n": 0, "max_abs_diff_bp": None, "mean_abs_diff_bp": None}


def test_snapshot_value_is_gap_outside_tolerance() -> None:
    series = {"2026-01-01": 4.0, "2026-01-10": 4.2}
    assert snapshot_value(series, "2026-01-11", 7) == (4.2, "2026-01-10")
    assert snapshot_value(series, "2026-03-01", 7) is None
    assert snapshot_value(series, "2025-12-01", 7) is None


# ── GC3D datasets ───────────────────────────────────────────────────────────


def _gc3d(client):
    from showme.engine.functions.bond.gc3d import GC3DFunctionLive

    fn = GC3DFunctionLive(FunctionDeps())
    fn._http_client = client
    return fn


def test_gc3d_real_dataset_uses_tips_series_and_flags_unsupported_tenors() -> None:
    client = _TableClient({"DFII10": [(1, 2.0), (0, 2.1)]})
    out = _run(_gc3d(client).execute(dataset="real", tenors=["3M", "10Y"], days=90))
    assert out.data["dataset"] == "real"
    assert out.data["series_ids"] == {"10Y": "DFII10"}
    assert {p["tenor"] for p in out.data["surface"]} == {"10Y"}
    assert "3M" in out.data["missing_tenors"]
    assert any("No TIPS series for 3M" in w for w in out.warnings), out.warnings


def test_gc3d_breakeven_is_nominal_minus_real_with_crosscheck() -> None:
    table = {
        "DGS5": [(1, 4.0), (0, 4.0)],
        "DFII5": [(1, 1.0), (0, 1.0)],
        "T5YIE": [(1, 3.0), (0, 3.0)],
    }
    out = _run(_gc3d(_TableClient(table)).execute(dataset="breakeven", tenors=["5Y"], days=90))
    values = {p["date"]: p["value"] for p in out.data["surface"]}
    assert values and all(v == pytest.approx(3.0) for v in values.values())
    cross = out.data["crosscheck"]
    assert cross["n"] == 2
    assert cross["max_abs_diff_bp"] == pytest.approx(0.0)
    assert out.data["series_ids"] == {"5Y": "DGS5 - DFII5"}


def test_gc3d_breakeven_without_tips_at_tenor_is_reported_not_zero() -> None:
    out = _run(_gc3d(_TableClient({})).execute(dataset="breakeven", tenors=["3M"], days=90))
    assert out.data["status"] == "provider_unavailable"
    assert out.data["surface"] == []


def test_gc3d_forward_needs_two_tenors() -> None:
    out = _run(_gc3d(_TableClient({})).execute(dataset="forward", tenors=["10Y"], days=90))
    assert out.data["status"] == "provider_unavailable"
    assert "two selected tenors" in out.data["reason"]


def test_gc3d_forward_dataset_from_fred_par_curve() -> None:
    table = {"DGS2": [(1, 4.0), (0, 4.0)], "DGS10": [(1, 4.5), (0, 4.5)]}
    out = _run(_gc3d(_TableClient(table)).execute(dataset="forward", tenors=["2Y", "10Y"], days=90))
    assert out.sources == ["fred"]
    assert out.data["tenors"] == ["2Y→10Y"]
    assert all(p["value"] == pytest.approx(4.625) for p in out.data["surface"])
    assert "Simple forward rate" in out.data["methodology"]


def test_gc3d_unknown_dataset_is_input_error_without_fetch() -> None:
    client = _TableClient({})
    out = _run(_gc3d(client).execute(dataset="bogus"))
    assert out.data["status"] == "input_error"
    assert client.calls == []


def test_gc3d_no_fred_observations_is_unavailable_with_no_values() -> None:
    out = _run(_gc3d(_TableClient({})).execute(dataset="nominal", tenors=["10Y"], days=90))
    assert out.data["status"] == "provider_unavailable"
    assert out.data["surface"] == []
    assert out.sources == []


def test_gc3d_dataset_default_is_nominal_and_seed_declares_it() -> None:
    from showme.manifest.seeds.gc3d_seed import gc3d

    assert gc3d.defaults["dataset"] == "nominal"
    dataset_spec = next(s for s in gc3d.inputs if s.name == "dataset")
    assert dataset_spec.options == ["nominal", "real", "breakeven", "forward"]


# ── CRVF snapshot overlay ──────────────────────────────────────────────────


def _crvf(client):
    from showme.engine.functions.bond.crvf import CRVFFunction

    fn = CRVFFunction(FunctionDeps())
    fn._http_client = client
    return fn


def test_crvf_overlay_builds_dated_snapshots_and_leaves_gaps_null() -> None:
    table = {
        "DGS10": [(365, 4.0), (91, 4.1), (30, 4.2), (7, 4.3), (0, 4.4)],
        # DGS30 has no observation old enough for the 1Y snapshot: that must be a gap.
        "DGS30": [(30, 4.6), (0, 4.7)],
    }
    out = _run(_crvf(_TableClient(table)).execute())
    assert out.sources == ["fred"]
    curves = {c["id"]: c for c in out.data["curves"]}
    assert list(curves) == ["today", "1w", "1m", "3m", "1y"]

    def y(curve_id: str, tenor: str):
        pt = next(p for p in curves[curve_id]["points"] if p["tenor"] == tenor)
        return pt["yield"]

    assert y("today", "10Y") == pytest.approx(4.4)
    assert y("1w", "10Y") == pytest.approx(4.3)
    assert y("1m", "10Y") == pytest.approx(4.2)
    assert y("3m", "10Y") == pytest.approx(4.1)
    assert y("1y", "10Y") == pytest.approx(4.0)
    assert y("1y", "30Y") is None
    assert y("today", "30Y") == pytest.approx(4.7)


def test_crvf_overlay_failure_keeps_live_curve() -> None:
    class _NoHistory(_TableClient):
        async def get(self, url, timeout=None):
            raise RuntimeError("offline")

    out = _run(_crvf(_NoHistory({})).execute())
    assert out.data["status"] == "provider_unavailable"
    assert "curves" not in out.data or out.data.get("curves") in (None, [])
