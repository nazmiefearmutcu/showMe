"""YAS — Yield & Spread Analytics."""

from __future__ import annotations

import asyncio
import datetime as dt
import math
import re
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions._fred_csv import fred_with_keyless_fallback
from showme.engine.functions.bond.bond_schedule import (
    dated_schedule,
    metrics_at,
    normalize_day_count,
    parse_date,
    price_yield_curve,
    regular_schedule,
    solve_yield,
)


def _bond_pv(face: float, c: float, y: float, n_periods: int) -> float:
    """Present value of a fixed-coupon bond at per-period yield ``y``."""
    if y <= -1.0:
        return float("inf")
    return sum(c * face / (1 + y) ** k for k in range(1, n_periods + 1)) + \
        face / (1 + y) ** n_periods


def _ytm_bisection(face: float, price: float, c: float, n_periods: int,
                   y_low: float, y_high: float, tol: float = 1e-10,
                   max_iter: int = 200) -> float:
    """Fallback bisection — used when Newton diverges on distressed bonds.

    D03-2026-05-24 (H12): caller previously had no fallback so distressed
    bonds (yield > ~50%) blew up. We now bracket the root in
    [y_low, y_high] and bisect — convergence is guaranteed if PV(y_low) and
    PV(y_high) bracket ``price``.
    """
    f_lo = _bond_pv(face, c, y_low, n_periods) - price
    f_hi = _bond_pv(face, c, y_high, n_periods) - price
    if f_lo * f_hi > 0:
        # No root in bracket; return whichever endpoint is closer.
        return y_low if abs(f_lo) < abs(f_hi) else y_high
    for _ in range(max_iter):
        mid = 0.5 * (y_low + y_high)
        f_mid = _bond_pv(face, c, mid, n_periods) - price
        if abs(f_mid) < tol or (y_high - y_low) < tol:
            return mid
        if f_lo * f_mid < 0:
            y_high = mid
        else:
            y_low = mid
            f_lo = f_mid
    return 0.5 * (y_low + y_high)


def _ytm_macaulay_modified_duration(face: float, price: float, coupon: float,
                                     n_periods: int, freq: int) -> dict[str, float]:
    """Newton solver — 1D YTM + duration with bisection fallback.

    D03-2026-05-24 (H12+H13+H14):
      H12: divergence-trapped Newton + bisection fallback for distressed
        bonds (|y_period| > 2.0 trips the trap, i.e. annualized >200%).
      H13: convexity formula keeps consistent per-period y and ``freq^2``
        normalization — quarterly bonds (freq=4) used to drift because
        the (1+y)^(k+2) discounting was already per-period but the freq
        scaling at the end double-counted.
      H14: convexity normalization stays inside the formula (no extra
        0.5 scaling). 30y 4% quarterly par bond convexity is ~421 years^2
        (annual-yield convention), not the inflated ~700.
    """
    c = coupon / freq
    # Initial guess: coupon yield if reasonable, else 5%.
    if price > 0 and abs(coupon / price * face) < 1:
        y = (coupon / freq)
    else:
        y = 0.05 / freq
    newton_converged = False
    for _ in range(50):
        pv = _bond_pv(face, c, y, n_periods)
        d = -sum(k * c * face / (1 + y) ** (k + 1) for k in range(1, n_periods + 1))
        d -= n_periods * face / (1 + y) ** (n_periods + 1)
        diff = pv - price
        if abs(diff) < 1e-8 or d == 0:
            newton_converged = True
            break
        step = diff / d
        y_new = y - step
        # H12: divergence trap — Newton blew up if |y_period| > 2.0
        # (annualized > 2*freq, i.e. >400% for semi-annual). Bail out.
        if not math.isfinite(y_new) or abs(y_new) > 2.0:
            break
        y = y_new
    if not newton_converged:
        # H12: bisection fallback. Cover -1% to 500% annual yield bracket.
        y = _ytm_bisection(face, price, c, n_periods,
                           y_low=-0.01 / freq, y_high=5.0 / freq)
    ytm = y * freq
    pv_check = _bond_pv(face, c, y, n_periods)
    macaulay = sum(k * (c * face) / (1 + y) ** k for k in range(1, n_periods + 1))
    macaulay += n_periods * face / (1 + y) ** n_periods
    macaulay /= pv_check
    macaulay /= freq
    modified = macaulay / (1 + ytm / freq)
    # H13+H14: convexity. Per-period cashflow PV weighted by k*(k+1), then
    # discounted by an extra (1+y)^2 (i.e. k+2 in the denominator), then
    # normalized by PV. Final freq^2 makes the result (1/P) d²P/dy² in
    # years^2 for an annual yield; the 30y 4% quarterly par bond gives
    # ≈ 421 (checked by finite difference), not the inflated ~700.
    convexity = sum(k * (k + 1) * c * face / (1 + y) ** (k + 2)
                    for k in range(1, n_periods + 1))
    convexity += n_periods * (n_periods + 1) * face / (1 + y) ** (n_periods + 2)
    convexity /= pv_check
    convexity /= freq ** 2
    return {"ytm": ytm, "macaulay_duration": macaulay,
            "modified_duration": modified, "convexity": convexity}


def _single_cashflow_price(face: float, coupon: float, years: float, ytm: float) -> float:
    """Price of the single payment ``face * (1 + coupon * T)`` at simple yield ``ytm``."""
    return face * (1 + coupon * years) / (1 + ytm * years)


def _single_cashflow_metrics(face: float, price: float, coupon: float, years: float) -> dict[str, float]:
    """One payment ``face * (1 + coupon * T)`` at T, simple-interest yield.

    P = F(1 + cT) / (1 + yT)  ⇒  y = (F(1 + cT) / P − 1) / T
    Macaulay = T; modified = T / (1 + yT); convexity = 2T² / (1 + yT)².
    """
    redemption = face * (1 + coupon * years)
    ytm = (redemption / price - 1) / years
    growth = 1 + ytm * years
    return {"ytm": ytm, "macaulay_duration": years,
            "modified_duration": years / growth, "convexity": 2 * years * years / (growth * growth)}


_AMBIGUOUS_RATE_LOW = 0.2  # matches portfolio/greeks _MAX_PLAIN_DECIMAL_RATE (XCON-2)


def _ambiguous_rate(value: Any, assume_decimal: bool) -> bool:
    """True for a caller rate in (0.2, 1] with no stated unit: percent or decimal?"""
    if assume_decimal or value in (None, ""):
        return False
    try:
        number = abs(float(value))
    except (TypeError, ValueError):
        return False
    return _AMBIGUOUS_RATE_LOW < number <= 1.0


def _plain_decimal_note(name: str, value: Any, assume_decimal: bool) -> str | None:
    """Warning for a rate in (0, 0.2] with no stated unit (XCON-2, sub-0.2 part).

    Such a value is priced as a decimal (0.04 = 4% is the documented form), but a
    user who typed a percent (0.1 meaning 0.1%) would get 10% priced. Say which
    reading was used. Values above 0.2 are refused or read as percent elsewhere.
    """
    if assume_decimal or value in (None, ""):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if not 0 < abs(number) <= _AMBIGUOUS_RATE_LOW:
        return None
    return (f"{name} {number:g} was read as a decimal and priced at {number * 100:g}%; "
            f"if you meant {number:g}%, pass {name}={number / 100:g} with assume_decimal=true.")


def _rate_decimal(value: Any, fallback: float, *,
                  assume_decimal: bool = False) -> float:
    """Coerce a rate input to decimal form.

    D03-2026-05-24 (H15): old heuristic ``abs(rate) > 1 -> /100`` warped
    distressed yields (150% input -> 1.5 decimal = 15000% catastrophe).
    The heuristic is preserved for backward compat (most callers still
    send percent), but ``assume_decimal=True`` skips the heuristic and
    treats the input as already-decimal. Future contract: callers should
    always pass decimals.
    """
    rate = float(value if value not in (None, "") else fallback)
    if assume_decimal:
        return rate
    # Legacy heuristic: |x| > 1 means percent (e.g. 4.5 -> 0.045). This
    # WILL misfire on yields > 100% annual — pass assume_decimal=True for
    # distressed/junk bonds.
    return rate / 100 if abs(rate) > 1 else rate


_US_TENOR = re.compile(r"^US(\d{1,2})([MY])$")
# Treasury constant-maturity (CMT) par yields, FRED series per tenor.
_CMT_SERIES = {
    ("1", "M"): "DGS1MO", ("3", "M"): "DGS3MO", ("6", "M"): "DGS6MO",
    ("1", "Y"): "DGS1", ("2", "Y"): "DGS2", ("3", "Y"): "DGS3", ("5", "Y"): "DGS5",
    ("7", "Y"): "DGS7", ("10", "Y"): "DGS10", ("20", "Y"): "DGS20", ("30", "Y"): "DGS30",
}
_BENCHMARK_SERIES = "DGS10"


def _first_param(params: dict[str, Any], *names: str) -> Any:
    for name in names:
        value = params.get(name)
        if value not in (None, ""):
            return value
    return None


def generic_treasury(symbol: str) -> tuple[str, float] | None:
    """``US2Y`` → (``DGS2``, 2.0 years); ``None`` for anything else."""
    match = _US_TENOR.match(symbol.strip().upper())
    if not match:
        return None
    series = _CMT_SERIES.get((match.group(1), match.group(2)))
    if series is None:
        return None
    n = float(match.group(1))
    return series, (n / 12.0 if match.group(2) == "M" else n)


def _benchmark_series(name: str) -> str | None:
    """FRED CMT series for a named US benchmark (``UST2Y``/``US2Y``); ``None`` when none is live."""
    key = str(name).strip().upper()
    if key.startswith("UST"):
        key = "US" + key[3:]
    generic = generic_treasury(key)
    return generic[0] if generic else None


@FunctionRegistry.register
class YASFunction(BaseFunction):
    code = "YAS"
    name = "Yield & Spread Analytics"
    asset_classes = (AssetClass.BOND,)
    category = "bond"

    async def _cmt(self, series_id: str, timeout: float) -> tuple[float, str] | None:
        """Latest observation of a FRED CMT series as (decimal yield, ISO date)."""
        fred = fred_with_keyless_fallback(self.deps.fred, client=getattr(self, "_http_client", None))
        try:
            df = await asyncio.wait_for(fred.series(series_id, frequency="d"), timeout=timeout)
        except Exception:  # noqa: BLE001 - caller reports the outage
            return None
        if df is None or getattr(df, "empty", True) or "value" not in df:
            return None
        values = df["value"].dropna()
        if values.empty:
            return None
        when = values.index[-1]
        return float(values.iloc[-1]) / 100.0, str(getattr(when, "date", lambda: when)())

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        """Yield/duration/convexity/spread for a bond.

        2026-11-07 (strict truth audit): the handler ignored the symbol and
        priced one static bond (price 99.5, coupon 4.25%, 10y) for every
        input, with a static 4.45% benchmark fallback. Now:
          * generic US Treasuries (US1M … US30Y) use the live FRED
            constant-maturity par yield for that tenor — a par bond (price
            100, coupon = CMT yield, maturity = tenor);
          * any explicitly supplied price/coupon/maturity overrides that;
          * any other bond needs price, coupon and maturity (no default bond);
          * the benchmark is the live 10Y CMT unless given; if unavailable
            the spread is not reported (no static benchmark).
        Manifest names (years_to_maturity, frequency, benchmark) are accepted
        alongside the handler's historical names.
        """
        if instrument is None:
            instrument = Instrument(symbol=str(params.get("symbol") or "US10Y").upper(), asset_class=AssetClass.BOND)
        symbol = instrument.symbol.upper()
        timeout = float(params.get("fred_timeout", 8))
        assume_dec = bool(params.get("assume_decimal", False))
        face = float(params.get("face", 100.0))
        freq_raw = _first_param(params, "freq", "frequency")
        try:
            # An explicit 0 is refused below, so it must not fall through a truthiness default.
            freq = 2 if freq_raw is None else int(freq_raw)
        except (TypeError, ValueError):
            freq = 0
        if freq not in (1, 2, 4, 12):
            return FunctionResult(
                code=self.code, instrument=instrument,
                data={"status": "input_error",
                      "reason": f"freq must be 1, 2, 4 or 12 coupon payments a year (got {freq}).",
                      "next_actions": ["Enter the coupon frequency as 1, 2, 4 or 12."], "rows": []},
            )
        price = _first_param(params, "price")
        if price is not None:
            try:
                price_number = float(price)
            except (TypeError, ValueError):
                price_number = float("nan")
            if not math.isfinite(price_number) or price_number <= 0:
                return FunctionResult(
                    code=self.code, instrument=instrument,
                    data={"status": "input_error",
                          "reason": f"price must be a positive number per 100 of face (got {price!r}).",
                          "next_actions": ["Enter the clean price per 100 of face, above zero."], "rows": []},
                )
        # A price the caller typed. A generic tenor's default par price is not one.
        price_given = price is not None
        ytm_raw = _first_param(params, "ytm", "yield")
        settle_raw = _first_param(params, "settlement", "settlement_date")
        maturity_date_raw = _first_param(params, "maturity_date")
        day_count_raw = _first_param(params, "day_count")
        coupon_raw = _first_param(params, "coupon")
        maturity = _first_param(params, "maturity_years", "years_to_maturity", "years")
        bench_raw = _first_param(params, "benchmark_rate", "benchmark", "ust10y")
        bench_name: str | None = None
        if bench_raw is not None:
            try:
                float(bench_raw)
            except (TypeError, ValueError):
                bench_name = str(bench_raw)  # a name such as "UST10Y" or "DBR10Y"
                bench_raw = None
        # XCON-2: a rate in (0.2, 1] is ambiguous (0.5 is 0.5% or 50%). Refuse it with an
        # explicit state unless the caller states the unit with assume_decimal.
        user_assume = bool(params.get("assume_decimal", False))
        for rate_name, rate_value in (("coupon", coupon_raw), ("benchmark", bench_raw), ("ytm", ytm_raw)):
            if _ambiguous_rate(rate_value, user_assume):
                value = float(rate_value)
                return FunctionResult(
                    code=self.code, instrument=instrument,
                    data={"status": "input_error",
                          "reason": (f"{rate_name} {value:g} is ambiguous: as a percent it is {value:g}%, "
                                     f"as a decimal it is {value * 100:g}%. Enter a percent above 1 "
                                     f"(e.g. 4.25) or the decimal with assume_decimal=true (e.g. 0.005)."),
                          "next_actions": [f"Restate the {rate_name} as a percent above 1, or pass the "
                                           "decimal with assume_decimal=true."],
                          "rows": []},
                    warnings=[f"{rate_name} {value:g} is ambiguous; not priced"],
                )

        sources: list[str] = []
        warnings: list[str] = []
        metadata: dict[str, Any] = {}
        generic = generic_treasury(symbol)
        cmt_date = None
        cmt_used = False  # the bond's terms came from a live FRED CMT yield
        if generic and (price is None or coupon_raw is None or maturity is None):
            series_id, tenor_years = generic
            cmt = await self._cmt(series_id, timeout)
            if cmt is None:
                return FunctionResult(
                    code=self.code, instrument=instrument,
                    data={"status": "provider_unavailable",
                          "reason": f"FRED {series_id} (constant-maturity {symbol}) is unavailable.",
                          "next_actions": ["Retry later, or enter price, coupon and maturity to analyse a specific bond."],
                          "rows": []},
                    warnings=[f"FRED {series_id} unavailable"],
                )
            par_yield, cmt_date = cmt
            sources.append("fred")
            cmt_used = True
            metadata.update({"cmt_series": series_id, "cmt_date": cmt_date,
                             "construction": "par bond at the constant-maturity yield"})
            # Quotes are per 100 of face: a par bond is priced at 100, whatever face is.
            price = 100.0 if price is None else price
            coupon_raw = par_yield if coupon_raw is None else coupon_raw
            maturity = tenor_years if maturity is None else maturity
            if coupon_raw == par_yield:
                assume_dec = True  # CMT already converted to a decimal
        # Dated mode: a maturity date fixes the cash-flow dates, accrued interest and the next coupon.
        dated = False
        settlement_date: dt.date | None = None
        maturity_date: dt.date | None = None
        day_count: str | None = None
        if maturity_date_raw is not None:
            maturity_date = parse_date(maturity_date_raw)
            if maturity_date is None:
                return FunctionResult(
                    code=self.code, instrument=instrument,
                    data={"status": "input_error",
                          "reason": f"maturity_date {maturity_date_raw!r} is not an ISO date (YYYY-MM-DD).",
                          "next_actions": ["Enter the maturity date as YYYY-MM-DD."], "rows": []},
                )
            dated = True
        if dated:
            if settle_raw is not None:
                settlement_date = parse_date(settle_raw)
                if settlement_date is None:
                    return FunctionResult(
                        code=self.code, instrument=instrument,
                        data={"status": "input_error",
                              "reason": f"settlement {settle_raw!r} is not an ISO date (YYYY-MM-DD).",
                              "next_actions": ["Enter the settlement date as YYYY-MM-DD."], "rows": []},
                    )
            else:
                settlement_date = dt.date.today()
                warnings.append(f"Not given, so assumed: settlement={settlement_date.isoformat()} (today).")
            if day_count_raw is not None:
                day_count = normalize_day_count(day_count_raw)
                if day_count is None:
                    return FunctionResult(
                        code=self.code, instrument=instrument,
                        data={"status": "input_error",
                              "reason": f"day_count {day_count_raw!r} is not supported.",
                              "next_actions": ["Use act/act, 30/360, act/360 or act/365."], "rows": []},
                    )
            else:
                day_count = "act/act"
                warnings.append("Not given, so assumed: day_count=act/act.")
            if maturity_date <= settlement_date:
                return FunctionResult(
                    code=self.code, instrument=instrument,
                    data={"status": "input_error",
                          "reason": "maturity_date must fall after the settlement date.",
                          "next_actions": ["Enter a maturity date after the settlement date."], "rows": []},
                )
        elif settle_raw is not None:
            warnings.append("settlement is ignored without a maturity_date.")
        # A typed yield stands in for the price, and a maturity date for the maturity years.
        missing = [name for name, value in (
            ("price or ytm", price if price is not None else (ytm_raw if ytm_raw is not None else None)),
            ("coupon", coupon_raw),
            ("maturity", maturity if maturity is not None else (True if dated else None)),
        ) if value is None]
        if missing:
            return FunctionResult(
                code=self.code, instrument=instrument,
                data={"status": "input_error",
                      "reason": f"{symbol} is not a generic US Treasury tenor; YAS needs {', '.join(missing)}.",
                      "next_actions": ["Enter the bond's price (per 100), coupon and years to maturity, "
                                       "or pick a generic tenor such as US2Y or US10Y."],
                      "rows": []},
            )
        # The yield is solved from a typed price, or the price is derived from a typed
        # yield (YTM to price). A typed price wins over a typed yield.
        use_ytm = ytm_raw is not None and not price_given
        if price_given and ytm_raw is not None:
            warnings.append("ytm is ignored because a price was given; the yield is solved from the price.")
        ytm_dec: float | None = None
        if use_ytm:
            ytm_dec = _rate_decimal(ytm_raw, 0.0, assume_decimal=assume_dec)
        coupon = _rate_decimal(coupon_raw, 0.0, assume_decimal=assume_dec)
        coupon_note = _plain_decimal_note("coupon", coupon_raw, assume_dec)
        if coupon_note:
            warnings.append(coupon_note)
        if dated and settlement_date is not None and maturity_date is not None:
            maturity_years = (maturity_date - settlement_date).days / 365.25
        else:
            maturity_years = float(maturity)
        schedule = None
        if dated and settlement_date is not None and maturity_date is not None:
            schedule = dated_schedule(settlement_date, maturity_date, freq, day_count or "act/act", face, coupon)
            short = (maturity_date - settlement_date).days / 365.0 < 1.0 / freq
        else:
            short = maturity_years * freq < 1 and "n_periods" not in params
            if not short:
                n_periods = int(params.get("n_periods", max(1, round(maturity_years * freq))))
                schedule = regular_schedule(face, coupon, freq, n_periods)
        accrued = 0.0
        if short:
            # Shorter than one coupon period (US1M/US3M bills): a single cash
            # flow at maturity. Rounding to one full period used to put it 6
            # months out (1M bill modified duration 0.49y instead of ~0.083y).
            years = maturity_years
            if dated and settlement_date is not None and maturity_date is not None:
                years = (maturity_date - settlement_date).days / 365.0
            if use_ytm:
                price = _single_cashflow_price(face, coupon, years, ytm_dec) * 100.0 / face
            price = float(price)
            price_amount = price * face / 100.0
            metrics = _single_cashflow_metrics(face, price_amount, coupon, years)
            metadata["cashflow_model"] = "single payment at maturity (simple interest)"
        else:
            accrued = schedule.accrued_amount
            if use_ytm:
                metrics = metrics_at(schedule, ytm_dec)
                metrics["ytm"] = ytm_dec
                price_amount = metrics["dirty"] - accrued
                price = price_amount * 100.0 / face
            else:
                # YAS#1: cashflows are face-scaled, so the solver compares them with the
                # price in currency units (per-100 quote x face / 100), plus accrued interest.
                price = float(price)  # quoted clean, per 100 of face
                price_amount = price * face / 100.0
                solved = solve_yield(schedule, price_amount + accrued)
                if solved is None:
                    return FunctionResult(
                        code=self.code, instrument=instrument,
                        data={"status": "input_error",
                              "reason": f"No yield solves a clean price of {price:g} for this bond.",
                              "next_actions": ["Check the price is per 100 of face and the dates and coupon are right."],
                              "rows": []},
                        warnings=warnings,
                    )
                metrics = metrics_at(schedule, solved)
                metrics["ytm"] = solved
        dirty_amount = price_amount + accrued
        if not sources:
            sources.append("yield_spread_model")

        # YAS#2: every benchmark states what it is, so the pane never shows a bare "BENCH x%".
        benchmark = None
        bench_series: str | None = None
        # The analytics (YTM, duration, convexity) stand without the benchmark; when the
        # spread cannot be reported, the result says so as an explicit partial state.
        benchmark_gap: dict[str, Any] = {}
        if bench_raw is not None:
            benchmark = _rate_decimal(bench_raw, 0.0, assume_decimal=bool(params.get("assume_decimal", False)))
            bench_note = _plain_decimal_note("benchmark", bench_raw, bool(params.get("assume_decimal", False)))
            if bench_note:
                warnings.append(bench_note)
            metadata["benchmark"] = "input"
            bench_label = "custom rate"
        elif bench_name is not None:
            # A named benchmark is the series it names, never a silent US 10Y substitute.
            metadata["benchmark_requested"] = bench_name
            series = _benchmark_series(bench_name)
            if series is None:
                metadata["benchmark"] = None
                bench_label = f"{bench_name} · no live series"
                benchmark_gap = {
                    "status": "partial",
                    "reason": (f"Benchmark {bench_name} has no live series in this build; the spread is not "
                               "reported (no US 10Y substitute is used)."),
                    "next_actions": ["Use a UST tenor (UST2Y, UST5Y, UST10Y or UST30Y) for a live spread, "
                                     "or enter the benchmark as a numeric rate."],
                }
                warnings.append(
                    f"Benchmark {bench_name} has no live series in this build; the spread is not "
                    "reported (no US 10Y substitute is used)."
                )
            else:
                bench = await self._cmt(series, timeout)
                bench_label = f"{bench_name.upper()} · FRED {series}"
                if bench is None:
                    metadata["benchmark"] = None
                    bench_label += " unavailable"
                    benchmark_gap = {
                        "status": "partial",
                        "reason": f"FRED {series} ({bench_name}) benchmark unavailable; the spread is not reported.",
                        "next_actions": ["Retry later, or enter the benchmark as a numeric rate."],
                    }
                    warnings.append(f"FRED {series} ({bench_name}) benchmark unavailable; the spread is not reported.")
                else:
                    benchmark = bench[0]
                    bench_series = series
                    metadata.update({"benchmark": series, "benchmark_date": bench[1]})
                    if "fred" not in sources:
                        sources.append("fred")
        else:
            # No benchmark named: the 10Y CMT is used, and the label says it is the default.
            bench = await self._cmt(_BENCHMARK_SERIES, timeout)
            bench_label = f"UST10Y (default) · FRED {_BENCHMARK_SERIES}"
            if bench is None:
                bench_label += " unavailable"
                benchmark_gap = {
                    "status": "partial",
                    "reason": "Live 10Y benchmark (FRED DGS10) unavailable; the spread is not reported.",
                    "next_actions": ["Retry later, or enter the benchmark as a numeric rate or a UST tenor."],
                }
                warnings.append("Live 10Y benchmark (FRED DGS10) unavailable; the spread is not reported.")
            else:
                benchmark = bench[0]
                bench_series = _BENCHMARK_SERIES
                metadata.update({"benchmark": _BENCHMARK_SERIES, "benchmark_date": bench[1]})
                if "fred" not in sources:
                    sources.append("fred")
        metadata["benchmark_label"] = bench_label
        spread = metrics["ytm"] - benchmark if benchmark is not None else None
        curve = []
        for offset_bps in [-100, -50, -25, 0, 25, 50, 100]:
            delta_y = offset_bps / 10_000
            est_price = price * (
                1
                - metrics["modified_duration"] * delta_y
                + 0.5 * metrics["convexity"] * delta_y * delta_y
            )
            curve.append({"ytm_pct": (metrics["ytm"] + delta_y) * 100, "price": est_price, "shock_bps": offset_bps})
        rows = [
            {"metric": "yield_to_maturity", "value": metrics["ytm"], "display_pct": metrics["ytm"] * 100, "unit": "decimal"},
            {"metric": "spread_vs_benchmark", "value": spread,
             "display_pct": None if spread is None else spread * 100,
             "spread_bps": None if spread is None else spread * 10_000, "unit": "decimal"},
            {"metric": "macaulay_duration", "value": metrics["macaulay_duration"], "unit": "years"},
            {"metric": "modified_duration", "value": metrics["modified_duration"], "unit": "years"},
            {"metric": "convexity", "value": metrics["convexity"], "unit": "years^2"},
            {"metric": "clean_price", "value": price, "unit": "per 100 face"},
            {"metric": "dirty_price", "value": dirty_amount * 100.0 / face, "unit": "per 100 face"},
            {"metric": "accrued_interest", "value": accrued * 100.0 / face, "unit": "per 100 face"},
        ]
        # Sub-period bills use simple interest, so the compounded grid would not match them.
        price_yield = price_yield_curve(schedule, metrics["ytm"]) if schedule is not None and not short else []
        next_coupon = schedule.next_coupon if schedule is not None else None
        last_coupon = schedule.last_coupon if schedule is not None else None
        # YAS#5: the mode follows the data path. A bond built from a live CMT
        # yield is modeled; one priced from user-supplied terms is user_input.
        data_mode = "modeled" if cmt_used else "user_input"
        metadata["data_mode"] = data_mode
        return FunctionResult(
            code=self.code, instrument=instrument,
            data={
                "rows": rows,
                **benchmark_gap,
                "curve": curve,
                "price_yield_curve": price_yield,
                "data_mode": data_mode,
                "summary": {
                    "bond": symbol,
                    "price": price,
                    "price_amount": price_amount,
                    "face": face,
                    "coupon_rate": coupon,
                    "coupon_pct": coupon * 100,
                    "maturity_years": maturity_years,
                    "frequency": freq,
                    "benchmark_rate": benchmark,
                    "benchmark_pct": None if benchmark is None else benchmark * 100,
                    "benchmark_label": bench_label,
                    "benchmark_series": bench_series,
                    "ytm": metrics["ytm"],
                    "ytm_pct": metrics["ytm"] * 100,
                    "spread_vs_benchmark": spread,
                    "spread_bps": None if spread is None else spread * 10_000,
                    "as_of": cmt_date,
                    "clean_price": price,
                    "dirty_price": dirty_amount * 100.0 / face,
                    "accrued_interest": accrued * 100.0 / face,
                    "accrued_days": schedule.accrued_days if schedule is not None else None,
                    "days_to_next_coupon": schedule.days_to_next_coupon if schedule is not None else None,
                    "next_coupon_date": next_coupon.isoformat() if next_coupon else None,
                    "last_coupon_date": last_coupon.isoformat() if last_coupon else None,
                    "settlement_date": settlement_date.isoformat() if settlement_date else None,
                    "maturity_date": maturity_date.isoformat() if maturity_date else None,
                    "day_count": day_count,
                    "price_mode": "yield_to_price" if use_ytm else "price_to_yield",
                    "ytm_input": ytm_dec if use_ytm else None,
                },
                "methodology": (
                    "Generic US Treasury tenors (US1M-US30Y) are analysed as a par bond at the live FRED "
                    "constant-maturity yield for that tenor; other bonds need price, coupon and maturity. "
                    "YAS solves yield-to-maturity with Newton iteration (bisection fallback), then computes "
                    "Macaulay duration, modified duration, convexity, and the spread versus the live 10Y CMT "
                    "benchmark by default, a named UST tenor's live CMT (UST2Y, UST5Y, UST10Y, UST30Y), or a supplied "
                    "rate; a named benchmark with no live series reports no spread. Coupon and benchmark inputs accept decimals (0.0425) or "
                    "percentages (4.25); frequency is coupon payments per year."
                ),
                "field_dictionary": {
                    "ytm": "Yield-to-maturity as a decimal annual rate.",
                    "spread_vs_benchmark": "YTM minus benchmark rate (null when no benchmark is available).",
                    "spread_bps": "Spread versus benchmark in basis points.",
                    "modified_duration": "Approximate percent price sensitivity to a 100 bp yield move.",
                    "convexity": "Second-order yield sensitivity (1/P)·d²P/dy² for an annual yield, in years^2 (about 421 for a 30y 4% quarterly par bond).",
                    "data_mode": "modeled when the bond is a par bond at a live FRED constant-maturity yield; user_input when price, coupon and maturity were supplied.",
                    "ytm_pct": "Yield used on the sensitivity-curve x-axis.",
                    "price": "Observed or model price per 100 face (100 for a par CMT bond).",
                    "as_of": "Observation date of the constant-maturity yield, when used.",
                },
            },
            sources=sources,
            warnings=warnings,
            metadata=metadata,
        )
