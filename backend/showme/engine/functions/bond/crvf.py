"""CRVF — Yield Curve."""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.macro import sovereign_curve_adapter as cv
from showme.engine.functions._fred_csv import (
    _KeylessFredCSV,
    fetch_fred_csv_series,
    fred_with_keyless_fallback,
)
from showme.engine.functions.bond._curve_surface import (
    latest_date,
    series_from_frame,
    snapshot_value,
)

LOG = logging.getLogger("showme.engine.functions.crvf")

_NON_US_REASON = (
    "No curve is wired for {country}: CRVF's sources are FRED's US Treasury (DGS*) "
    "curve and the keyless EA, JP and CA official curves, so no {country} curve is returned."
)
_NON_US_NEXT_ACTIONS = [
    "Use country=US for the FRED Treasury curve.",
    "Use Yield & Spread Analytics (YAS) to price a specific bond.",
]


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in {"1", "true", "yes", "on"}


def _live_requested(params: dict[str, Any]) -> bool:
    """Live FRED is the default; ``reference`` and ``live_curve=false`` opt out.

    ``live_curve`` is the manifest switch. ``reference`` stays as a legacy
    alias so existing callers keep the canned curve.
    """
    if _truthy(params.get("reference")):
        return False
    raw = params.get("live_curve")
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return True
    return _truthy(raw)


def _requested_tenors(raw: Any) -> list[str] | None:
    """Normalise the ``tenors`` input (list or comma string); None = all."""
    if raw is None:
        return None
    if isinstance(raw, str):
        items: list[Any] = raw.split(",")
    elif isinstance(raw, (list, tuple, set)):
        items = list(raw)
    else:
        items = [raw]
    tenors = [str(item).strip().upper() for item in items if str(item).strip()]
    return tenors or None


def _filter_curve(curve: dict[str, float], tenors: list[str] | None) -> dict[str, float]:
    if tenors is None:
        return curve
    wanted = set(tenors)
    return {tenor: value for tenor, value in curve.items() if tenor in wanted}


def _curve_model() -> dict[str, float]:
    return {
        "1M": 5.32,
        "3M": 5.28,
        "6M": 5.15,
        "1Y": 4.92,
        "2Y": 4.62,
        "5Y": 4.38,
        "10Y": 4.45,
        "30Y": 4.67,
    }


_TENOR_YEARS = {
    "1M": 1 / 12,
    "2M": 2 / 12,
    "4M": 4 / 12,
    "3M": 0.25,
    "6M": 0.5,
    "1Y": 1.0,
    "2Y": 2.0,
    "3Y": 3.0,
    "5Y": 5.0,
    "7Y": 7.0,
    "10Y": 10.0,
    "20Y": 20.0,
    "30Y": 30.0,
}
# The official curves carry more maturities (4Y, 6Y, 8Y, 9Y, 15Y, 25Y, 40Y); their
# years come from the sovereign adapter so a dated overlay places every point correctly.
for _tenor, _years in cv.TENOR_YEARS.items():
    _TENOR_YEARS.setdefault(_tenor, _years)

# FredAdapter.yield_curve() (and the keyless CSV shim) return raw FRED
# series ids; _curve_payload filters on tenor labels. Without this mapping
# every live curve row was silently dropped (rows=[]) — caught while
# wiring the keyless CSV fallback (2026-09-08). R2 L-2: the monthly bill
# ids (DGS1MO/DGS2MO/DGS4MO, served by the keyed adapter path) used to
# fall through the _TENOR_YEARS filter and silently drop as well; they now
# map to fractional years end-to-end.
_SERIES_TO_TENOR = {
    "DGS1MO": "1M",
    "DGS2MO": "2M",
    "DGS4MO": "4M",
    "DGS3MO": "3M",
    "DGS6MO": "6M",
    "DGS1": "1Y",
    "DGS2": "2Y",
    "DGS3": "3Y",
    "DGS5": "5Y",
    "DGS7": "7Y",
    "DGS10": "10Y",
    "DGS20": "20Y",
    "DGS30": "30Y",
}


def _curve_payload(
    country: str,
    curve: dict[str, float],
    source_mode: str,
    as_of_by_tenor: dict[str, str] | None = None,
    tenor_filter: list[str] | None = None,
) -> dict[str, Any]:
    as_of_by_tenor = as_of_by_tenor or {}
    rows = [
        {
            "country": country,
            "tenor": tenor,
            "tenor_years": _TENOR_YEARS.get(tenor, 0),
            "yield": float(value),
            # The FRED observation date for this tenor; None when the
            # provider does not report it (never the fetch date).
            "as_of": as_of_by_tenor.get(tenor),
        }
        for tenor, value in curve.items()
        if tenor in _TENOR_YEARS
    ]
    rows.sort(key=lambda row: float(row["tenor_years"]))
    as_of_values = [row["as_of"] for row in rows if row["as_of"]]
    return {
        "rows": rows,
        "curve": rows,
        "summary": {
            "country": country,
            "tenors": len(rows),
            "source_mode": source_mode,
            "as_of": max(as_of_values) if as_of_values else None,
            "tenor_filter": list(tenor_filter) if tenor_filter else None,
            "latest_10y": next((row["yield"] for row in rows if row["tenor"] == "10Y"), None),
        },
        "methodology": "CRVF returns a sovereign yield curve ordered by maturity. The chart uses tenor_years on the x-axis and yield on the y-axis, so it is a true maturity curve rather than a row-index line.",
        "field_dictionary": {
            "tenor": "Curve maturity label.",
            "tenor_years": "Numeric maturity used for the curve x-axis.",
            "yield": "Annualized yield percentage for that tenor.",
            "as_of": "FRED observation date of that tenor's yield (null when the provider does not report it).",
        },
    }


_LIVE_UNAVAILABLE_REASON = (
    "FRED live US curve unavailable ({detail}). The static computed model is not "
    "served in place of a live request; the API caller can set live_curve=false to view it, labelled as a model."
)
_LIVE_UNAVAILABLE_NEXT = [
    "Retry later: FRED did not return the DGS* Treasury yields.",
    "Set live_curve=false to view the labelled computed_model curve (not live).",
    "Use Yield & Spread Analytics (YAS) to price a specific bond.",
]


def _no_match_warnings(tenor_filter: list[str] | None, curve: dict[str, float]) -> list[str]:
    if tenor_filter and not curve:
        return [f"no curve point matches tenors={','.join(tenor_filter)}"]
    return []


def _empty_selection(tenor_filter: list[str] | None, curve: dict[str, float]) -> dict[str, Any]:
    """Explicit ``empty`` state when the tenor filter selects no curve point.

    The data is not invented to fill the gap: the caller gets the reason and
    the next step, and the pane shows them instead of a generic message.
    """
    if not (tenor_filter and not curve):
        return {}
    wanted = ",".join(tenor_filter)
    return {
        "status": "empty",
        "reason": f"No curve point matches tenors={wanted}; the catalog covers 1M to 30Y.",
        "next_actions": [
            "Choose tenors from the catalog (1M to 30Y) or clear the tenor filter.",
        ],
    }


async def _keyless_curve_with_dates(
    client: Any, frames_out: dict[str, Any] | None = None,
) -> tuple[dict[str, float], dict[str, str]]:
    """Latest value and FRED observation date per series, one fetch per series.

    Value and date come from the same frame. A failed fetch is not cached,
    so a second pass over the series would refetch it.
    """
    curve: dict[str, float] = {}
    dates: dict[str, str] = {}
    for series_id in _KeylessFredCSV._CURVE_IDS:
        try:
            frame = await fetch_fred_csv_series(series_id, client=client)
        except Exception:  # noqa: BLE001 - a missing series is reported by absence
            frame = None
        if frame is None or frame.empty:
            continue
        if frames_out is not None:
            frames_out[series_id] = frame
        value = float(frame["value"].iloc[-1])
        if value != value:
            continue
        tenor = _SERIES_TO_TENOR.get(series_id, series_id)
        curve[tenor] = value
        dates[tenor] = frame.index[-1].date().isoformat()
    return curve, dates


async def _keyed_curve_with_dates(fred: Any) -> tuple[dict[str, float], dict[str, str]]:
    """Keyed FRED: value and observation date from one adapter call.

    An adapter that reports only values (no ``yield_curve_observations``)
    yields no dates, so as_of stays null rather than a fetch date.
    """
    observe = getattr(fred, "yield_curve_observations", None)
    if observe is not None:
        observations = await observe()
    else:
        observations = {sid: (value, None) for sid, value in (await fred.yield_curve()).items()}
    curve: dict[str, float] = {}
    dates: dict[str, str] = {}
    for sid, (value, when) in observations.items():
        if value is None or value != value:
            continue
        tenor = _SERIES_TO_TENOR.get(sid, sid)
        curve[tenor] = float(value)
        if when is not None:
            dates[tenor] = when.date().isoformat()
    return curve, dates


async def _fetch_live_curve(
    fred: Any, client: Any, frames_out: dict[str, Any] | None = None,
) -> tuple[dict[str, float], dict[str, str], str]:
    """Return (curve, as_of_by_tenor, failure_detail); detail is empty on success.

    On the keyless path the full FRED frames are also handed back through
    ``frames_out`` so the snapshot overlay reuses them (no second request).
    """
    if isinstance(fred, _KeylessFredCSV):
        curve, dates = await _keyless_curve_with_dates(client, frames_out)
        return curve, dates, "" if curve else "fredgraph.csv returned no usable DGS* yields"
    try:
        curve, dates = await _keyed_curve_with_dates(fred)
    except Exception as e:  # noqa: BLE001 - the reason is reported, never hidden
        reason = str(e) or e.__class__.__name__
        LOG.warning("CRVF live curve fetch failed: %s", reason)
        return {}, {}, reason
    return curve, dates, "" if curve else "FRED returned no usable DGS* yields"


# Overlay snapshots: each is the curve as published on (anchor - back days),
# taken from the same FRED history. A tenor with no observation inside the
# tolerance is a null gap, never a carried-forward or zero value.
_SNAPSHOTS: tuple[tuple[str, str, int], ...] = (
    ("today", "Today", 0),
    ("1w", "1 week ago", 7),
    ("1m", "1 month ago", 30),
    ("3m", "3 months ago", 91),
    ("1y", "1 year ago", 365),
)
_SNAPSHOT_TOLERANCE_DAYS = 7
# Publisher label of the FRED curve, carried on every US curve so the pane can
# name the source of each drawn curve.
_FRED_SOURCE = "FRED DGS* Treasury curve"
_HISTORY_LOOKBACK_DAYS = 400
_HISTORY_TIMEOUT_S = 8.0
# User lookback presets, in calendar days back from the anchor date. 5D is
# 7 calendar days, which is about five trading days.
_LOOKBACK_DAYS: dict[str, int] = {"1D": 1, "5D": 7, "1M": 30, "3M": 91, "1Y": 365}
_HISTORY_MARGIN_DAYS = 30
_RANGE_MODEL_REASON = (
    "The labelled computed model is a static snapshot with no history, so a date or lookback needs "
    "Live FRED (live_curve on). No model curve is substituted."
)
_RANGE_MODEL_NEXT = [
    "Turn Live FRED on to draw the dated US curve.",
    "Clear the date range and lookback to view the labelled computed model.",
]


@dataclass(frozen=True)
class _DateRequest:
    """Validated lookback and date-range inputs; ``warnings`` name each ignored input."""

    lookback: str | None
    start: str | None
    end: str | None
    warnings: tuple[str, ...]

    @property
    def active(self) -> bool:
        return bool(self.lookback or self.start or self.end)


def _iso_day(raw: Any, name: str) -> tuple[str | None, str | None]:
    text = str(raw or "").strip()
    if not text:
        return None, None
    try:
        return date.fromisoformat(text).isoformat(), None
    except ValueError:
        return None, f"{name}={text} is not a YYYY-MM-DD date, so it is ignored."


def _date_request(params: dict[str, Any]) -> _DateRequest:
    """Parse ``lookback``, ``start_date`` and ``end_date``; invalid values are reported, never guessed."""
    warnings: list[str] = []
    raw_lookback = str(params.get("lookback") or "").strip().upper()
    lookback: str | None = None
    if raw_lookback:
        if raw_lookback in _LOOKBACK_DAYS:
            lookback = raw_lookback
        else:
            warnings.append(
                f"lookback={raw_lookback} is not a preset (use {', '.join(_LOOKBACK_DAYS)}), so it is ignored."
            )
    start, start_error = _iso_day(params.get("start_date"), "start_date")
    end, end_error = _iso_day(params.get("end_date"), "end_date")
    warnings.extend(error for error in (start_error, end_error) if error)
    if start and end and start > end:
        warnings.append(f"start_date {start} is after end_date {end}, so the date range is ignored.")
        start = None
    if start and lookback:
        warnings.append("start_date overrides the lookback, so the lookback is ignored.")
        lookback = None
    return _DateRequest(lookback=lookback, start=start, end=end, warnings=tuple(warnings))


def _history_days(req: _DateRequest) -> int:
    """FRED history window: the default 400 days, widened to reach a requested start or lookback."""
    if not req.active:
        return _HISTORY_LOOKBACK_DAYS
    today = datetime.now(timezone.utc).date()
    earliest = min([today, *(date.fromisoformat(d) for d in (req.start, req.end) if d)])
    span = (today - earliest).days
    if req.lookback:
        span += _LOOKBACK_DAYS[req.lookback]
    return max(_HISTORY_LOOKBACK_DAYS, span + _HISTORY_MARGIN_DAYS)


def _comparison(req: _DateRequest, anchor: str | None) -> tuple[str | None, str]:
    """The comparison date and its label: an explicit start date, else anchor minus the lookback."""
    if req.start:
        return req.start, f"From {req.start}"
    if req.lookback and anchor:
        target = (date.fromisoformat(anchor) - timedelta(days=_LOOKBACK_DAYS[req.lookback])).isoformat()
        return target, f"Lookback {req.lookback} ({target})"
    return None, ""


def _date_range_payload(req: _DateRequest, anchor: str | None, comparison: str | None) -> dict[str, Any]:
    return {
        "applied": req.active,
        "lookback": req.lookback,
        "lookback_days": _LOOKBACK_DAYS[req.lookback] if req.lookback else None,
        "start_date": req.start,
        "end_date": req.end,
        "anchor_date": anchor,
        "comparison_date": comparison,
        "warnings": list(req.warnings),
    }


async def _history_by_tenor(fred: Any, lookback_days: int = _HISTORY_LOOKBACK_DAYS) -> dict[str, dict[str, float]]:
    """Dated FRED history per tenor for the snapshot overlay; failures are left out."""
    if not hasattr(fred, "series"):
        return {}
    start = (datetime.now(timezone.utc) - timedelta(days=lookback_days)).strftime("%Y-%m-%d")
    history: dict[str, dict[str, float]] = {}
    for series_id in _KeylessFredCSV._CURVE_IDS:
        tenor = _SERIES_TO_TENOR.get(series_id, series_id)
        try:
            frame = await asyncio.wait_for(fred.series(series_id, start=start), timeout=_HISTORY_TIMEOUT_S)
        except Exception:  # noqa: BLE001 - a missing series is reported by absence
            continue
        values = series_from_frame(frame)
        if values:
            history[tenor] = values
    return history


def _history_from_frames(frames: dict[str, Any]) -> dict[str, dict[str, float]]:
    """Dated history per tenor from frames already fetched for the live curve."""
    history: dict[str, dict[str, float]] = {}
    for series_id, frame in frames.items():
        values = series_from_frame(frame)
        if values:
            history[_SERIES_TO_TENOR.get(series_id, series_id)] = values
    return history


def _snapshot_curve(
    history: dict[str, dict[str, float]],
    tenor_filter: list[str] | None,
    target: str,
    curve_id: str,
    label: str,
    source: str = _FRED_SOURCE,
) -> dict[str, Any]:
    """One curve as published on ``target``: the last observation within tolerance per tenor."""
    tenors = sorted(
        (t for t in history if tenor_filter is None or t in tenor_filter),
        key=lambda t: _TENOR_YEARS.get(t, 0),
    )
    points: list[dict[str, Any]] = []
    for tenor in tenors:
        hit = snapshot_value(history[tenor], target, _SNAPSHOT_TOLERANCE_DAYS)
        points.append({
            "tenor": tenor,
            "tenor_years": _TENOR_YEARS.get(tenor, 0),
            "yield": hit[0] if hit else None,
            "as_of": hit[1] if hit else None,
        })
    return {
        "id": curve_id,
        "label": label,
        "source": source,
        "target_date": target,
        "available_tenors": sum(1 for p in points if p["yield"] is not None),
        "points": points,
    }


def _snapshot_curves(
    history: dict[str, dict[str, float]],
    tenor_filter: list[str] | None,
    anchor: str | None = None,
    anchor_label: str = "Today",
    source: str = _FRED_SOURCE,
) -> list[dict[str, Any]]:
    """Curves on the anchor date and on each look-back date, all from one history."""
    if anchor is None:
        anchor = latest_date(history.values())
    if anchor is None:
        return []
    anchor_day = datetime.fromisoformat(anchor).date()
    curves: list[dict[str, Any]] = []
    for curve_id, label, back in _SNAPSHOTS:
        target = (anchor_day - timedelta(days=back)).isoformat()
        curves.append(
            _snapshot_curve(
                history, tenor_filter, target, curve_id,
                anchor_label if back == 0 else label, source,
            )
        )
    return curves


def _dated_curves(
    history: dict[str, dict[str, float]],
    tenor_filter: list[str] | None,
    req: _DateRequest,
    anchor: str | None,
    comparison_date: str | None,
    comparison_label: str,
    source: str,
    anchor_label: str,
    publisher: str,
) -> tuple[list[dict[str, Any]], list[str]]:
    """The curves a request draws from one publisher's history, and any range warnings.

    No lookback or start date: the five snapshots on the anchor date. A lookback or
    start date: the anchor curve next to one comparison curve.
    """
    if not (req.lookback or req.start):
        return _snapshot_curves(history, tenor_filter, anchor, anchor_label, source), []
    curves: list[dict[str, Any]] = []
    warnings: list[str] = []
    if anchor:
        curves.append(_snapshot_curve(history, tenor_filter, anchor, "today", anchor_label, source))
    if comparison_date:
        comparison = _snapshot_curve(
            history, tenor_filter, comparison_date,
            "lookback" if req.lookback else "range-start", comparison_label, source,
        )
        curves.append(comparison)
        if not comparison["available_tenors"]:
            warnings.append(
                f"No {publisher} observation within {_SNAPSHOT_TOLERANCE_DAYS} days of {comparison_date}, "
                "so the comparison curve is left off the chart."
            )
    else:
        warnings.append(
            f"No {publisher} history is available to place the lookback, so no comparison curve is drawn."
        )
    return curves, warnings


def _history_start(lookback_days: int) -> str:
    """First day of the month ``lookback_days`` before today, so cached history is reused within a month."""
    day = datetime.now(timezone.utc).date() - timedelta(days=lookback_days)
    return day.replace(day=1).isoformat()


def _curve_obs_history(curve: dict[str, list[tuple[str, float]]]) -> dict[str, dict[str, float]]:
    """Adapter observations (tenor -> [(date, yield)]) as the snapshot history shape."""
    history: dict[str, dict[str, float]] = {}
    for tenor, observations in curve.items():
        if tenor not in cv.TENOR_YEARS or not observations:
            continue
        history[tenor] = {day: float(value) for day, value in observations}
    return history


# Keyless non-US curves: the same official sources as the SOVR sovereign
# monitor (sovereign_curve_adapter). Each entry: (display name, source label,
# source key). The euro-area curve is the ECB AAA government curve, not a German
# Bund curve, so it is labelled euro area and never shown as Germany.
_SOVEREIGN_CURVES: dict[str, tuple[str, str, str]] = {
    "EA": ("Euro area AAA (ECB)", "ECB AAA government spot curve (Svensson)", "ecb_aaa"),
    "JP": ("Japan", "Ministry of Finance JGB yields", "mof_jgb"),
    "CA": ("Canada", "Bank of Canada benchmark bond yields (Valet)", "boc_benchmark"),
}
# Curves that the overlay (``compare``) can draw next to the primary curve.
_COMPARE_CODES: tuple[str, ...] = ("US", "EA", "JP", "CA")
_SOVEREIGN_FETCH: dict[str, Any] = {
    "EA": lambda: cv.fetch_ecb_aaa_curve(),
    "JP": lambda: cv.fetch_jgb_curve(),
    "CA": lambda: cv.fetch_boc_curve(),
}
# Dated history per official curve, from the same publisher. The MoF JGB file is
# the full history already, so the start day only bounds the ECB and BoC requests.
_SOVEREIGN_HISTORY_FETCH: dict[str, Any] = {
    "EA": lambda start: cv.fetch_ecb_aaa_curve(start=start),
    "JP": lambda start: cv.fetch_jgb_curve(),
    "CA": lambda start: cv.fetch_boc_curve(start=start),
}
_SOVEREIGN_NEXT_ACTIONS = [
    "Use country=US for the FRED Treasury curve.",
    "Use country=EA, JP or CA for another keyless official curve.",
]
_SOVEREIGN_METHODOLOGY = (
    "Sovereign curves come from the official publisher of each country (no key): the ECB AAA "
    "government spot curve for the euro area, the Ministry of Finance JGB yields for Japan and the "
    "Bank of Canada benchmark yields for Canada. Each row is the latest published yield for a tenor, "
    "with its own observation date; a tenor the publisher does not carry is absent, never zero. "
    "Compare overlays other curves on the same tenor axis; spread and change tracks are measured "
    "against the today curve."
)


def _requested_compare(raw: Any) -> list[str]:
    """``compare`` codes (list or comma string) limited to the overlay-able curves."""
    codes: list[str] = []
    for code in _requested_tenors(raw) or []:
        if code in _COMPARE_CODES and code not in codes:
            codes.append(code)
    return codes


def _select_points(points: list[dict[str, Any]], tenor_filter: list[str] | None) -> list[dict[str, Any]]:
    if tenor_filter is None:
        return list(points)
    wanted = set(tenor_filter)
    return [p for p in points if p["tenor"] in wanted]


def _points_as_of(points: list[dict[str, Any]]) -> str | None:
    dates = [p["as_of"] for p in points if p.get("as_of")]
    return max(dates) if dates else None


def _curve_entry(curve_id: str, label: str, points: list[dict[str, Any]], source: str) -> dict[str, Any]:
    """One overlay curve in the same shape the snapshot overlay uses, with its own publisher label."""
    return {
        "id": curve_id,
        "label": label,
        "source": source,
        "target_date": _points_as_of(points),
        "available_tenors": sum(1 for p in points if p["yield"] is not None),
        "points": points,
    }


async def _sovereign_all(code: str) -> tuple[list[dict[str, Any]], str]:
    """Latest yield per tenor of a keyless non-US curve, by maturity, and the failure reason ("" on success)."""
    try:
        curve, error = await _SOVEREIGN_FETCH[code]()
    except Exception as exc:  # noqa: BLE001 - the failure is reported, never hidden
        LOG.warning("CRVF %s curve fetch failed: %s", code, exc)
        return [], type(exc).__name__
    if curve is None:
        return [], error or "no observations"
    points = [
        {
            "tenor": p["tenor"],
            "tenor_years": p["years"],
            "yield": p["yield_pct"],
            "as_of": p["as_of"],
        }
        for p in cv.latest_points(curve)
    ]
    return points, ("" if points else "the source returned no usable yields")


async def _us_today_points(fred: Any, client: Any) -> tuple[list[dict[str, Any]], str]:
    """The US live FRED curve as overlay points (each with its own observation date)."""
    curve, dates, detail = await _fetch_live_curve(fred, client)
    if not curve:
        return [], detail or "FRED returned no usable DGS* yields"
    points = [
        {
            "tenor": tenor,
            "tenor_years": _TENOR_YEARS[tenor],
            "yield": float(value),
            "as_of": dates.get(tenor),
        }
        for tenor, value in curve.items()
        if tenor in _TENOR_YEARS
    ]
    points.sort(key=lambda p: float(p["tenor_years"]))
    return points, ""


async def _compare_curves(
    codes: list[str],
    primary: str,
    tenor_filter: list[str] | None,
    fred: Any,
    client: Any,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Overlay curves for ``codes`` (never the primary) and a per-curve status.

    A curve that cannot be fetched is reported in its status and left off the
    chart: it is never drawn as zeros or copied from another curve.
    """
    curves: list[dict[str, Any]] = []
    status: list[dict[str, Any]] = []
    for code in codes:
        if code == primary:
            continue
        if code == "US":
            label = "United States latest"
            source = _FRED_SOURCE
            all_points, error = await _us_today_points(fred, client)
        else:
            name, publisher, _key = _SOVEREIGN_CURVES[code]
            label = f"{name} latest"
            source = f"{name}: {publisher}"
            all_points, error = await _sovereign_all(code)
        if error:
            status.append({"id": code, "status": "provider_unavailable", "reason": f"{label} unavailable ({error})"})
            continue
        points = _select_points(all_points, tenor_filter)
        if not points:
            status.append({"id": code, "status": "empty", "reason": "no tenor in the selection"})
            continue
        curves.append(_curve_entry(f"{code.lower()}-latest", label, points, source))
        status.append({"id": code, "status": "ok", "tenors": len(points), "as_of": _points_as_of(points)})
    return curves, status


async def _sovereign_history(code: str, lookback_days: int) -> tuple[dict[str, dict[str, float]], str]:
    """Dated history of a keyless official curve since ``lookback_days`` ago, and the failure reason ("" on success)."""
    try:
        curve, error = await _SOVEREIGN_HISTORY_FETCH[code](_history_start(lookback_days))
    except Exception as exc:  # noqa: BLE001 - the failure is reported, never hidden
        LOG.warning("CRVF %s history fetch failed: %s", code, exc)
        return {}, type(exc).__name__
    if curve is None:
        return {}, error or "no observations"
    history = _curve_obs_history(curve)
    return history, ("" if history else "the source returned no usable yields")


async def _dated_compare(
    codes: list[str],
    primary: str,
    tenor_filter: list[str] | None,
    req: _DateRequest,
    anchor: str,
    comparison_date: str | None,
    comparison_label: str,
    *,
    lookback_days: int,
    fred: Any,
    us_history: dict[str, dict[str, float]] | None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Overlay curves for ``codes`` on a dated request, each on the anchor date (and the comparison date).

    Every compare curve is read from its own publisher's history, so an overlay
    is drawn on the same date as the primary. A curve whose history cannot be
    read is reported in its status and left off the chart; nothing is substituted.
    """
    curves: list[dict[str, Any]] = []
    status: list[dict[str, Any]] = []
    for code in codes:
        if code == primary:
            continue
        if code == "US":
            name, source, publisher = "United States", _FRED_SOURCE, "FRED"
            history = us_history if us_history is not None else await _history_by_tenor(fred, lookback_days)
            error = "" if history else "FRED history is unavailable"
        else:
            name, publisher_label, _key = _SOVEREIGN_CURVES[code]
            source = f"{name}: {publisher_label}"
            history, error = await _sovereign_history(code, lookback_days)
        if error:
            status.append({"id": code, "status": "provider_unavailable", "reason": f"{name} unavailable ({error})"})
            continue
        anchor_curve = _snapshot_curve(
            history, tenor_filter, anchor, f"{code.lower()}-anchor", f"{name} as of {anchor}", source,
        )
        if not anchor_curve["available_tenors"]:
            status.append({
                "id": code,
                "status": "empty",
                "reason": f"No {publisher} observation within {_SNAPSHOT_TOLERANCE_DAYS} days of {anchor} for the selected tenors.",
            })
            continue
        curves.append(anchor_curve)
        if comparison_date and (req.lookback or req.start):
            comparison = _snapshot_curve(
                history, tenor_filter, comparison_date, f"{code.lower()}-comparison",
                f"{name} {comparison_label}", source,
            )
            if comparison["available_tenors"]:
                curves.append(comparison)
        status.append({"id": code, "status": "ok", "tenors": anchor_curve["available_tenors"], "as_of": anchor})
    return curves, status


@FunctionRegistry.register
class CRVFFunction(BaseFunction):
    code = "CRVF"
    name = "Yield Curve"
    category = "bond"

    def _unavailable(
        self,
        country: str,
        tenor_filter: list[str] | None,
        reason: str,
        next_actions: list[str] | None = None,
    ) -> FunctionResult:
        data: dict[str, Any] = {
            "status": "provider_unavailable",
            "reason": reason,
            "next_actions": list(next_actions or _NON_US_NEXT_ACTIONS),
        }
        data.update(_curve_payload(country, {}, "provider_unavailable", tenor_filter=tenor_filter))
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=data,
            sources=[],
            warnings=[reason],
            metadata={"country": country, "mode": "provider_unavailable",
                      "live": False, "data_mode": "unavailable"},
        )

    async def _sovereign_result(
        self, country: str, tenor_filter: list[str] | None, compare: list[str],
    ) -> FunctionResult:
        """Live keyless official curve (EA, JP, CA). Never the US levels under another label."""
        label, source_label, source_key = _SOVEREIGN_CURVES[country]
        all_points, error = await _sovereign_all(country)
        if error:
            reason = f"The {label} curve is unavailable ({error}). No curve is substituted."
            return self._unavailable(country, tenor_filter, reason, next_actions=_SOVEREIGN_NEXT_ACTIONS)
        points = _select_points(all_points, tenor_filter)
        as_of = _points_as_of(points) or _points_as_of(all_points)
        rows = [
            {
                "country": country,
                "tenor": p["tenor"],
                "tenor_years": p["tenor_years"],
                "yield": p["yield"],
                "as_of": p["as_of"],
            }
            for p in points
        ]
        client = getattr(self, "_http_client", None)
        fred = fred_with_keyless_fallback(self.deps.fred, client=client)
        compare_curves, compare_status = await _compare_curves(compare, country, tenor_filter, fred, client)
        data: dict[str, Any] = {
            "rows": rows,
            "curve": rows,
            "summary": {
                "country": country,
                "tenors": len(rows),
                "source_mode": "sovereign_official",
                "source_label": f"{label}: {source_label}",
                "as_of": as_of,
                "tenor_filter": list(tenor_filter) if tenor_filter else None,
                "latest_10y": next((p["yield"] for p in points if p["tenor"] == "10Y"), None),
                "snapshot_anchor": None,
            },
            "curves": [_curve_entry("today", f"{label} latest", points, f"{label}: {source_label}"), *compare_curves],
            "compare_status": compare_status,
            "methodology": _SOVEREIGN_METHODOLOGY,
            "field_dictionary": {
                "tenor": "Curve maturity label.",
                "tenor_years": "Numeric maturity used for the curve x-axis.",
                "yield": "Latest published yield percentage for that tenor.",
                "as_of": "Observation date of that tenor's yield, from the official publisher.",
            },
        }
        data.update(_empty_selection(tenor_filter, {p["tenor"]: p["yield"] for p in points}))
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=data,
            sources=[source_key],
            warnings=_no_match_warnings(tenor_filter, {p["tenor"]: p["yield"] for p in points}),
            metadata={"country": country, "mode": "sovereign_official",
                      "live": True, "data_mode": "live_official"},
        )

    def _no_observation(
        self,
        country: str,
        tenor_filter: list[str] | None,
        req: _DateRequest,
        anchor: str,
        *,
        publisher: str,
        sources: list[str],
        source_mode: str,
    ) -> FunctionResult:
        """Dated request with no observation on or before the anchor date: an explicit empty state."""
        reason = (
            f"No {publisher} observation on or before {anchor} within {_SNAPSHOT_TOLERANCE_DAYS} "
            "days for any tenor, so no curve is drawn for that date."
        )
        data = _curve_payload(country, {}, source_mode, tenor_filter=tenor_filter)
        data.update({
            "status": "empty",
            "reason": reason,
            "next_actions": [f"Choose an end date with {publisher} observations, or clear the end date."],
            "date_range": _date_range_payload(req, anchor, None),
        })
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=data,
            sources=sources,
            warnings=[reason, *req.warnings],
            metadata={"country": country, "mode": source_mode, "live": False, "data_mode": "live_official"},
        )

    async def _sovereign_dated(
        self, country: str, tenor_filter: list[str] | None, compare: list[str], req: _DateRequest,
    ) -> FunctionResult:
        """A lookback or date request for a keyless official curve, read from that publisher's own history."""
        label, source_label, source_key = _SOVEREIGN_CURVES[country]
        source = f"{label}: {source_label}"
        lookback_days = _history_days(req)
        history, error = await _sovereign_history(country, lookback_days)
        if error:
            reason = f"The {label} history is unavailable ({error}). No curve is substituted."
            return self._unavailable(country, tenor_filter, reason, next_actions=_SOVEREIGN_NEXT_ACTIONS)
        anchor = req.end or latest_date(history.values())
        if anchor is None:
            reason = f"The {label} history has no usable yields. No curve is substituted."
            return self._unavailable(country, tenor_filter, reason, next_actions=_SOVEREIGN_NEXT_ACTIONS)
        comparison_date, comparison_label = _comparison(req, anchor)
        anchor_label = f"As of {anchor}" if req.end else "Today"
        snapshot = [
            p for p in _snapshot_curve(history, None, anchor, "anchor", "", source)["points"]
            if p["yield"] is not None
        ]
        if not snapshot:
            return self._no_observation(
                country, tenor_filter, req, anchor,
                publisher=label, sources=[source_key], source_mode="sovereign_official",
            )
        rows = [
            {
                "country": country,
                "tenor": p["tenor"],
                "tenor_years": p["tenor_years"],
                "yield": p["yield"],
                "as_of": p["as_of"],
            }
            for p in _select_points(snapshot, tenor_filter)
        ]
        curves, range_warnings = _dated_curves(
            history, tenor_filter, req, anchor, comparison_date, comparison_label, source, anchor_label, label,
        )
        client = getattr(self, "_http_client", None)
        fred = fred_with_keyless_fallback(self.deps.fred, client=client)
        compare_curves, compare_status = await _dated_compare(
            compare, country, tenor_filter, req, anchor, comparison_date, comparison_label,
            lookback_days=lookback_days, fred=fred, us_history=None,
        )
        curve_map = {r["tenor"]: r["yield"] for r in rows}
        data: dict[str, Any] = {
            "rows": rows,
            "curve": rows,
            "summary": {
                "country": country,
                "tenors": len(rows),
                "source_mode": "sovereign_official",
                "source_label": source,
                "as_of": _points_as_of(rows),
                "tenor_filter": list(tenor_filter) if tenor_filter else None,
                "latest_10y": curve_map.get("10Y"),
                "snapshot_anchor": anchor,
            },
            "curves": [*curves, *compare_curves],
            "compare_status": compare_status,
            "date_range": _date_range_payload(req, anchor, comparison_date),
            "methodology": _SOVEREIGN_METHODOLOGY,
            "field_dictionary": {
                "tenor": "Curve maturity label.",
                "tenor_years": "Numeric maturity used for the curve x-axis.",
                "yield": "Published yield percentage for that tenor on the anchor date.",
                "as_of": "Observation date of that tenor's yield, from the official publisher.",
            },
        }
        data.update(_empty_selection(tenor_filter, curve_map))
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=data,
            sources=[source_key],
            warnings=[*_no_match_warnings(tenor_filter, curve_map), *req.warnings, *range_warnings],
            metadata={"country": country, "mode": "sovereign_official",
                      "live": True, "data_mode": "live_official"},
        )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        country = (params.get("country") or "US").upper()
        tenor_filter = _requested_tenors(params.get("tenors"))
        compare = _requested_compare(params.get("compare"))
        req = _date_request(params)
        # Keyless official curves (EA, JP, CA). The computed model is US-only, so
        # a request for the model (reference / live_curve=false) is unavailable here.
        if country in _SOVEREIGN_CURVES:
            if not _live_requested(params):
                label = _SOVEREIGN_CURVES[country][0]
                reason = (
                    f"The labelled computed model exists only for US; the {label} curve is live-only "
                    "and is not replaced by a model."
                )
                return self._unavailable(country, tenor_filter, reason, next_actions=_SOVEREIGN_NEXT_ACTIONS)
            if req.active:
                return await self._sovereign_dated(country, tenor_filter, compare, req)
            result = await self._sovereign_result(country, tenor_filter, compare)
            result.warnings = [*result.warnings, *req.warnings]
            return result
        # Only the US Treasury curve is wired for the rest. A request for any
        # other country gets an explicit unavailable state, never the US levels
        # under its label.
        if country != "US":
            return self._unavailable(country, tenor_filter, _NON_US_REASON.format(country=country))

        if not _live_requested(params):
            if req.active:
                return self._unavailable(country, tenor_filter, _RANGE_MODEL_REASON, next_actions=_RANGE_MODEL_NEXT)
            # Explicit opt-out (live_curve=false or reference=true): the
            # static model, labelled computed_model and never called live.
            curve = _filter_curve(_curve_model(), tenor_filter)
            model_data = _curve_payload(country, curve, "computed_model", tenor_filter=tenor_filter)
            model_data.update(_empty_selection(tenor_filter, curve))
            return FunctionResult(
                code=self.code,
                instrument=None,
                data=model_data,
                sources=["curve_model"],
                warnings=_no_match_warnings(tenor_filter, curve),
                metadata={"country": country, "mode": "computed_model",
                          "live": False, "data_mode": "modeled"},
            )
        # Live branch: the keyed FRED adapter when keyed, else the keyless
        # fredgraph.csv endpoint. A failed or empty fetch is an honest
        # provider_unavailable state; the model is never substituted.
        client = getattr(self, "_http_client", None)
        fred = fred_with_keyless_fallback(self.deps.fred, client=client)
        frames: dict[str, Any] = {}
        curve, as_of_by_tenor, detail = await _fetch_live_curve(fred, client, frames)
        if not curve:
            reason = _LIVE_UNAVAILABLE_REASON.format(detail=detail or "no usable yields")
            return self._unavailable(country, tenor_filter, reason, next_actions=_LIVE_UNAVAILABLE_NEXT)
        # The FRED history feeds the overlay and, for a dated request, the anchor curve.
        # A history failure only drops the overlay; the live curve is unaffected.
        if isinstance(fred, _KeylessFredCSV):
            history = _history_from_frames(frames)
        else:
            history = await _history_by_tenor(fred, _history_days(req))
        anchor = req.end or latest_date(history.values())
        comparison_date, comparison_label = _comparison(req, anchor)
        if req.end:
            if not history:
                # A failed history cannot place the end date. That is unavailable, never
                # "no observation": an empty reading would claim the publisher has no data.
                reason = (
                    "The FRED Treasury history is unavailable, so the curve on "
                    f"{req.end} cannot be placed. No curve is substituted."
                )
                return self._unavailable(country, tenor_filter, reason, next_actions=_LIVE_UNAVAILABLE_NEXT)
            # A dated request draws the curve as published on the end date (latest
            # observation on or before it), so the rows match the chosen date.
            dated = _snapshot_curve(history, None, req.end, "anchor", "")["points"]
            picked = [p for p in dated if p["yield"] is not None]
            if not picked:
                return self._no_observation(
                    country, tenor_filter, req, req.end,
                    publisher="FRED Treasury", sources=["fred"], source_mode="fred",
                )
            curve = {p["tenor"]: p["yield"] for p in picked}
            as_of_by_tenor = {p["tenor"]: p["as_of"] for p in picked}
        curve = _filter_curve(curve, tenor_filter)
        warnings = _no_match_warnings(tenor_filter, curve)
        live_data = _curve_payload(
            country,
            curve,
            "fred",
            as_of_by_tenor=as_of_by_tenor,
            tenor_filter=tenor_filter,
        )
        live_data.update(_empty_selection(tenor_filter, curve))
        anchor_label = f"As of {anchor}" if req.end else "Today"
        if req.active:
            # Dated request: the anchor curve (and the lookback or start-date curve) from
            # FRED, and each compare overlay from its own history on the same dates.
            curves, range_warnings = _dated_curves(
                history, tenor_filter, req, anchor, comparison_date, comparison_label,
                _FRED_SOURCE, anchor_label, "FRED",
            )
            compare_curves, compare_status = await _dated_compare(
                compare, country, tenor_filter, req, anchor, comparison_date, comparison_label,
                lookback_days=_history_days(req), fred=fred, us_history=history,
            )
        else:
            # Default: the five snapshots on the latest date, and the latest official overlays.
            curves = _snapshot_curves(history, tenor_filter, anchor, anchor_label)
            range_warnings = []
            compare_curves, compare_status = await _compare_curves(compare, country, tenor_filter, fred, client)
        live_data["curves"] = [*curves, *compare_curves]
        live_data["compare_status"] = compare_status
        live_data["summary"]["snapshot_anchor"] = anchor
        live_data["date_range"] = _date_range_payload(req, anchor, comparison_date)
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=live_data,
            sources=["fred"],
            warnings=[*warnings, *req.warnings, *range_warnings],
            metadata={"country": country, "mode": "fred",
                      "live": not warnings, "data_mode": "live_official"},
        )
