"""CRVF — Yield Curve."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone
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


async def _history_by_tenor(fred: Any) -> dict[str, dict[str, float]]:
    """Dated FRED history per tenor for the snapshot overlay; failures are left out."""
    if not hasattr(fred, "series"):
        return {}
    start = (datetime.now(timezone.utc) - timedelta(days=_HISTORY_LOOKBACK_DAYS)).strftime("%Y-%m-%d")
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


def _snapshot_curves(
    history: dict[str, dict[str, float]], tenor_filter: list[str] | None,
) -> list[dict[str, Any]]:
    """Curves on the anchor date and on each look-back date, all from one history."""
    anchor = latest_date(history.values())
    if anchor is None:
        return []
    tenors = sorted(
        (t for t in history if tenor_filter is None or t in tenor_filter),
        key=lambda t: _TENOR_YEARS.get(t, 0),
    )
    anchor_day = datetime.fromisoformat(anchor).date()
    curves: list[dict[str, Any]] = []
    for curve_id, label, back in _SNAPSHOTS:
        target = (anchor_day - timedelta(days=back)).isoformat()
        points: list[dict[str, Any]] = []
        for tenor in tenors:
            hit = snapshot_value(history[tenor], target, _SNAPSHOT_TOLERANCE_DAYS)
            points.append({
                "tenor": tenor,
                "tenor_years": _TENOR_YEARS.get(tenor, 0),
                "yield": hit[0] if hit else None,
                "as_of": hit[1] if hit else None,
            })
        curves.append({
            "id": curve_id,
            "label": label,
            "source": _FRED_SOURCE,
            "target_date": target,
            "available_tenors": sum(1 for p in points if p["yield"] is not None),
            "points": points,
        })
    return curves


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

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        country = (params.get("country") or "US").upper()
        tenor_filter = _requested_tenors(params.get("tenors"))
        compare = _requested_compare(params.get("compare"))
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
            return await self._sovereign_result(country, tenor_filter, compare)
        # Only the US Treasury curve is wired for the rest. A request for any
        # other country gets an explicit unavailable state, never the US levels
        # under its label.
        if country != "US":
            return self._unavailable(country, tenor_filter, _NON_US_REASON.format(country=country))

        if not _live_requested(params):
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
        # Overlay: the same FRED history gives today, 1W, 1M, 3M and 1Y curves.
        # A history failure only drops the overlay; the live curve is unaffected.
        if isinstance(fred, _KeylessFredCSV):
            history = _history_from_frames(frames)
        else:
            history = await _history_by_tenor(fred)
        live_data["curves"] = _snapshot_curves(history, tenor_filter)
        live_data["summary"]["snapshot_anchor"] = latest_date(history.values())
        # Overlay of other official curves (compare=EA,JP,CA) next to the US snapshots.
        compare_curves, compare_status = await _compare_curves(compare, country, tenor_filter, fred, client)
        live_data["curves"] = [*live_data["curves"], *compare_curves]
        live_data["compare_status"] = compare_status
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=live_data,
            sources=["fred"],
            warnings=warnings,
            metadata={"country": country, "mode": "fred",
                      "live": not warnings, "data_mode": "live_official"},
        )
