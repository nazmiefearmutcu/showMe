"""GOAL - Goal and retirement planning.

Retirement path (accumulation, then withdrawal), a goal funding calculation and
a seeded Monte Carlo success probability. Return and volatility assumptions are
either entered by the user or taken from history. History is either the
calendar-year returns of a proxy index (default SPY, through yfinance) or the
time-weighted NAV of the user's own tax-lot ledger (``history_source=nav``, priced
through yfinance). A NAV that cannot be built falls back to the proxy, and a failed
proxy to the manual assumptions; each step is named in the assumption rows and
warnings.

Nothing is recommended and no account is needed. Every assumption is returned
with its source so the panel can state it.
"""

from __future__ import annotations

import asyncio
import math
import re
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from typing import Any

import pandas as pd

from showme.analytical import custom_index as ci
from showme.analytical import goal_planning as gp
from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument

PRICE_SOURCE = "yfinance"
LEDGER_SOURCE = "local_tax_lot_ledger"
DEFAULT_PROXY = "SPY"
HISTORY_SOURCES = ("proxy", "nav")
_SYMBOL_RE = re.compile(r"^[A-Z0-9.^=\-]{1,16}$")
MAX_TRIALS = 10000
DEFAULT_TRIALS = 2000
HISTORY_YEARS = 10
_METHODOLOGY = (
    "GOAL projects savings with monthly compounding at the annual return you set (or the proxy's or the portfolio "
    "NAV's history). "
    "Withdrawals are a fixed share of the retirement balance in year one and indexed to inflation after that. "
    "The Monte Carlo draws lognormal annual returns whose median equals the given compound return, with the given "
    "volatility, from a seeded generator; it is a labelled simulation of assumptions, not a forecast or advice. "
    "Real values are deflated by inflation."
)


def _num(params: dict[str, Any], key: str, default: float, lo: float, hi: float) -> tuple[float, str | None]:
    raw = params.get(key)
    if raw in (None, ""):
        return default, None
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return default, f"{key} must be a number."
    if not math.isfinite(value):
        return default, f"{key} must be a finite number."
    if value < lo or value > hi:
        return default, f"{key} must be between {lo:g} and {hi:g}."
    return value, None


def _calendar_returns(close: pd.Series, current_year: int | None = None) -> list[float]:
    """Year-end to year-end simple returns from daily closes.

    The current calendar year is still open, so its last close is not a year-end
    and is excluded; only complete calendar years enter the history.
    """
    if close.empty:
        return []
    year_end = close.groupby(close.index.year).last().astype(float)
    if current_year is not None:
        year_end = year_end[year_end.index < current_year]
    vals = year_end.tolist()
    return [b / a - 1.0 for a, b in zip(vals[:-1], vals[1:]) if a > 0]


def _status(status: str, reason: str, as_of: str) -> FunctionResult:
    return FunctionResult(
        code="GOAL",
        instrument=None,
        data={"status": status, "reason": reason, "as_of": as_of, "assumptions": [], "methodology": _METHODOLOGY},
        metadata={"data_state": status, "as_of": as_of, "live": False, "data_mode": "modeled"},
        sources=["user_input"],
        warnings=[reason],
    )


def _sources_for(history: str | None) -> list[str]:
    if history == "nav":
        return ["user_input", LEDGER_SOURCE, PRICE_SOURCE]
    if history == "proxy":
        return ["user_input", PRICE_SOURCE]
    return ["user_input"]


@FunctionRegistry.register
class GOALFunction(BaseFunction):
    code = "GOAL"
    name = "Goal Planning"
    category = "portfolio"
    asset_classes = (AssetClass.FUND, AssetClass.EQUITY, AssetClass.ETF)
    description = (
        "Retirement and goal planner: contributions, inflation, return assumptions (manual, proxy history or "
        "portfolio NAV history), withdrawal phase, required monthly saving, and a seeded Monte Carlo success "
        "probability with percentile bands."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        as_of = datetime.now(timezone.utc).date().isoformat()
        current_age, e1 = _num(params, "current_age", 35, 18, 100)
        retire_age, e2 = _num(params, "retire_age", 65, 18, 100)
        end_age, e3 = _num(params, "end_age", 95, 19, 120)
        savings, e4 = _num(params, "current_savings", 50000, 0, 1e12)
        contrib, e5 = _num(params, "annual_contribution", 12000, 0, 1e9)
        growth, e6 = _num(params, "contribution_growth", 0.02, -0.5, 0.5)
        wd_rate, e7 = _num(params, "withdrawal_rate", 0.04, 0.0, 1.0)
        manual_ret, e8 = _num(params, "expected_return", 0.06, -0.99, 1.0)
        manual_vol, e9 = _num(params, "volatility", 0.15, 0.0, 2.0)
        infl, e10 = _num(params, "inflation", 0.025, -0.05, 0.5)
        goal_amount, e11 = _num(params, "goal_amount", 1000000, 0, 1e12)
        goal_years, e12 = _num(params, "goal_years", 20, 0, 80)
        trials_raw, e13 = _num(params, "mc_trials", DEFAULT_TRIALS, 100, MAX_TRIALS)
        seed_raw, e14 = _num(params, "mc_seed", 42, 0, 2**31 - 1)
        errors = [e for e in (e1, e2, e3, e4, e5, e6, e7, e8, e9, e10, e11, e12, e13, e14) if e]
        if errors:
            return _status("input_error", " ".join(errors), as_of)
        if not (current_age < retire_age <= end_age):
            return _status("input_error", "Ages must satisfy current age < retirement age <= end age.", as_of)

        source = str(params.get("return_source") or "manual").strip().lower()
        if source not in ("manual", "historical"):
            return _status("input_error", "return_source must be manual or historical.", as_of)
        history_source = str(params.get("history_source") or "proxy").strip().lower()
        if history_source not in HISTORY_SOURCES:
            return _status("input_error", "history_source must be proxy or nav.", as_of)
        proxy = str(params.get("proxy") or DEFAULT_PROXY).strip().upper()
        if not _SYMBOL_RE.match(proxy):
            return _status("input_error", "proxy must be a ticker symbol.", as_of)

        ret, vol = manual_ret, manual_vol
        assumptions: list[dict[str, Any]] = []
        warnings: list[str] = []
        providers: dict[str, Any] = {}
        used_history: str | None = None
        if source == "historical":
            if history_source == "nav":
                nav, nav_reason, nav_meta = await self._nav_history()
                providers[LEDGER_SOURCE] = nav_meta
                if nav is not None and nav.get("cagr") is not None and nav.get("volatility") is not None:
                    ret, vol = float(nav["cagr"]), float(nav["volatility"])
                    used_history = "nav"
                    if nav_meta.get("errors"):
                        unpriced = ", ".join(sorted(nav_meta["errors"]))
                        warnings.append(
                            f"No prices for {unpriced}: days on which those holdings were held are excluded from the "
                            f"portfolio NAV history, which runs to {nav_meta.get('priced_through', 'the last priced day')}."
                        )
                    assumptions.append({"name": "Expected return", "value": ret, "source": f"portfolio NAV {nav['years']:.1f}-year time-weighted CAGR (tax-lot ledger, price-only)"})
                    assumptions.append({"name": "Volatility", "value": vol, "source": f"portfolio NAV annualised std of daily returns ({nav['observations']} sessions)"})
                else:
                    reason = nav_reason or "no usable NAV history"
                    warnings.append(f"Portfolio NAV history unavailable ({reason}); {proxy} proxy history used instead.")
            if used_history is None:
                hist, hist_err = await self._historical(proxy)
                providers["yfinance"] = {"requested": [proxy], "error": hist_err}
                if hist is not None and hist.get("cagr") is not None and hist.get("volatility") is not None:
                    ret, vol = float(hist["cagr"]), float(hist["volatility"])
                    used_history = "proxy"
                    assumptions.append({"name": "Expected return", "value": ret, "source": f"{proxy} {hist['years']}-year CAGR (yfinance year-end closes)"})
                    assumptions.append({"name": "Volatility", "value": vol, "source": f"{proxy} annualised std of calendar-year returns"})
                else:
                    reason = hist_err or f"fewer than three calendar years of {proxy} closes"
                    warnings.append(f"Historical assumptions unavailable ({reason}); manual assumptions used.")
                    assumptions.append({"name": "Expected return", "value": ret, "source": "manual (historical unavailable)"})
                    assumptions.append({"name": "Volatility", "value": vol, "source": "manual (historical unavailable)"})
        else:
            assumptions.append({"name": "Expected return", "value": ret, "source": "manual input"})
            assumptions.append({"name": "Volatility", "value": vol, "source": "manual input"})
        assumptions.extend([
            {"name": "Inflation", "value": infl, "source": "manual input"},
            {"name": "Contribution growth", "value": growth, "source": "manual input"},
            {"name": "Withdrawal rate", "value": wd_rate, "source": "manual input (share of retirement balance in year one)"},
        ])

        years_to = int(round(retire_age - current_age))
        years_in = int(round(end_age - retire_age))
        det = gp.deterministic_retirement(
            current_savings=savings,
            annual_contribution=contrib,
            contribution_growth=growth,
            years_to_retire=years_to,
            years_in_retirement=years_in,
            withdrawal_rate=wd_rate,
            expected_return=ret,
            inflation=infl,
        )
        mc = gp.monte_carlo(
            seed=int(seed_raw),
            trials=int(trials_raw),
            current_savings=savings,
            annual_contribution=contrib,
            contribution_growth=growth,
            years_to_retire=years_to,
            years_in_retirement=years_in,
            withdrawal_rate=wd_rate,
            mean_return=ret,
            volatility=vol,
            inflation=infl,
        )
        goal = gp.goal_plan(
            target=goal_amount,
            years=goal_years,
            current=savings,
            annual_return=ret,
            inflation=infl,
            target_is_real=True,
        )
        data: dict[str, Any] = {
            "status": "ok",
            "reason": None,
            "as_of": as_of,
            "return_source": source,
            "history_source": used_history,
            "assumptions": assumptions,
            "retirement": {
                "years_to_retire": years_to,
                "years_in_retirement": years_in,
                "balance_at_retirement_nominal": det["balance_at_retirement"],
                "balance_at_retirement_real": det["real_balance_at_retirement"],
                "initial_annual_withdrawal_nominal": det["initial_annual_withdrawal_nominal"],
                "deterministic_path": det["accumulation"],
                "withdrawal_depleted_year": det["withdrawal"]["depleted_year"],
                "withdrawal_path": det["withdrawal"]["balances"],
            },
            "monte_carlo": {**mc, "label": "Seeded simulation of assumptions, not a forecast"},
            "goal": goal,
            "providers": providers,
            "warnings": warnings,
            "methodology": _METHODOLOGY,
        }
        return FunctionResult(
            code="GOAL",
            instrument=None,
            data=data,
            metadata={"data_state": "ok", "as_of": as_of, "live": False, "data_mode": "modeled",
                      "return_source": source, "history_source": used_history},
            sources=_sources_for(used_history),
            warnings=warnings,
        )

    async def _nav_history(self) -> tuple[dict[str, Any] | None, str | None, dict[str, Any]]:
        """Historical assumptions from the portfolio NAV built out of the local tax-lot ledger.

        Returns (assumptions, reason, provider_meta). Nothing is invented: an empty ledger, a missing
        adapter or unpriced holdings give a reason and no assumptions.
        """
        from showme.engine.functions.portfolio import pnav as pnav_fn
        from showme.engine.functions.portfolio import pnav_math as pm

        trades = pm.read_ledger(pnav_fn._ledger_path())
        meta: dict[str, Any] = {"requested": [], "errors": {}, "ledger_trades": len(trades)}
        if not trades:
            return None, "the tax-lot ledger has no buys or sells", meta
        if self.deps.yfinance is None:
            return None, "yfinance adapter is not configured", meta
        symbols = sorted({t.symbol for t in trades})
        meta["requested"] = symbols
        start = datetime.combine(min(t.day for t in trades).date(), datetime.min.time(), tzinfo=timezone.utc)
        start -= timedelta(days=7)
        results = await asyncio.gather(
            *(self._fetch_series(sym, start) for sym in symbols),
            return_exceptions=True,
        )
        closes: dict[str, pd.Series] = {}
        splits: dict[str, pd.Series | None] = {}
        for sym, res in zip(symbols, results):
            if isinstance(res, BaseException):
                meta["errors"][sym] = f"{type(res).__name__}: {res}".strip()
            elif res[0] is None or res[0].empty:
                meta["errors"][sym] = "no close history"
            else:
                closes[sym], splits[sym] = res
        if not closes:
            return None, "no daily closes for any ledger symbol (" + ", ".join(symbols) + ")", meta
        # yfinance closes are unadjusted and ledger quantities are as traded: a split inside the window
        # would read as a fall. Split-adjust the closes and restate the trades on the same share basis.
        priced_trades = _split_adjusted_trades([t for t in trades if t.symbol in closes], splits)
        adjusted = {sym: ci.split_adjust_closes(series, splits.get(sym)) for sym, series in closes.items()}
        frame = pm.nav_history(priced_trades, pd.DataFrame(adjusted))
        valid_index = frame["twr"].dropna()
        if valid_index.empty:
            return None, "the NAV could not be valued on any day", meta
        span_years = (valid_index.index[-1] - frame.index[0]).days / 365.25
        growth = float(valid_index.iloc[-1]) / 100.0
        assumptions = gp.nav_historical_assumptions(growth, span_years, frame["ret"].dropna().tolist())
        meta["gap_days"] = int(frame["gap"].sum()) if "gap" in frame else 0
        meta["priced_through"] = valid_index.index[-1].strftime("%Y-%m-%d")
        if assumptions["cagr"] is None or assumptions["volatility"] is None:
            return None, str(assumptions.get("reason") or "no usable NAV history"), meta
        return assumptions, None, meta

    async def _fetch_series(self, symbol: str, start: datetime) -> tuple[pd.Series, pd.Series | None]:
        """Unadjusted daily closes and the split ratios on their days (None without a split column)."""
        inst = Instrument(symbol=symbol, asset_class=AssetClass.EQUITY)
        frame = await asyncio.wait_for(
            self.deps.yfinance.fetch(DataRequest(kind=DataKind.OHLCV, instrument=inst, start=start, interval="1d",
                                                 extra={"timeout": 8.0})),
            timeout=9.0,
        )
        if frame is None or frame.empty or "close" not in frame.columns:
            return pd.Series(dtype=float), None
        days = ci.naive_day_index(frame.index)
        close = pd.Series(frame["close"].astype(float).to_numpy(), index=days)
        close = close[~close.index.isna()].groupby(level=0).last().sort_index()
        split_series: pd.Series | None = None
        if "splits" in frame.columns:
            raw = pd.Series(pd.to_numeric(frame["splits"], errors="coerce").to_numpy(), index=days)
            raw = raw[~raw.index.isna()].groupby(level=0).max()
            split_series = raw.reindex(close.index)
        return close, split_series


    async def _historical(self, proxy: str) -> tuple[dict[str, Any] | None, str | None]:
        if self.deps.yfinance is None:
            return None, "yfinance adapter is not configured"
        start = datetime.now(timezone.utc) - timedelta(days=int(HISTORY_YEARS * 366) + 10)
        inst = Instrument(symbol=proxy, asset_class=AssetClass.EQUITY)
        try:
            frame = await asyncio.wait_for(
                self.deps.yfinance.fetch(DataRequest(kind=DataKind.OHLCV, instrument=inst, start=start, interval="1d",
                                                     extra={"timeout": 8.0})),
                timeout=9.0,
            )
        except Exception as exc:  # noqa: BLE001 - reported as the reason, never raised
            return None, f"{type(exc).__name__}: {exc}".strip()
        if frame is None or frame.empty or "close" not in frame.columns:
            return None, f"no daily closes for {proxy}"
        days = ci.naive_day_index(frame.index)
        close = pd.Series(frame["close"].astype(float).to_numpy(), index=days)
        if "splits" in frame.columns:
            # Unadjusted closes: a split inside the window must not read as a fall.
            splits = pd.Series(pd.to_numeric(frame["splits"], errors="coerce").to_numpy(), index=days)
            close = ci.split_adjust_closes(close, splits.groupby(level=0).max())
        close = close[~close.index.isna()].sort_index()
        current_year = datetime.now(timezone.utc).year
        return gp.historical_assumptions(_calendar_returns(close, current_year)), None


def _split_adjusted_trades(trades: list[Any], splits: dict[str, pd.Series | None]) -> list[Any]:
    """Restate each trade in post-split shares: quantity times the later split ratios, price divided.

    Quantity times price (the flow) and quantity times lot price (the cost) are unchanged, so the
    cash-flow and cost-basis effects of the ledger stay as recorded.
    """
    out: list[Any] = []
    for t in trades:
        series = splits.get(t.symbol)
        factor = 1.0
        if series is not None and len(series):
            ratios = series[(series.index > pd.Timestamp(t.day)) & (series > 0)]
            if len(ratios):
                factor = float(ratios.prod())
        if factor == 1.0:
            out.append(t)
        else:
            out.append(replace(t, qty=t.qty * factor, price=t.price / factor, lot_price=t.lot_price / factor))
    return out


__all__ = ["GOALFunction"]
