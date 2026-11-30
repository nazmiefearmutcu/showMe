"""OVDV control strip: DTE window, strike window and the ATM vol estimator.

Pure helpers, no network. Each control either carries an explicit, validated
value or falls back to its seed default, and the caller reports which of the
two applied. An invalid value is an input error, never a silent fallback.

FX option quotes are not available from a keyless source, so there is no
solver to choose between. The "IV method" control therefore selects the
estimator that anchors the ATM curve (close-to-close sample stdev or EWMA).
"""

from __future__ import annotations

import math
from statistics import NormalDist
from typing import Any

DEFAULT_STRIKE_WINDOW_PCT = 0.0  # 0 keeps every delta bucket (seed default)
MAX_STRIKE_WINDOW_PCT = 100.0
DEFAULT_IV_METHOD = "realized_stdev"
IV_METHODS = ("realized_stdev", "realized_ewma")
EWMA_LAMBDA = 0.94  # RiskMetrics daily decay
DTE_LIMIT_DAYS = 3650.0
DAYS_PER_YEAR = 365.0
TRADING_DAYS_PER_YEAR = 252.0

# Call-equivalent forward delta behind each bucket. Puts map to 1 - |put delta|.
# ATM is the at-the-money forward, so its strike offset is zero.
_CALL_EQUIVALENT_DELTA: dict[str, float | None] = {
    "10P": 0.90,
    "25P": 0.75,
    "ATM": None,
    "25C": 0.25,
    "10C": 0.10,
}


def _is_blank(value: Any) -> bool:
    return value is None or (isinstance(value, str) and not value.strip())


def _as_finite(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def parse_controls(
    *,
    dte_min: Any,
    dte_max: Any,
    strike_window_pct: Any,
    iv_method: Any,
) -> tuple[dict[str, Any] | None, str | None]:
    """Validate the four OVDV control values. Returns (controls, None) or (None, reason).

    ``controls["source"]`` records, per control, whether the value came from the
    user (``user``), the seed default (``seed_default``) or no bound was set
    (``unbounded``).
    """
    sources: dict[str, str] = {}

    low: float | None = None
    if _is_blank(dte_min):
        sources["dte_min"] = "unbounded"
    else:
        low = _as_finite(dte_min)
        if low is None or low < 0 or low > DTE_LIMIT_DAYS:
            return None, f"dte_min must be a number of days from 0 to {DTE_LIMIT_DAYS:g}"
        sources["dte_min"] = "user"

    high: float | None = None
    if _is_blank(dte_max):
        sources["dte_max"] = "unbounded"
    else:
        high = _as_finite(dte_max)
        if high is None or high < 0 or high > DTE_LIMIT_DAYS:
            return None, f"dte_max must be a number of days from 0 to {DTE_LIMIT_DAYS:g}"
        sources["dte_max"] = "user"

    if low is not None and high is not None and low > high:
        return None, f"dte_min ({low:g}) is greater than dte_max ({high:g}); the DTE window is empty"

    if _is_blank(strike_window_pct):
        window = DEFAULT_STRIKE_WINDOW_PCT
        sources["strike_window_pct"] = "seed_default"
    else:
        window_value = _as_finite(strike_window_pct)
        if window_value is None or window_value < 0 or window_value > MAX_STRIKE_WINDOW_PCT:
            return None, (
                f"strike_window_pct must be a percent from 0 to {MAX_STRIKE_WINDOW_PCT:g} "
                "(0 keeps every bucket)"
            )
        window = window_value
        sources["strike_window_pct"] = "user"

    if _is_blank(iv_method):
        method = DEFAULT_IV_METHOD
        sources["iv_method"] = "seed_default"
    else:
        method = str(iv_method).strip()
        if method not in IV_METHODS:
            return None, f"iv_method {method!r} is not supported; choose one of {', '.join(IV_METHODS)}"
        sources["iv_method"] = "user"

    controls = {
        "dte_min": low,
        "dte_max": high,
        "strike_window_pct": window,
        "iv_method": method,
        "source": sources,
    }
    return controls, None


RISK_REVERSAL_LIMIT = 0.10  # seed bound, decimal vol (10 vol points)
BUTTERFLY_LIMIT = 0.10


def parse_smile_quotes(rr: Any, bf: Any) -> tuple[float | None, float | None, str | None]:
    """Validate the optional 25Δ risk reversal and butterfly (decimal vol).

    Blank means not quoted, and a blank is never replaced by a seed number: the
    seed's placeholder quotes must not become a smile. Returns (rr, bf, None) or
    (None, None, reason) for a value that is not a finite number inside the seed bounds.
    """
    values: list[float | None] = []
    for name, raw, low, high in (
        ("risk_reversal_25d", rr, -RISK_REVERSAL_LIMIT, RISK_REVERSAL_LIMIT),
        ("butterfly_25d", bf, 0.0, BUTTERFLY_LIMIT),
    ):
        if _is_blank(raw):
            values.append(None)
            continue
        number = _as_finite(raw)
        if number is None or number < low or number > high:
            return None, None, (
                f"{name} must be a decimal vol from {low:g} to {high:g} "
                "(0.002 = 0.2 vol points)"
            )
        values.append(number)
    return values[0], values[1], None


def describe_dte_window(dte_min: float | None, dte_max: float | None) -> str:
    if dte_min is None and dte_max is None:
        return "all expiries"
    low = "0" if dte_min is None else f"{dte_min:g}"
    high = "no limit" if dte_max is None else f"{dte_max:g}"
    return f"{low} to {high} days"


def tenor_days(years: float) -> float:
    """Calendar days behind a tenor, so 1M is 30.4 days and 1Y is 365."""
    return years * DAYS_PER_YEAR


def split_tenors_by_dte(
    tenors: list[dict[str, Any]],
    dte_min: float | None,
    dte_max: float | None,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Keep the tenors inside the DTE window. Returns (kept, dropped labels)."""
    kept: list[dict[str, Any]] = []
    dropped: list[str] = []
    for tenor in tenors:
        days = tenor_days(tenor["years"])
        inside = (dte_min is None or days >= dte_min) and (dte_max is None or days <= dte_max)
        if inside:
            kept.append(tenor)
        else:
            dropped.append(tenor["label"])
    return kept, dropped


def delta_strike_offset(delta: str, sigma: float, years: float) -> float | None:
    """Strike offset K/F - 1 that a delta bucket implies at the tenor's ATM vol.

    Black-76 with forward delta: a call with call-equivalent delta N(d1) has
    K = F * exp(-d1 * sigma * sqrt(T) + sigma^2 * T / 2). The forward stands in
    for spot (no carry), so the offset is measured from the at-the-money forward.
    Returns None for an unknown bucket, which the caller never removes.
    """
    if delta not in _CALL_EQUIVALENT_DELTA:
        return None
    probability = _CALL_EQUIVALENT_DELTA[delta]
    if probability is None:
        return 0.0
    if sigma <= 0 or years <= 0:
        return None
    d1 = NormalDist().inv_cdf(probability)
    return math.exp(-d1 * sigma * math.sqrt(years) + 0.5 * sigma * sigma * years) - 1.0


def inside_strike_window(delta: str, sigma: float, years: float, window_pct: float) -> bool:
    """True when the bucket's strike lies within +/- window_pct of the forward.

    A window of 0 keeps every bucket, as the seed default states.
    """
    if window_pct <= 0:
        return True
    offset = delta_strike_offset(delta, sigma, years)
    if offset is None:
        return True
    return abs(offset) * 100.0 <= window_pct + 1e-9


def ewma_annualized_vol(returns: list[float]) -> float | None:
    """RiskMetrics EWMA (lambda 0.94) volatility of daily log returns, annualized.

    The variance is seeded with the mean square of the first 20 returns (or
    fewer), then updated through the rest with v = lambda * v + (1 - lambda) * r^2.
    """
    n = len(returns)
    if n < 2:
        return None
    seed_n = min(n, 20)
    variance = sum(r * r for r in returns[:seed_n]) / seed_n
    for r in returns[seed_n:]:
        variance = EWMA_LAMBDA * variance + (1.0 - EWMA_LAMBDA) * r * r
    if variance <= 0:
        return None
    return math.sqrt(variance) * math.sqrt(TRADING_DAYS_PER_YEAR)

