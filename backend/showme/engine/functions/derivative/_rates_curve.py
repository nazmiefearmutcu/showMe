"""Shared Treasury discount curve for the rates derivative pricers (SWPM, CDSW).

Curve basis, stated everywhere it is shown: FRED constant-maturity Treasury
par yields (DGS*) read through the keyless ``fredgraph.csv`` fetcher. This is
a Treasury proxy, not a dealer OIS or SOFR swap curve, so swap and CDS values
are indicative model values on that basis.

Bootstrap: bills (< 1Y) are discounted with the simple money-market formula;
the 1Y note and longer tenors (>= 1Y) are bootstrapped as par bonds with
semi-annual coupons, the convention of the Treasury par yield curve.
Intermediate discount factors are log-linear in DF between bootstrapped nodes.
The DV01 of each pricer is computed by bumping every par yield by +1bp and
re-bootstrapping, never by a fixed approximation.

Pure math lives here so the pricers stay thin. Network access goes only
through ``fetch_fred_csv_series``, which tests replace via the ``client``
seam. No value is invented: a missing tenor is absent from the curve.
"""

from __future__ import annotations

import asyncio
import math
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any

from showme.engine.functions._fred_csv import fetch_fred_csv_series

# (FRED series id, tenor label, tenor in years)
PAR_SERIES: tuple[tuple[str, str, float], ...] = (
    ("DGS1MO", "1M", 1.0 / 12.0),
    ("DGS3MO", "3M", 0.25),
    ("DGS6MO", "6M", 0.5),
    ("DGS1", "1Y", 1.0),
    ("DGS2", "2Y", 2.0),
    ("DGS3", "3Y", 3.0),
    ("DGS5", "5Y", 5.0),
    ("DGS7", "7Y", 7.0),
    ("DGS10", "10Y", 10.0),
    ("DGS20", "20Y", 20.0),
    ("DGS30", "30Y", 30.0),
)
SOFR_SERIES = "SOFR"
MAX_TENOR_YEARS = 30.0
CURVE_BASIS = (
    "Treasury par-yield proxy: FRED DGS* constant-maturity Treasury yields, bootstrapped "
    "(bills simple money-market, coupons par-bond semi-annual). Not a dealer OIS or SOFR "
    "swap curve."
)
_BISECT_STEPS = 90
_DF_LO = 1e-12
_DF_HI = 1.5


@dataclass(frozen=True)
class DiscountCurve:
    """Bootstrapped discount curve. ``knots`` are sorted (t_years, df), starting at (0, 1)."""

    knots: tuple[tuple[float, float], ...]
    par_yields: tuple[tuple[str, float, float], ...]  # (label, tenor_years, decimal yield)
    observation_dates: dict[str, str]
    as_of: str | None

    @property
    def max_tenor_years(self) -> float:
        return max((t for _, t, _ in self.par_yields), default=0.0)

    def df(self, t: float) -> float:
        return interpolate_df(self.knots, t)

    def zero_rate(self, t: float) -> float | None:
        """Continuously compounded zero rate, decimal; None at t <= 0."""
        if t <= 0:
            return None
        return -math.log(self.df(t)) / t

    def bumped(self, bp: float) -> "DiscountCurve":
        """Parallel shift of every par yield by ``bp`` basis points, re-bootstrapped."""
        shift = bp / 10000.0
        par = [(label, tenor, y + shift) for label, tenor, y in self.par_yields]
        return build_curve(par, self.observation_dates)


def interpolate_df(knots: tuple[tuple[float, float], ...] | list[tuple[float, float]], t: float) -> float:
    """Log-linear interpolation in discount factor; flat-zero extrapolation past the last node."""
    if t <= 0:
        return 1.0
    for (t0, d0), (t1, d1) in zip(knots, knots[1:]):
        if t0 <= t <= t1:
            if t1 <= t0:
                return d1
            w = (t - t0) / (t1 - t0)
            return math.exp(math.log(d0) + w * (math.log(d1) - math.log(d0)))
    tl, dl = knots[-1]
    if tl <= 0:
        return dl
    return math.exp(math.log(dl) * t / tl)


def bootstrap_knots(par: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """Bootstrap (tenor_years, decimal par yield) pairs into (t, df) nodes.

    Bills (T < 1) use DF = 1 / (1 + y T). Tenors of 1Y and longer solve, by bisection,
    the DF at T that prices a par bond with semi-annual coupons of rate y
    at 1.0, with the intermediate coupon DFs interpolated from the nodes
    already known. Monotone in DF, so bisection always converges.
    """
    nodes: list[tuple[float, float]] = [(0.0, 1.0)]
    for tenor, y in sorted(par):
        if tenor <= 0:
            continue
        if tenor < 1.0 - 1e-12:
            nodes.append((tenor, 1.0 / (1.0 + y * tenor)))
            continue
        half_coupon = y / 2.0

        def residual(x: float, _tenor: float = tenor, _c: float = half_coupon) -> float:
            trial = [*nodes, (_tenor, x)]
            total = 0.0
            k = 1
            while k * 0.5 < _tenor - 1e-9:
                total += _c * interpolate_df(trial, k * 0.5)
                k += 1
            return total + (1.0 + _c) * x - 1.0

        lo, hi = _DF_LO, _DF_HI
        for _ in range(_BISECT_STEPS):
            mid = 0.5 * (lo + hi)
            if residual(mid) > 0:
                hi = mid
            else:
                lo = mid
        nodes.append((tenor, 0.5 * (lo + hi)))
    return nodes


def build_curve(
    par: list[tuple[str, float, float]],
    observation_dates: dict[str, str] | None = None,
) -> DiscountCurve:
    """Build a DiscountCurve from (label, tenor_years, decimal par yield) rows."""
    rows = sorted(par, key=lambda row: row[1])
    knots = tuple(bootstrap_knots([(tenor, y) for _, tenor, y in rows]))
    dates = dict(observation_dates or {})
    as_of = max(dates.values()) if dates else None
    return DiscountCurve(knots=knots, par_yields=tuple(rows), observation_dates=dates, as_of=as_of)


def schedule(maturity_years: float, freq: int) -> list[tuple[float, float]]:
    """Accrual periods (start, end) in years from 0; a final stub ends at maturity."""
    if maturity_years <= 0 or freq <= 0:
        return []
    step = 1.0 / freq
    ends: list[float] = []
    k = 1
    while k * step < maturity_years - 1e-9:
        ends.append(k * step)
        k += 1
    ends.append(maturity_years)
    starts = [0.0, *ends[:-1]]
    return list(zip(starts, ends))


async def fetch_treasury_curve(client: Any = None) -> tuple[DiscountCurve | None, str]:
    """Fetch FRED DGS* par yields and bootstrap them; (None, reason) when unusable."""
    results = await asyncio.gather(
        *(fetch_fred_csv_series(sid, client=client) for sid, _, _ in PAR_SERIES),
        return_exceptions=True,
    )
    par: list[tuple[str, float, float]] = []
    dates: dict[str, str] = {}
    missing: list[str] = []
    for (sid, label, tenor), frame in zip(PAR_SERIES, results):
        if isinstance(frame, BaseException) or frame is None or frame.empty:
            missing.append(label)
            continue
        value = float(frame["value"].iloc[-1])
        if not math.isfinite(value):
            missing.append(label)
            continue
        par.append((label, tenor, value / 100.0))
        dates[label] = frame.index[-1].date().isoformat()
    if len(par) < 2:
        return None, "FRED returned fewer than two usable DGS* Treasury yields"
    return build_curve(par, dates), ""


async def fetch_sofr(client: Any = None) -> dict[str, Any] | None:
    """Latest FRED SOFR fixing as {value_pct, as_of}; None when unavailable."""
    try:
        frame = await fetch_fred_csv_series(SOFR_SERIES, client=client)
    except Exception:  # noqa: BLE001 - SOFR is optional; absence is reported by None
        return None
    if frame is None or frame.empty:
        return None
    value = float(frame["value"].iloc[-1])
    if not math.isfinite(value):
        return None
    return {"value_pct": value, "as_of": frame.index[-1].date().isoformat()}


def curve_rows(curve: DiscountCurve) -> list[dict[str, Any]]:
    """Curve table rows for the pane: par yield, zero rate and DF per tenor."""
    rows: list[dict[str, Any]] = []
    for label, tenor, y in curve.par_yields:
        zero = curve.zero_rate(tenor)
        rows.append(
            {
                "tenor": label,
                "tenor_years": round(tenor, 6),
                "par_yield_pct": round(y * 100.0, 6),
                "zero_rate_pct": round(zero * 100.0, 6) if zero is not None else None,
                "discount_factor": round(curve.df(tenor), 8),
                "as_of": curve.observation_dates.get(label),
            }
        )
    return rows


def parse_date(value: str | None) -> date | None:
    if not value:
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None


def to_float(raw: Any) -> float | None:
    """A finite number from a number or a locale-tolerant string; None when absent or invalid."""
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, str):
        text = raw.strip().replace(",", ".")
        if not text:
            return None
        try:
            value = float(text)
        except ValueError:
            return None
    else:
        try:
            value = float(raw)
        except (TypeError, ValueError):
            return None
    return value if math.isfinite(value) else None


def to_bool(raw: Any, default: bool) -> bool:
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return default
    if isinstance(raw, bool):
        return raw
    return str(raw).strip().lower() in {"1", "true", "yes", "on"}


def to_choice(raw: Any, allowed: tuple[Any, ...], default: Any) -> Any | None:
    """Return the matching allowed value, the default when absent, or None when not allowed."""
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return default
    for option in allowed:
        if str(option).lower() == str(raw).strip().lower():
            return option
    return None


def cash_date(as_of: str | None, t_years: float) -> str | None:
    """Calendar date t years after the curve as-of (year fraction, no business-day roll)."""
    base = parse_date(as_of)
    if base is None:
        return None
    return (base + timedelta(days=round(t_years * 365.25))).isoformat()
