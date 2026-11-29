"""Pure helpers for the GC3D and CRVF yield surfaces.

No I/O here: the callers fetch FRED observations and pass plain
``{iso_date: value}`` mappings in. Every helper keeps gaps as absence (or
``None``), never as zero, and states the method it applies.
"""

from __future__ import annotations

import bisect
from collections.abc import Iterable, Mapping
from datetime import date
from typing import Any

Series = Mapping[str, float]

# TIPS (inflation-indexed) constant-maturity series that exist on FRED.
TIPS_SERIES: dict[str, str] = {
    "5Y": "DFII5",
    "7Y": "DFII7",
    "10Y": "DFII10",
    "20Y": "DFII20",
    "30Y": "DFII30",
}

# Published FRED breakeven series used as a cross-check for the model value.
PUBLISHED_BREAKEVEN_SERIES: dict[str, str] = {"5Y": "T5YIE", "10Y": "T10YIE"}

FORWARD_METHOD = (
    "Simple forward rate between consecutive selected par tenors: "
    "f = (y2*t2 - y1*t1) / (t2 - t1), with y in percent and t in years, "
    "using par yields as zero-rate proxies (no coupon bootstrap, no "
    "convexity or term-premium adjustment). Derived from FRED par yields, "
    "not from futures."
)
BREAKEVEN_METHOD = (
    "Breakeven inflation = nominal Treasury constant-maturity yield (FRED DGS*) "
    "minus TIPS real constant-maturity yield (FRED DFII*) on the same date, in "
    "percentage points. Only dates where both legs are published are kept."
)


def iso_date(index: Any) -> str:
    """Normalise a pandas index entry or date-like value to YYYY-MM-DD."""
    if hasattr(index, "strftime"):
        return index.strftime("%Y-%m-%d")
    return str(index)[:10]


def series_from_frame(frame: Any) -> dict[str, float]:
    """Date -> value from a FRED frame with a ``value`` column; NaN dropped."""
    out: dict[str, float] = {}
    if frame is None or getattr(frame, "empty", True) or "value" not in frame:
        return out
    for index, raw in frame["value"].items():
        try:
            value = float(raw)
        except (TypeError, ValueError):
            continue
        if value != value:  # NaN
            continue
        out[iso_date(index)] = value
    return out


def breakeven_points(
    nominal: Mapping[str, Series],
    real: Mapping[str, Series],
    years: Mapping[str, float],
) -> list[dict[str, Any]]:
    """Nominal minus real per tenor and date, for tenors present in both maps."""
    points: list[dict[str, Any]] = []
    for tenor in nominal:
        if tenor not in real or tenor not in years:
            continue
        nom, rl = nominal[tenor], real[tenor]
        for day in sorted(set(nom) & set(rl)):
            value = round(nom[day] - rl[day], 6)
            points.append(_point(day, tenor, years[tenor], value))
    return points


def forward_points(
    nominal: Mapping[str, Series],
    tenors_sorted: list[str],
    years: Mapping[str, float],
) -> list[dict[str, Any]]:
    """Simple forwards between consecutive tenors (already sorted by maturity)."""
    points: list[dict[str, Any]] = []
    for near, far in zip(tenors_sorted, tenors_sorted[1:]):
        t1, t2 = years[near], years[far]
        if t2 <= t1 or near not in nominal or far not in nominal:
            continue
        label = f"{near}→{far}"
        for day in sorted(set(nominal[near]) & set(nominal[far])):
            y1, y2 = nominal[near][day], nominal[far][day]
            value = round((y2 * t2 - y1 * t1) / (t2 - t1), 6)
            point = _point(day, label, (t1 + t2) / 2, value)
            point["start_years"] = t1
            point["end_years"] = t2
            points.append(point)
    return points


def crosscheck(model: Mapping[str, Series], published: Mapping[str, Series]) -> dict[str, Any]:
    """Model breakeven vs published FRED breakeven on shared dates (in bp)."""
    diffs: list[float] = []
    for tenor, pub in published.items():
        mod = model.get(tenor)
        if not mod:
            continue
        diffs.extend(abs(mod[day] - pub[day]) for day in set(mod) & set(pub))
    if not diffs:
        return {"n": 0, "max_abs_diff_bp": None, "mean_abs_diff_bp": None}
    return {
        "n": len(diffs),
        "max_abs_diff_bp": round(max(diffs) * 100, 2),
        "mean_abs_diff_bp": round(sum(diffs) / len(diffs) * 100, 2),
    }


def snapshot_value(series: Series, target: str, tolerance_days: int) -> tuple[float, str] | None:
    """Last observation on or before ``target`` and no older than the tolerance."""
    if not series:
        return None
    days = sorted(series)
    idx = bisect.bisect_right(days, target) - 1
    if idx < 0:
        return None
    obs = days[idx]
    gap = (date.fromisoformat(target) - date.fromisoformat(obs)).days
    if gap > tolerance_days:
        return None
    return series[obs], obs


def latest_date(series_map: Iterable[Series]) -> str | None:
    """Most recent observation date across the given series."""
    dates = [max(s) for s in series_map if s]
    return max(dates) if dates else None


def _point(day: str, tenor: str, years: float, value: float) -> dict[str, Any]:
    return {
        "date": day,
        "tenor": tenor,
        "tenor_years": years,
        "value": value,
        # Legacy field name used by the GC3D pane and older callers.
        "yield": value,
    }
