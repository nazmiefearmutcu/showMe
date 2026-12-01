"""PMAC - Portfolio macro factor sensitivity.

Regresses the book's monthly return on the monthly change of four FRED series
(CPI, unemployment, the 10-year Treasury yield, the high-yield credit spread).
Each factor is a separate univariate OLS, reported with coefficient, t-statistic,
R-squared and the number of overlapping months.

Honesty: the book's return is the CURRENT weights applied to the past five years of
daily closes (a back-cast, not a record of holdings). Factor data comes from FRED's
keyless CSV endpoints. This is a historical association, not a forecast, and no
scenario impact is produced. Missing data is reported as a reason, never a zero.
"""

from __future__ import annotations

import asyncio
import math
from datetime import datetime, timezone
from typing import Any

import numpy as np
import pandas as pd

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.functions._fred_csv import fetch_fred_csv_series
from showme.engine.services import portfolio_history as ph

LOOKBACK_DAYS = 1900           # ~5 years of daily closes and FRED observations
MIN_MONTHS = 24                # below this the estimate is labelled indicative only
TRADING_MONTHS = 12
FACTORS: tuple[dict[str, Any], ...] = (
    {"id": "cpi", "series_id": "CPIAUCSL", "label": "CPI inflation", "transform": "pct_change",
     "unit": "return per 1% monthly CPI change"},
    {"id": "unemployment", "series_id": "UNRATE", "label": "Unemployment rate", "transform": "diff",
     "unit": "return per 1 pp monthly change"},
    {"id": "ust10y", "series_id": "DGS10", "label": "10-year Treasury yield", "transform": "diff",
     "unit": "return per 1 pp monthly change"},
    {"id": "hy_spread", "series_id": "BAMLH0A0HYM2", "label": "High-yield credit spread", "transform": "diff",
     "unit": "return per 1 pp monthly change"},
)
DISCLAIMER = (
    "Historical association only, from univariate regressions of monthly returns on monthly factor "
    "changes. Not a forecast and not a scenario impact."
)


def ols(x: np.ndarray, y: np.ndarray) -> dict[str, float | None]:
    """Slope, t-statistic and R-squared of y = a + b*x. Missing values are None, never zero."""
    n = int(len(x))
    out: dict[str, float | None] = {"coef": None, "t_stat": None, "r_squared": None, "n": n}
    if n < 3:
        return out
    xm = float(x.mean())
    ym = float(y.mean())
    sxx = float(((x - xm) ** 2).sum())
    if sxx <= 0:
        return out
    b = float(((x - xm) * (y - ym)).sum()) / sxx
    a = ym - b * xm
    resid = y - (a + b * x)
    ss_res = float((resid ** 2).sum())
    s2 = ss_res / (n - 2)
    se = math.sqrt(s2 / sxx) if s2 >= 0 else float("nan")
    ss_tot = float(((y - ym) ** 2).sum())
    out["coef"] = b
    out["t_stat"] = (b / se) if se and math.isfinite(se) and se > 0 else None
    out["r_squared"] = (1.0 - ss_res / ss_tot) if ss_tot > 0 else None
    return out


def month_end(series: pd.Series) -> pd.Series:
    """Last observation of each calendar month, indexed by month-end."""
    clean = pd.to_numeric(series, errors="coerce").dropna()
    if clean.empty:
        return clean
    return clean.resample("ME").last().dropna()


def factor_changes(levels: pd.Series, transform: str) -> pd.Series:
    """Monthly change of a factor: percent change for CPI, first difference otherwise."""
    monthly = month_end(levels)
    if monthly.empty:
        return monthly
    if transform == "pct_change":
        return (monthly.pct_change() * 100.0).dropna()
    return monthly.diff().dropna()


def sleeve_monthly_returns(frames: dict[str, pd.DataFrame], gross_mv: dict[str, float]) -> tuple[pd.Series, float | None]:
    """Monthly return of the covered sleeve at current weights, and its gross coverage (0..100)."""
    total = sum(abs(v) for v in gross_mv.values())
    covered = [s for s in gross_mv if s in frames and not frames[s].empty]
    covered_gross = sum(abs(gross_mv[s]) for s in covered)
    coverage = (covered_gross / total * 100.0) if total > 0 else 0.0
    if not covered or covered_gross <= 0:
        return pd.Series(dtype=float), coverage
    closes = pd.DataFrame({s: frames[s]["close"] for s in covered}).sort_index()
    returns = closes.pct_change().dropna(how="any")
    if returns.empty:
        return pd.Series(dtype=float), coverage
    raw = np.array([gross_mv[s] for s in covered], dtype=float) / covered_gross
    daily = pd.Series(returns.to_numpy() @ raw, index=returns.index)
    monthly = (1.0 + daily).resample("ME").prod() - 1.0
    # A partial month is not a monthly return: drop the month still in progress and a
    # first month that starts after the 5th (its factor change is a full month).
    if len(monthly) and monthly.index[-1].to_period("M") >= pd.Timestamp(datetime.now(timezone.utc).date()).to_period("M"):
        monthly = monthly.iloc[:-1]
    if len(monthly) and returns.index[0].day > 5:
        monthly = monthly.iloc[1:]
    return monthly.dropna(), coverage


def regress_factor(sleeve: pd.Series, change: pd.Series) -> dict[str, Any]:
    joined = pd.concat([sleeve.rename("y"), change.rename("x")], axis=1, join="inner").dropna()
    res = ols(joined["x"].to_numpy(dtype=float), joined["y"].to_numpy(dtype=float))
    n = int(res["n"] or 0)
    warning = None
    if res["coef"] is not None and n < MIN_MONTHS:
        warning = f"only {n} overlapping months (under {MIN_MONTHS}): indicative only"
    return {**res, "n": n, "sample_warning": warning,
            "from": joined.index[0].date().isoformat() if n else None,
            "to": joined.index[-1].date().isoformat() if n else None}


@FunctionRegistry.register
class PMACFunction(BaseFunction):
    code = "PMAC"
    name = "Portfolio Macro Sensitivity"
    category = "portfolio"
    description = (
        "Regresses the book's monthly return on monthly changes in CPI, unemployment, the 10-year "
        "Treasury yield and the high-yield spread (FRED, keyless). Historical association only."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        from showme.engine.portfolio.state import PortfolioState

        as_of = datetime.now(timezone.utc).isoformat()
        portfolio = params.get("_portfolio_override") or PortfolioState()
        positions = [p for p in (portfolio.positions or []) if float(p.quantity) != 0]
        if not positions:
            return self._result({
                "status": "empty", "reason": "the local book has no positions to regress",
                "factors": [], "as_of": as_of, "disclaimer": DISCLAIMER,
            }, sources=["portfolio_state"])

        instruments = [p.instrument for p in positions]
        frames, errors = await ph.fetch_histories_long(self.deps, instruments, days=LOOKBACK_DAYS, timeout=10.0)
        last_values: dict[str, float] = {}
        for p in positions:
            sym = str(p.instrument.symbol).upper()
            frame = frames.get(sym)
            if frame is None or frame.empty:
                continue
            last_values[sym] = last_values.get(sym, 0.0) + float(frame["close"].iloc[-1]) * float(p.quantity)
        sleeve, coverage = sleeve_monthly_returns(frames, last_values)

        fred_levels: dict[str, pd.Series] = {}
        fred_errors: dict[str, str] = {}
        for factor in FACTORS:
            try:
                frame = await asyncio.wait_for(
                    fetch_fred_csv_series(factor["series_id"], lookback_days=LOOKBACK_DAYS, timeout=8.0),
                    timeout=10.0,
                )
            except Exception as exc:  # noqa: BLE001 - any provider failure is a reason
                frame = None
                fred_errors[factor["id"]] = f"{type(exc).__name__}: {str(exc)[:100]}"
            if frame is None or getattr(frame, "empty", True):
                fred_errors.setdefault(factor["id"], "FRED returned no observations (keyless CSV)")
                continue
            column = "value" if "value" in frame.columns else frame.columns[0]
            fred_levels[factor["id"]] = pd.to_numeric(frame[column], errors="coerce")

        out_rows: list[dict[str, Any]] = []
        for factor in FACTORS:
            row: dict[str, Any] = {"id": factor["id"], "label": factor["label"],
                                   "series_id": factor["series_id"], "unit": factor["unit"],
                                   "coef": None, "t_stat": None, "r_squared": None, "n": 0,
                                   "sample_warning": None, "from": None, "to": None, "reason": None}
            if factor["id"] in fred_levels and not sleeve.empty:
                change = factor_changes(fred_levels[factor["id"]], factor["transform"])
                row.update(regress_factor(sleeve, change))
                if row["coef"] is None:
                    row["reason"] = f"fewer than 3 overlapping months with {factor['series_id']} (have {row['n']})"
            elif factor["id"] in fred_levels:
                row["reason"] = "no monthly portfolio return: no holding has a five-year daily history"
            else:
                row["reason"] = fred_errors.get(factor["id"], "factor data unavailable")
            out_rows.append(row)

        ok = any(r["coef"] is not None for r in out_rows)
        warnings = []
        if errors:
            warnings.append("no five-year history for " + ", ".join(sorted(errors)) + "; excluded from the sleeve")
        if coverage is not None and coverage < 100.0:
            warnings.append(f"sleeve covers {coverage:.0f}% of the book by gross value")
        data = {
            "status": "ok" if ok else "insufficient",
            "reason": None if ok else "no factor could be regressed on this book",
            "as_of": as_of,
            "months": int(len(sleeve)),
            "sleeve_coverage_pct": coverage,
            "sleeve_source": "yfinance daily closes; current weights applied to five years (back-cast)",
            "factors": out_rows,
            "disclaimer": DISCLAIMER,
            "methodology": (
                "Monthly sleeve return (current weights, compounded daily returns, complete months only) "
                "regressed on each factor's monthly change separately: y = a + b x. t-statistic from OLS "
                "standard errors. Factor months are reference months; publication lags (e.g. CPI) are not "
                "modelled, so the alignment can look forward. "
                f"Samples under {MIN_MONTHS} months are flagged as indicative."
            ),
        }
        return self._result(data, sources=["yfinance", "fred"], warnings=warnings)

    def _result(self, data: dict[str, Any], *, sources: list[str], warnings: list[str] | None = None) -> FunctionResult:
        return FunctionResult(code=self.code, instrument=None, data=data, sources=sources,
                              warnings=list(warnings or []))
