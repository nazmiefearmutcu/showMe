"""Volatility-surface analytics derived from one option-chain snapshot.

Every grid is built from the same provider cells the IVOL pane already shows:
one row per (expiry, strike, option_type) with an implied vol in decimal form,
a quoted bid/ask/mid and the day's volume and open interest. Nothing here
invents a number:

* A grid cell is the out-of-the-money (OTM) side at that strike: the call
  where strike >= spot, the put below spot. One side per cell keeps call and
  put vols from being averaged into one number.
* A missing input yields None (a gap). Gaps are never coerced to zero.
* Greeks are the Black-Scholes values from services.greeks evaluated at the
  provider's own implied vol, the expiry year fraction (calendar days / 365)
  and the caller's risk-free rate and dividend yield.
* 25-delta risk reversal and butterfly are interpolated inside the observed
  delta range of each expiry. A target outside that range is a gap, not an
  extrapolation.
* The implied dividend yield uses European put-call parity on mid prices with
  strikes within DIVIDEND_BAND of spot. American early exercise can bias it,
  so the number of strikes used is always returned with it.
"""

from __future__ import annotations

import math
import statistics
from datetime import datetime, timezone
from typing import Any, Callable, Iterable

from showme.engine.services.sabr_localvol import calibrate_sabr, dupire_local_vol, sabr_grid
from showme.engine.services.greeks import (
    bs_delta_call,
    bs_delta_put,
    bs_gamma,
    bs_theta_call,
    bs_theta_put,
    bs_vega,
)

DAYS_PER_YEAR = 365.0
DIVIDEND_BAND = 0.10
# (label, signed delta target): puts carry negative deltas, calls positive. ATM has no delta target.
SKEW_DELTAS: tuple[tuple[str, float | None], ...] = (
    ("10P", -0.10),
    ("25P", -0.25),
    ("ATM", None),
    ("25C", 0.25),
    ("10C", 0.10),
)
METHOD_NOTES: dict[str, str] = {
    "iv": "Implied vol of the OTM side at each strike (call at or above spot, put below), as reported by the provider.",
    "delta": "Black-Scholes delta of the OTM option at the provider IV, year fraction = calendar days / 365, q = dividend yield input.",
    "gamma": "Black-Scholes gamma per 1.00 move in spot for the OTM option at the provider IV.",
    "vega": "Black-Scholes vega per 1 vol point (1% absolute vol move) for the OTM option.",
    "theta": "Black-Scholes theta per calendar day for the OTM option.",
    "liquidity_volume": "Day volume of the OTM option at the strike, as reported by the provider.",
    "liquidity_open_interest": "Open interest of the OTM option at the strike, as reported by the provider.",
    "liquidity_spread_pct": "Quoted (ask - bid) divided by mid for the OTM option, in percent of mid. Missing when bid, ask or mid is absent.",
    "skew": "25-delta risk reversal = 25D call IV minus 25D put IV. Butterfly = mean of the 25D wings minus ATM IV. Each wing interpolates its OTM IV on |delta|; a target outside the observed delta range is null.",
    "implied_dividend": "Median over strikes within 10% of spot of q = -ln((C - P + K e^(-rT)) / S) / T, using call and put mids at the same strike. Reports the strike count and their standard deviation.",
    "sabr_iv": "SABR implied vol (Hagan 2002 approximation, beta fitted within [0, 1] with alpha, rho, nu) per expiry, fitted by Levenberg-Marquardt to the OTM implied vols within |ln(K/F)| <= 0.5. Null where the expiry has fewer than 5 usable strikes (four fitted parameters) or the fit failed; never extrapolated.",
    "local_vol": "Dupire local volatility on the provider IV grid by finite differences in total variance (Gatheral form, forward-based log-moneyness). Approximation from a sparse, noisy grid: null where a neighbouring expiry or strike is missing, the denominator is not positive, or the time derivative is not positive. Edge expiries are null.",
    "sabr_local_vol": "Dupire local volatility recomputed on the SABR fitted surface (sabr_iv grid): an approximation after the SABR fit, not a direct read of the provider IV grid. Same null rules as local_vol, and null wherever the SABR grid is null (no ok fit, or outside the moneyness band).",
    "sabr": "Per-expiry SABR fit status and parameters (alpha, beta, rho, nu; beta fitted within [0, 1], beta_at_bound flags a fit pinned to 0 or 1) with RMSE, max absolute error and the per-strike residuals used for the fit. Strikes with open interest below 10 (or not reported) are excluded and listed in excluded_low_oi. A converged fit with RMSE above 2 vol points is status poor_fit: its parameters are shown but it is not drawn on the SABR grid.",
}


def _finite(value: Any) -> float | None:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


def years_to_expiry(expiry: Any, now: datetime) -> tuple[float, int] | None:
    """Year fraction and whole calendar days to ``expiry`` (YYYY-MM-DD); None when not in the future."""
    if not isinstance(expiry, str):
        return None
    try:
        exp_date = datetime.strptime(expiry, "%Y-%m-%d").date()
    except ValueError:
        return None
    days = (exp_date - now.astimezone(timezone.utc).date()).days
    if days < 1:
        return None
    return days / DAYS_PER_YEAR, days


def _side(row: dict[str, Any]) -> str | None:
    raw = str(row.get("option_type") or "").upper()
    if raw in ("CALL", "C"):
        return "CALL"
    if raw in ("PUT", "P"):
        return "PUT"
    return None


def otm_cells(rows: Iterable[dict[str, Any]], spot: float) -> dict[tuple[str, float], dict[str, Any]]:
    """The OTM-side row per (expiry, strike). Rows without a usable side, strike or vol are skipped."""
    out: dict[tuple[str, float], dict[str, Any]] = {}
    for row in rows:
        strike = _finite(row.get("strike"))
        vol = _finite(row.get("vol"))
        side = _side(row)
        expiry = row.get("expiry")
        if strike is None or strike <= 0 or vol is None or vol <= 0 or side is None or not expiry:
            continue
        wanted = "CALL" if strike >= spot else "PUT"
        if side != wanted:
            continue
        out.setdefault((str(expiry), strike), row)
    return out


def _axes(rows: list[dict[str, Any]], now: datetime) -> tuple[list[float], list[dict[str, Any]]]:
    strikes: set[float] = set()
    expiries: dict[str, tuple[float, int]] = {}
    for row in rows:
        strike = _finite(row.get("strike"))
        expiry = row.get("expiry")
        if strike is None or strike <= 0 or not expiry:
            continue
        yt = years_to_expiry(str(expiry), now)
        if yt is None:
            continue
        strikes.add(strike)
        expiries[str(expiry)] = yt
    ordered = sorted(expiries.items(), key=lambda kv: kv[1][1])
    return sorted(strikes), [{"expiry": exp, "dte": days, "t": round(t, 8)} for exp, (t, days) in ordered]


def _grid(
    cells: dict[tuple[str, float], dict[str, Any]],
    strikes: list[float],
    expiries: list[dict[str, Any]],
    value: Callable[[dict[str, Any], float, float], float | None],
) -> list[list[float | None]]:
    out: list[list[float | None]] = []
    for exp in expiries:
        line: list[float | None] = []
        for k in strikes:
            row = cells.get((exp["expiry"], k))
            v = value(row, k, exp["t"]) if row is not None else None
            line.append(round(v, 8) if v is not None and math.isfinite(v) else None)
        out.append(line)
    return out


def _bs_call_or_put(
    fn_call: Callable[..., float],
    fn_put: Callable[..., float],
    row: dict[str, Any],
    spot: float,
    strike: float,
    t: float,
    r: float,
    q: float,
) -> float | None:
    vol = _finite(row.get("vol"))
    if vol is None or vol <= 0:
        return None
    fn = fn_put if _side(row) == "PUT" else fn_call
    try:
        return float(fn(spot, strike, vol, t, r, q))
    except (ValueError, ZeroDivisionError, OverflowError):
        return None


def _greek_value(
    name: str, spot: float, r: float, q: float
) -> Callable[[dict[str, Any], float, float], float | None]:
    def value(row: dict[str, Any], strike: float, t: float) -> float | None:
        if name == "delta":
            return _bs_call_or_put(bs_delta_call, bs_delta_put, row, spot, strike, t, r, q)
        if name == "gamma":
            return _bs_call_or_put(bs_gamma, bs_gamma, row, spot, strike, t, r, q)
        if name == "vega":
            # services.greeks.bs_vega already returns the change per 1 vol point.
            return _bs_call_or_put(bs_vega, bs_vega, row, spot, strike, t, r, q)
        return _bs_call_or_put(bs_theta_call, bs_theta_put, row, spot, strike, t, r, q)

    return value


def _spread_pct(row: dict[str, Any], _k: float, _t: float) -> float | None:
    bid, ask, mid = _finite(row.get("bid")), _finite(row.get("ask")), _finite(row.get("mid"))
    if bid is None or ask is None or mid is None or mid <= 0 or ask < bid:
        return None
    return (ask - bid) / mid * 100.0


def _interp(points: list[tuple[float, float]], target: float) -> float | None:
    """Linear interpolation over points sorted by x; None when the target is outside the observed range."""
    if len(points) < 2:
        return None
    if target < points[0][0] or target > points[-1][0]:
        return None
    for (x0, y0), (x1, y1) in zip(points, points[1:]):
        if x0 <= target <= x1:
            if x1 == x0:
                return y0
            return y0 + (y1 - y0) * (target - x0) / (x1 - x0)
    return None


def skew_by_expiry(
    rows: list[dict[str, Any]], spot: float, r: float, q: float, now: datetime
) -> list[dict[str, Any]]:
    """Per expiry: IV at 10 and 25 delta on each wing, ATM IV, 25D risk reversal and butterfly."""
    _strikes, expiries = _axes(rows, now)
    cells = otm_cells(rows, spot)
    out: list[dict[str, Any]] = []
    for exp in expiries:
        name, t = exp["expiry"], exp["t"]
        put_pts: list[tuple[float, float]] = []
        call_pts: list[tuple[float, float]] = []
        atm_pts: list[tuple[float, float]] = []
        # Each wing reads its own side up to the money: puts at or below spot and calls at or
        # above it. The 25-delta put sits below spot, so the at-the-money put strike is needed.
        for row in rows:
            strike = _finite(row.get("strike"))
            vol = _finite(row.get("vol"))
            side = _side(row)
            if str(row.get("expiry")) != name or strike is None or strike <= 0 or vol is None or vol <= 0:
                continue
            is_put = side == "PUT"
            if side is None or (is_put and strike > spot) or (not is_put and strike < spot):
                continue
            try:
                delta = (bs_delta_put if is_put else bs_delta_call)(spot, strike, vol, t, r, q)
            except (ValueError, ZeroDivisionError, OverflowError):
                continue
            if is_put:
                put_pts.append((abs(delta), vol))
            else:
                call_pts.append((delta, vol))
        for (e, k), row in cells.items():
            if e == name:
                atm_pts.append((k, float(row["vol"])))
        put_pts.sort()
        call_pts.sort()
        atm_pts.sort()
        buckets: dict[str, float | None] = {}
        for label, target in SKEW_DELTAS:
            if target is None:
                buckets[label] = _interp(atm_pts, spot)
            elif target < 0:
                buckets[label] = _interp(put_pts, abs(target))
            else:
                buckets[label] = _interp(call_pts, target)
        put25, call25, atm = buckets["25P"], buckets["25C"], buckets["ATM"]
        rr = call25 - put25 if call25 is not None and put25 is not None else None
        bf = (call25 + put25) / 2.0 - atm if None not in (call25, put25, atm) else None
        out.append({
            "expiry": name,
            "dte": exp["dte"],
            "buckets": {k: (round(v, 8) if v is not None else None) for k, v in buckets.items()},
            "risk_reversal_25d": round(rr, 8) if rr is not None else None,
            "butterfly_25d": round(bf, 8) if bf is not None else None,
            "put_points": len(put_pts),
            "call_points": len(call_pts),
        })
    return out


def implied_dividend_by_expiry(
    rows: list[dict[str, Any]], spot: float, r: float, now: datetime
) -> list[dict[str, Any]]:
    """Per expiry: implied dividend yield from put-call parity across strikes near spot."""
    _strikes, expiries = _axes(rows, now)
    calls: dict[tuple[str, float], float] = {}
    puts: dict[tuple[str, float], float] = {}
    for row in rows:
        strike = _finite(row.get("strike"))
        side = _side(row)
        if strike is None or strike <= 0 or side is None or not row.get("expiry"):
            continue
        # Parity needs a quoted two-sided mid. The row "mid" falls back to the last trade when
        # bid or ask is missing, and a stale last price must not be read as a market mid.
        bid, ask = _finite(row.get("bid")), _finite(row.get("ask"))
        if bid is None or ask is None or bid <= 0 or ask < bid:
            continue
        mid = (bid + ask) / 2.0
        if abs(strike / spot - 1.0) > DIVIDEND_BAND:
            continue
        target = calls if side == "CALL" else puts
        target.setdefault((str(row["expiry"]), strike), mid)
    out: list[dict[str, Any]] = []
    for exp in expiries:
        name, t = exp["expiry"], exp["t"]
        qs: list[float] = []
        for (e, k), c in calls.items():
            if e != name or (e, k) not in puts:
                continue
            arg = (c - puts[(e, k)] + k * math.exp(-r * t)) / spot
            if arg > 0:
                qs.append(-math.log(arg) / t)
        n = len(qs)
        out.append({
            "expiry": name,
            "dte": exp["dte"],
            "q": round(statistics.median(qs), 6) if n else None,
            "q_stdev": round(statistics.pstdev(qs), 6) if n > 1 else None,
            "strikes_used": n,
        })
    return out


def build_surface_analytics(
    rows: list[dict[str, Any]],
    *,
    spot: float | None,
    risk_free: float,
    dividend_yield: float,
    now: datetime,
) -> dict[str, Any]:
    """Every surface grid, the skew and the implied dividend for one chain snapshot."""
    if spot is None or not math.isfinite(spot) or spot <= 0:
        return {"status": "unavailable", "reason": "No positive spot, so moneyness and the OTM side cannot be set."}
    cells = otm_cells(rows, spot)
    strikes, expiries = _axes(rows, now)
    greeks = {
        name: _grid(cells, strikes, expiries, _greek_value(name, spot, risk_free, dividend_yield))
        for name in ("delta", "gamma", "vega", "theta")
    }
    grids: dict[str, list[list[float | None]]] = {
        "iv": _grid(cells, strikes, expiries, lambda row, _k, _t: _finite(row.get("vol"))),
        **greeks,
        "liquidity_volume": _grid(cells, strikes, expiries, lambda row, _k, _t: _finite(row.get("volume"))),
        "liquidity_open_interest": _grid(
            cells, strikes, expiries, lambda row, _k, _t: _finite(row.get("open_interest"))
        ),
        "liquidity_spread_pct": _grid(cells, strikes, expiries, _spread_pct),
    }
    sabr_fits = _sabr_fits(
        grids["iv"],
        strikes,
        expiries,
        spot,
        risk_free,
        dividend_yield,
        open_interest_grid=grids["liquidity_open_interest"],
    )
    times = [e["t"] for e in expiries]
    forwards = [spot * math.exp((risk_free - dividend_yield) * t) for t in times]
    grids["sabr_iv"] = sabr_grid(forwards, times, strikes, sabr_fits)
    grids["local_vol"] = dupire_local_vol(spot, risk_free, dividend_yield, times, strikes, grids["iv"])
    # Dupire recomputed on the SABR surface: an approximation after the SABR fit, so every
    # cell the SABR grid leaves null (outside the band or on a poor fit) stays a gap here too.
    grids["sabr_local_vol"] = dupire_local_vol(spot, risk_free, dividend_yield, times, strikes, grids["sabr_iv"])
    return {
        "status": "ok" if strikes and expiries else "unavailable",
        "spot": spot,
        "risk_free": risk_free,
        "dividend_yield_input": dividend_yield,
        "axes": {"strikes": strikes, "expiries": expiries},
        "grids": grids,
        "sabr": [
            {"expiry": e["expiry"], "dte": e["dte"], **fit} for e, fit in zip(expiries, sabr_fits)
        ],
        "skew": skew_by_expiry(rows, spot, risk_free, dividend_yield, now),
        "implied_dividend": implied_dividend_by_expiry(rows, spot, risk_free, now),
        "methods": METHOD_NOTES,
    }


def _sabr_fits(
    iv_grid: list[list[float | None]],
    strikes: list[float],
    expiries: list[dict[str, Any]],
    spot: float,
    risk_free: float,
    dividend_yield: float,
    open_interest_grid: list[list[float | None]] | None = None,
) -> list[dict[str, Any]]:
    """One SABR calibration per expiry from the IV grid cells that are present.

    The open-interest grid (same shape) feeds the liquidity filter: a strike below
    the open-interest floor is excluded from the fit and reported, not silently dropped.
    """
    fits: list[dict[str, Any]] = []
    for e_index, (exp, line) in enumerate(zip(expiries, iv_grid)):
        forward = spot * math.exp((risk_free - dividend_yield) * exp["t"])
        oi_line = open_interest_grid[e_index] if open_interest_grid is not None else None
        triples = [
            (k, v, (oi_line[s_index] if oi_line is not None else None))
            for s_index, (k, v) in enumerate(zip(strikes, line))
            if v is not None
        ]
        fits.append(
            calibrate_sabr(
                forward,
                exp["t"],
                [k for k, _, _ in triples],
                [v for _, v, _ in triples],
                open_interest=[oi for _, _, oi in triples] if oi_line is not None else None,
            )
        )
    return fits
