"""GC3D — Yield Curve Surface (curve × time → date-by-tenor grid).

Four datasets share one date x tenor grid, all from FRED:
  nominal   FRED DGS* constant-maturity Treasury par yields.
  real      FRED DFII* TIPS real yields (5Y, 7Y, 10Y, 20Y, 30Y).
  breakeven nominal minus real per tenor, with FRED T5YIE/T10YIE cross-check.
  forward   simple forwards between consecutive selected nominal tenors.

There is no template or fixture fallback: when FRED returns nothing the
response is an explicit ``provider_unavailable`` state with no surface.
"""

from __future__ import annotations

import asyncio
from datetime import date, datetime, timedelta, timezone
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.functions._fred_csv import fred_with_keyless_fallback
from showme.engine.functions.bond._curve_surface import (
    BREAKEVEN_METHOD,
    FORWARD_METHOD,
    PUBLISHED_BREAKEVEN_SERIES,
    TIPS_SERIES,
    breakeven_points,
    crosscheck,
    forward_points,
    series_from_frame,
)

_FRED_TENORS = [
    ("3M", "DGS3MO"), ("6M", "DGS6MO"), ("1Y", "DGS1"), ("2Y", "DGS2"),
    ("3Y", "DGS3"), ("5Y", "DGS5"), ("7Y", "DGS7"),
    ("10Y", "DGS10"), ("20Y", "DGS20"), ("30Y", "DGS30"),
]
_NOMINAL_IDS = dict(_FRED_TENORS)

# Must match the seed default for ``tenors`` (manifest/seeds/gc3d_seed.py).
_DEFAULT_TENORS = ["3M", "6M", "1Y", "2Y", "5Y", "10Y", "30Y"]

# The only sovereign curve this function can serve (FRED DGS* = US Treasuries).
_SUPPORTED_COUNTRY = "US"
_DATASETS = ("nominal", "real", "breakeven", "forward")

_TENOR_YEARS = {
    "3M": 0.25, "6M": 0.5, "1Y": 1.0, "2Y": 2.0, "3Y": 3.0,
    "5Y": 5.0, "7Y": 7.0, "10Y": 10.0, "20Y": 20.0, "30Y": 30.0,
}

_METHODOLOGY = {
    "nominal": "GC3D builds a date-by-tenor US Treasury par yield grid from FRED DGS* series (constant maturity).",
    "real": "GC3D real-yield grid from FRED DFII* TIPS constant-maturity yields. TIPS exist for 5Y, 7Y, 10Y, 20Y and 30Y only.",
    "breakeven": BREAKEVEN_METHOD,
    "forward": FORWARD_METHOD,
}


def _parse_tenors(raw: Any) -> tuple[list[str], list[str]]:
    """Return (known tenors in curve order, unrecognised labels)."""
    if raw is None or raw == "" or raw == []:
        items: list[str] = list(_DEFAULT_TENORS)
    elif isinstance(raw, str):
        items = [t.strip() for t in raw.split(",") if t.strip()]
    else:
        items = [str(t).strip() for t in raw if str(t).strip()]
    known = {t for t, _ in _FRED_TENORS}
    wanted = {t.upper() for t in items}
    unknown = [t for t in items if t.upper() not in known]
    chosen = [t for t, _ in _FRED_TENORS if t in wanted]
    return chosen, unknown


def _gc3d_custom_window(params: dict[str, Any]) -> tuple[str | None, str | None, str | None]:
    """Optional custom date range ``start``/``end`` (YYYY-MM-DD, both required).

    Returns (start, end, note). (None, None, None) means no custom range was asked for.
    A malformed or inverted range is not used; the note says so and the look-back applies.
    An end in the future is capped at today.
    """
    raw_start = str(params.get("start") or "").strip()
    raw_end = str(params.get("end") or "").strip()
    if not raw_start and not raw_end:
        return None, None, None
    if not raw_start or not raw_end:
        return None, None, "A custom range needs both start and end; the look-back window was used."
    try:
        start = date.fromisoformat(raw_start)
        end = date.fromisoformat(raw_end)
    except ValueError:
        return None, None, "start and end must be YYYY-MM-DD dates; the look-back window was used."
    today = datetime.now(timezone.utc).date()
    end = min(end, today)
    if start > end:
        return None, None, "start is after end; the look-back window was used."
    return start.isoformat(), end.isoformat(), None


async def _fetch_map(
    fred: Any, mapping: dict[str, str], start: str, timeout: float,
    end: str | None = None,
) -> dict[str, dict[str, float]]:
    """Fetch each tenor's series; a failed or empty series is left out.

    ``end`` (YYYY-MM-DD) drops observations after it, for a custom date range.
    """

    async def _one(tenor: str, sid: str) -> tuple[str, dict[str, float]]:
        try:
            frame = await asyncio.wait_for(fred.series(sid, start=start), timeout=timeout)
        except Exception:  # noqa: BLE001 - a missing series is reported by absence
            return tenor, {}
        values = series_from_frame(frame)
        if end is not None:
            values = {day: v for day, v in values.items() if day <= end}
        return tenor, values

    results = await asyncio.gather(*(_one(t, s) for t, s in mapping.items()))
    return {tenor: values for tenor, values in results if values}


def _flatten(fetched: dict[str, dict[str, float]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for tenor, values in fetched.items():
        for day in sorted(values):
            out.append({
                "date": day,
                "tenor": tenor,
                "tenor_years": _TENOR_YEARS.get(tenor, 0),
                "value": values[day],
                "yield": values[day],
            })
    return out


def _payload(
    surface: list[dict[str, Any]],
    tenors: list[str],
    dataset: str,
    days: int,
    series_ids: dict[str, str],
    extra: dict[str, Any],
) -> dict[str, Any]:
    dates = sorted({p["date"] for p in surface})
    payload: dict[str, Any] = {
        "surface": surface,
        "rows": surface,
        "tenors": tenors,
        "dates": dates,
        "dataset": dataset,
        "series_ids": series_ids,
        "summary": {
            "source_mode": "fred",
            "dataset": dataset,
            "dates": len(dates),
            "tenors": len(tenors),
            "points": len(surface),
            "days": days,
            "as_of": dates[-1] if dates else None,
        },
        "methodology": _METHODOLOGY[dataset],
        "field_dictionary": {
            "date": "Observation date (FRED observation date, passed through unchanged).",
            "tenor": "Maturity label; for forward, the forward period start to end.",
            "tenor_years": "Numeric maturity for ordering (forward: midpoint of the period).",
            "value": "Dataset metric in percent: yield, real yield, breakeven or forward rate.",
            "yield": "Same as value (legacy field name for nominal and real).",
        },
    }
    payload.update(extra)
    return payload


def _unavailable(
    code: str,
    dataset: str,
    tenors: list[str],
    reason: str,
    warnings: list[str],
    missing_tenors: list[str] | None = None,
) -> FunctionResult:
    """Explicit unavailable state: no surface and no template numbers."""
    return FunctionResult(
        code=code, instrument=None,
        data={
            "status": "provider_unavailable",
            "reason": reason,
            "dataset": dataset,
            "requested_tenors": tenors,
            "surface": [],
            "rows": [],
            "tenors": [],
            "dates": [],
            "missing_tenors": missing_tenors or [],
            "summary": {"source_mode": "unavailable", "dataset": dataset, "dates": 0,
                        "tenors": 0, "points": 0, "days": None, "as_of": None},
            "next_actions": [
                "Retry later: FRED did not return the requested series.",
                "Check the FRED connection or choose another dataset or look-back.",
            ],
        },
        sources=[],
        warnings=[reason, *warnings],
        metadata={"live": False, "data_mode": "unavailable", "dataset": dataset},
    )


@FunctionRegistry.register
class GC3DFunctionLive(BaseFunction):
    code = "GC3D"
    name = "Yield Curve Surface (live FRED)"
    category = "bond"

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        country = str(params.get("country") or _SUPPORTED_COUNTRY).strip().upper()
        if country != _SUPPORTED_COUNTRY:
            return FunctionResult(
                code=self.code, instrument=None,
                data={
                    "status": "input_error",
                    "reason": f"GC3D serves the US Treasury curve (FRED DGS*) only; country={country} is not supported.",
                    "country": country,
                    "next_actions": ["Set country to US."],
                },
                sources=[],
                warnings=[f"Unsupported country {country}: no curve was fetched."],
            )
        dataset = str(params.get("dataset") or "nominal").strip().lower()
        if dataset not in _DATASETS:
            return FunctionResult(
                code=self.code, instrument=None,
                data={
                    "status": "input_error",
                    "reason": f"Unknown dataset {dataset!r}; choose nominal, real, breakeven or forward.",
                    "next_actions": ["Choose a dataset from the list."],
                },
                sources=[],
                warnings=[f"Unknown dataset {dataset!r}: no series was fetched."],
            )
        tenors, unknown_tenors = _parse_tenors(params.get("tenors"))
        tenor_notes = (
            [f"Ignored unsupported tenors: {', '.join(unknown_tenors)}."] if unknown_tenors else []
        )
        if not tenors:
            return FunctionResult(
                code=self.code, instrument=None,
                data={
                    "status": "input_error",
                    "reason": "None of the requested tenors are available; choose from 3M, 6M, 1Y, 2Y, 3Y, 5Y, 7Y, 10Y, 20Y, 30Y.",
                    "requested_tenors": unknown_tenors,
                    "next_actions": ["Select at least one supported tenor."],
                },
                sources=[],
                warnings=tenor_notes,
            )
        # Reference templates are gone: the only data is FRED. The old
        # ``reference`` switch is accepted and reported, never served as numbers.
        if str(params.get("reference", "")).strip().lower() in {"1", "true", "yes", "on"}:
            return _unavailable(
                self.code, dataset, tenors,
                "The GC3D reference template was removed: the surface shows FRED observations only.",
                tenor_notes,
            )
        if dataset == "forward" and len(tenors) < 2:
            return _unavailable(
                self.code, dataset, tenors,
                "Forward rates need at least two selected tenors.",
                tenor_notes,
            )
        # Clamp to a sane look-back window: a request for `days=999999` used
        # to balloon the FRED query without bound.
        try:
            requested_days = int(params.get("days", 365))
        except (TypeError, ValueError):
            requested_days = 365
        days = max(1, min(requested_days, 3650))
        start = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%d")
        custom_start, custom_end, window_note = _gc3d_custom_window(params)
        if custom_start and custom_end:
            start = custom_start
            days = max(1, (date.fromisoformat(custom_end) - date.fromisoformat(custom_start)).days)
        window_end = custom_end
        timeout = float(params.get("fred_timeout", 8))
        fred = fred_with_keyless_fallback(
            self.deps.fred, client=getattr(self, "_http_client", None)
        )

        extra: dict[str, Any] = {}
        warnings: list[str] = list(tenor_notes)
        missing_tenors: list[str] = []
        series_ids: dict[str, str] = {}

        if dataset == "nominal":
            series_ids = {t: _NOMINAL_IDS[t] for t in tenors}
            fetched = await _fetch_map(fred, series_ids, start, timeout, end=window_end)
            surface = _flatten(fetched)
            live_tenors = [t for t in tenors if t in fetched]
            missing_tenors = [t for t in tenors if t not in fetched]
        elif dataset == "real":
            usable = [t for t in tenors if t in TIPS_SERIES]
            unsupported = [t for t in tenors if t not in TIPS_SERIES]
            if unsupported:
                warnings.append(
                    f"No TIPS series for {', '.join(unsupported)}; TIPS exist for 5Y, 7Y, 10Y, 20Y and 30Y."
                )
            series_ids = {t: TIPS_SERIES[t] for t in usable}
            fetched = await _fetch_map(fred, series_ids, start, timeout, end=window_end)
            surface = _flatten(fetched)
            live_tenors = [t for t in usable if t in fetched]
            missing_tenors = [t for t in usable if t not in fetched] + unsupported
        elif dataset == "breakeven":
            usable = [t for t in tenors if t in TIPS_SERIES]
            unsupported = [t for t in tenors if t not in TIPS_SERIES]
            if unsupported:
                warnings.append(
                    f"No breakeven for {', '.join(unsupported)}: no TIPS series at that maturity."
                )
            nominal = await _fetch_map(fred, {t: _NOMINAL_IDS[t] for t in usable}, start, timeout, end=window_end)
            real = await _fetch_map(fred, {t: TIPS_SERIES[t] for t in usable}, start, timeout, end=window_end)
            series_ids = {t: f"{_NOMINAL_IDS[t]} - {TIPS_SERIES[t]}" for t in usable}
            surface = breakeven_points(nominal, real, _TENOR_YEARS)
            live_tenors = [t for t in usable if t in nominal and t in real]
            missing_tenors = [t for t in usable if t not in live_tenors] + unsupported
            xcheck_ids = {t: sid for t, sid in PUBLISHED_BREAKEVEN_SERIES.items() if t in live_tenors}
            published = await _fetch_map(fred, xcheck_ids, start, timeout, end=window_end) if xcheck_ids else {}
            model = {
                t: {p["date"]: p["value"] for p in surface if p["tenor"] == t} for t in live_tenors
            }
            extra["crosscheck"] = {
                **crosscheck(model, published),
                "series": {t: sid for t, sid in xcheck_ids.items() if t in published},
                "note": "Model breakeven vs FRED published breakeven on shared dates; differences are in bp.",
            }
        else:  # forward
            series_ids = {t: _NOMINAL_IDS[t] for t in tenors}
            fetched = await _fetch_map(fred, series_ids, start, timeout, end=window_end)
            ordered = sorted((t for t in tenors if t in fetched), key=lambda t: _TENOR_YEARS[t])
            surface = forward_points(fetched, ordered, _TENOR_YEARS)
            live_tenors = sorted({p["tenor"] for p in surface}, key=lambda lbl: _TENOR_YEARS[lbl.split("→")[0]])
            missing_tenors = [t for t in tenors if t not in fetched]

        if missing_tenors:
            warnings.append(
                f"FRED returned no observations for requested tenors: {', '.join(missing_tenors)}; they are omitted."
            )
        if not surface:
            return _unavailable(
                self.code, dataset, tenors,
                f"FRED returned no usable observations for {dataset} "
                f"{f'from {custom_start} to {custom_end}' if custom_start and custom_end else f'over the last {days} days'} "
                f"(series: {', '.join(sorted(set(series_ids.values()))) or 'none'}).",
                warnings,
                missing_tenors=missing_tenors,
            )
        payload = _payload(surface, live_tenors, dataset, days, series_ids, extra)
        payload["missing_tenors"] = missing_tenors
        payload["window"] = {
            "mode": "custom" if custom_start and custom_end else "lookback",
            "start": start,
            "end": window_end or datetime.now(timezone.utc).date().isoformat(),
            "days": days,
        }
        if window_note:
            warnings.append(window_note)
        return FunctionResult(
            code=self.code, instrument=None,
            data=payload,
            sources=["fred"],
            warnings=warnings,
            metadata={"live": True, "data_mode": "live_official", "dataset": dataset},
        )
