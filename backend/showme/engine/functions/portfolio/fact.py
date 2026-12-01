"""FACT — Factor Lab: factor IC, quantile spread, OLS exposure and a factor snapshot.

Data: daily closes from the yfinance adapter for the universe and the
regressor ETFs. Value and size use the batch quote fundamentals (book-to-market
and log market cap). Those are a single current snapshot applied to the whole
history, so IC and quantile results on them carry look-ahead bias and are
labelled that way. Quality needs return-on-equity history that no wired free
provider returns, so it is reported as unavailable rather than estimated.

Missing values stay missing: a factor, symbol or date without data is a gap.
"""

from __future__ import annotations

import asyncio
from typing import Any

import numpy as np
import pandas as pd

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.services import factor_data as fd
from showme.engine.services import factor_expr as fx
from showme.engine.services import factor_lab as fl

_FACTOR_KEYS = ("momentum", "low_vol", "value", "size", "quality")
_FACTOR_LABELS = {
    "momentum": "Momentum (12-1 month)",
    "low_vol": "Low volatility (252d)",
    "value": "Value (book-to-market, snapshot)",
    "size": "Size (small minus large, snapshot)",
    "quality": "Quality (ROE)",
}
_DEFAULT_UNIVERSE = [
    "AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "META", "JPM", "XOM", "JNJ", "PG",
    "KO", "WMT", "HD", "BAC", "UNH", "V", "MA", "PFE", "CSCO", "ORCL",
]
_DEFAULT_REGRESSORS = ["SPY", "IWM", "VLUE", "MTUM", "QUAL", "USMV"]
_DEFAULT_DAYS = 365 * 4
_MIN_NAMES = 5
_MIN_HISTORY_ROWS = 300
_SYMBOL_TIMEOUT = 8.0
_SERIES_POINTS = 400


def _as_list(value: Any, default: list[str]) -> list[str]:
    if value is None or value == "":
        return list(default)
    if isinstance(value, str):
        items = [part.strip() for part in value.replace(";", ",").replace(" ", ",").split(",")]
    elif isinstance(value, (list, tuple)):
        items = [str(part).strip() for part in value]
    else:
        return list(default)
    out: list[str] = []
    for item in items:
        sym = item.upper()
        if sym and sym not in out:
            out.append(sym)
    return out


def _gap_payload(
    status: str,
    reason: str,
    next_actions: list[str],
    *,
    symbols: list[str] | None = None,
    dropped: list[str] | None = None,
) -> dict[str, Any]:
    """Every manifest must_have key with explicit empty values for a path without figures.

    Nothing here is estimated or filled: the lists are empty and the sections say why.
    """
    return {
        "status": status,
        "reason": reason,
        "as_of": None,
        "data_mode": "unavailable",
        "symbols": list(symbols or []),
        "dropped_symbols": list(dropped or []),
        "factors": [],
        "ic_series": [],
        "quantiles": {"status": "unavailable", "reason": reason},
        "exposure": {"status": "unavailable", "reason": reason},
        "snapshot": [],
        "next_actions": next_actions,
    }


def _input_error(reason: str, next_actions: list[str]) -> FunctionResult:
    return FunctionResult(
        code="FACT",
        instrument=None,
        data=_gap_payload("input_error", reason, next_actions),
        sources=[],
        warnings=[f"FACT was not computed: {reason}"],
    )


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    try:
        return pd.Timestamp(value).date().isoformat()
    except (TypeError, ValueError):
        return None


def _downsample(points: list[dict[str, Any]], limit: int = _SERIES_POINTS) -> list[dict[str, Any]]:
    if len(points) <= limit:
        return points
    step = max(1, len(points) // limit)
    kept = points[::step]
    if kept[-1] is not points[-1]:
        kept.append(points[-1])
    return kept


def _fundamental(raw: Any, key: str) -> float | None:
    if not isinstance(raw, dict):
        return None
    try:
        value = float(raw.get(key))
    except (TypeError, ValueError):
        return None
    return value if np.isfinite(value) else None


@FunctionRegistry.register
class FactFunction(BaseFunction):
    code = "FACT"
    name = "Factor Lab"
    category = "portfolio"
    description = (
        "Factor research: momentum, low-volatility, value and size scores over a universe, "
        "per-date rank information coefficient with ICIR, quantile returns with the top-minus-bottom "
        "spread, and an OLS exposure regression with Newey-West t-stats."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        symbols = _as_list(params.get("symbols") or params.get("universe"), _DEFAULT_UNIVERSE)
        if len(symbols) < _MIN_NAMES:
            return _input_error(
                f"FACT needs at least {_MIN_NAMES} symbols for a cross-sectional IC; got {len(symbols)}.",
                ["Add more symbols to the universe, or omit symbols to use the default large-cap set."],
            )
        regressors = _as_list(params.get("regressors"), _DEFAULT_REGRESSORS)
        target = _as_list(params.get("target"), symbols[:1])[0]

        try:
            days = int(params.get("days", _DEFAULT_DAYS))
            horizon = int(params.get("horizon", 21))
            buckets = int(params.get("buckets", 5))
            hac_lags = int(params.get("hac_lags", 5))
        except (TypeError, ValueError):
            return _input_error("days, horizon, buckets and hac_lags must be whole numbers.",
                                ["Pass whole numbers, e.g. horizon=21 and buckets=5."])
        if not 60 <= days <= 365 * 10:
            return _input_error("days must be between 60 and 3650 calendar days.",
                                ["Pass days between 60 and 3650, e.g. 1460 for four years."])
        if not 5 <= horizon <= 126:
            return _input_error("horizon must be between 5 and 126 trading days.",
                                ["Pass horizon as a number of trading days, e.g. 21."])
        if not 2 <= buckets <= 10:
            return _input_error("buckets must be between 2 and 10.", ["Pass buckets between 2 and 10."])
        factor = str(params.get("factor") or "momentum").strip().lower()
        if factor not in _FACTOR_KEYS:
            return _input_error(f"factor {factor!r} is not supported.",
                                [f"Choose one of: {', '.join(_FACTOR_KEYS)}."])

        expression = str(params.get("expression") or "").strip()

        fetch_symbols = list(dict.fromkeys([*symbols, *regressors, target]))
        bars = await fd.fetch_bars(self.deps, fetch_symbols, days)
        closes = fd.close_series(bars)
        warnings: list[str] = []
        sources = ["yfinance"]

        usable = [s for s in symbols if s in closes and len(closes[s]) >= _MIN_HISTORY_ROWS]
        dropped = [s for s in symbols if s not in usable]
        if len(usable) < _MIN_NAMES:
            return FunctionResult(
                code=self.code, instrument=None,
                data=_gap_payload(
                    "provider_unavailable",
                    (
                        f"Only {len(usable)} of {len(symbols)} symbols have {_MIN_HISTORY_ROWS}+ daily closes "
                        f"from yfinance; FACT needs {_MIN_NAMES}. No factor values were computed."
                    ),
                    ["Retry once the market-data provider is reachable, or change the universe."],
                    symbols=usable,
                    dropped=dropped,
                ),
                sources=sources,
                warnings=["Price history unavailable for most of the universe: no factor results."],
                metadata={"days": days, "horizon": horizon, "live": True},
            )
        if dropped:
            warnings.append(f"Symbols without enough price history were dropped: {', '.join(dropped)}.")

        prices = pd.DataFrame({s: closes[s] for s in usable}).sort_index()
        prices = prices.dropna(how="all")
        prices = prices.ffill(limit=3)
        returns = prices.pct_change(fill_method=None)
        forward = fl.forward_returns(prices, horizon)
        sample_index = fl.sample_every(prices.index, horizon)

        fundamentals = await self._fetch_fundamentals(usable)
        if fundamentals is None:
            warnings.append("Fundamentals (book-to-market, market cap) unavailable: value and size are gaps.")
        else:
            sources.append("yfinance batch quote")

        panels, factor_meta = self._factor_panels(prices, returns, fundamentals)
        snapshot = self._snapshot(panels, usable)

        factor_rows: list[dict[str, Any]] = []
        ic_by_factor: dict[str, pd.DataFrame] = {}
        for key in _FACTOR_KEYS:
            meta = factor_meta[key]
            row: dict[str, Any] = {
                "key": key, "label": _FACTOR_LABELS[key], "available": meta["available"],
                "reason": meta["reason"], "static": meta["static"],
                "ic": None, "rank_ic": None, "names_median": None,
            }
            if meta["available"]:
                ic_df = fl.cross_sectional_ic(panels[key].loc[panels[key].index.intersection(sample_index)],
                                              forward.loc[forward.index.intersection(sample_index)])
                ic_by_factor[key] = ic_df
                row["ic"] = fl.ic_summary(ic_df["ic"])
                row["rank_ic"] = fl.ic_summary(ic_df["rank_ic"])
                names = ic_df.loc[ic_df["n"] > 0, "n"]
                row["names_median"] = float(names.median()) if not names.empty else None
            factor_rows.append(row)

        selected = factor_meta[factor]
        quantiles: dict[str, Any]
        ic_series: list[dict[str, Any]] = []
        if selected["available"] and factor in ic_by_factor:
            ic_df = ic_by_factor[factor]
            ic_series = [
                {"date": _iso(d), "ic": _clean(r.ic), "rank_ic": _clean(r.rank_ic), "n": int(r.n)}
                for d, r in ic_df.iterrows()
            ]
            ic_series = _downsample(ic_series)
            quantiles = fl.quantile_returns(
                panels[factor].loc[panels[factor].index.intersection(sample_index)],
                forward.loc[forward.index.intersection(sample_index)],
                buckets=buckets,
                min_names=max(_MIN_NAMES, buckets),
            )
        else:
            quantiles = {"status": "unavailable", "reason": selected["reason"]}

        exposure = self._exposure(returns, target, regressors, hac_lags, closes, warnings)

        custom: dict[str, Any] | None = None
        if expression:
            custom = self._custom_block(
                expression, prices, bars, usable, forward, sample_index, buckets=buckets, horizon=horizon,
            )
            if custom["status"] != "ok":
                warnings.append(f"Custom factor was not computed: {custom['reason']}")

        as_of = _iso(prices.index[-1])
        status = "partial" if dropped else "ok"
        if not any(meta["available"] for meta in factor_meta.values()):
            status = "provider_unavailable"
        out: dict[str, Any] = {
            "status": status,
            "as_of": as_of,
            # Delayed daily closes from yfinance when figures exist; otherwise nothing was measured.
            "data_mode": "delayed_reference" if status in ("ok", "partial") else "unavailable",
            "symbols": usable,
            "dropped_symbols": dropped,
            "factor": factor,
            "factor_label": _FACTOR_LABELS[factor],
            "horizon_days": horizon,
            "sample_step_days": horizon,
            "buckets": buckets,
            "samples": int(len(sample_index)),
            "factors": factor_rows,
            "ic_series": ic_series,
            "quantiles": quantiles,
            "exposure": exposure,
            "snapshot": snapshot,
            "custom": custom,
            "unapplied_inputs": [],
            "summary": {
                "universe": len(usable),
                "horizon_days": horizon,
                "lookback_calendar_days": days,
                "as_of": as_of,
                "target": target,
                "regressors": [r for r in regressors if r in returns.columns],
            },
            "methodology": (
                "Daily closes from yfinance. Factor scores are computed on each date: momentum is the "
                "return from 252 to 21 trading days ago; low volatility is the negative 252-day annualised "
                "standard deviation of daily returns; value (book-to-market) and size (negative log market "
                "cap) are a single current fundamentals snapshot applied to all dates, which is look-ahead "
                "biased. The information coefficient is the cross-sectional Pearson correlation of each "
                "sampled date's factor score with the forward return over the horizon (Spearman rank IC "
                "uses ranks); samples are non-overlapping, one every horizon days, so the ICIR and t-stat "
                "are not inflated by overlapping windows. Quantile returns bucket each date by the factor. "
                "The exposure regression is an OLS of the target's daily returns on the regressor ETF returns "
                "with Newey-West standard errors. p-values come from the Student-t distribution."
            ),
            "field_dictionary": {
                "ic": "Mean per-date cross-sectional correlation of factor score and forward return.",
                "icir": "IC mean divided by IC standard deviation across sampled dates.",
                "t_stat": "IC mean over its standard error across sampled dates.",
                "p_value": "Two-sided Student-t p-value of the IC mean (n-1 degrees of freedom).",
                "positive_rate": "Share of sampled dates with a positive IC.",
                "spread": "Mean top-bucket minus bottom-bucket forward return per date.",
                "monotonicity": "Spearman correlation of bucket index with bucket mean return (1 = perfectly increasing).",
                "coef": "OLS coefficient on the regressor's daily return.",
                "r2": "Share of the target's return variance explained by the regressors.",
            },
        }
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=out,
            sources=sources,
            warnings=warnings,
            metadata={"days": days, "horizon": horizon, "as_of": as_of, "live": True, "fallback": False},
        )

    @staticmethod
    def _custom_block(
        expression: str,
        prices: pd.DataFrame,
        bars: dict[str, pd.DataFrame],
        usable: list[str],
        forward: pd.DataFrame,
        sample_index: pd.Index,
        *,
        buckets: int,
        horizon: int,
    ) -> dict[str, Any]:
        """IC, rank IC and quantile spread of one user expression, on the same sampled dates as the built-ins.

        Parse and evaluation errors come back as a status with the reason, never
        as numbers. Only trailing windows and same-date cross sections are used,
        so the expression sees no future data.
        """
        block: dict[str, Any] = {
            "expression": expression,
            "status": "invalid",
            "reason": None,
            "fields": [],
            "horizon_days": horizon,
            "samples": 0,
            "ic": None,
            "rank_ic": None,
            "names_median": None,
            "quantiles": {"status": "unavailable", "reason": "Custom factor did not evaluate."},
            "ic_series": [],
        }
        try:
            node = fx.parse(expression)
        except fx.FactorExprError as exc:
            block["reason"] = str(exc)
            return block
        block["fields"] = sorted(fx.referenced_fields(node))
        panels = fd.field_panels(bars, usable, prices.index, prices)
        try:
            panel = fx.evaluate(node, panels)
        except fx.FactorExprError as exc:
            block["status"] = "unavailable"
            block["reason"] = str(exc)
            return block

        scored = fd.score_block(panel, forward, sample_index, buckets=buckets)
        ic_df = scored["ic_df"]
        if scored["ic"]["n"] == 0:
            block["status"] = "unavailable"
            block["reason"] = "No sampled date had enough names with a finite value for this expression."
            return block
        block["status"] = "ok"
        block["samples"] = int(scored["ic"]["n"])
        block["ic"] = scored["ic"]
        block["rank_ic"] = scored["rank_ic"]
        block["names_median"] = scored["names_median"]
        quant = scored["quantiles"]
        block["quantiles"] = {
            **quant,
            "status": "ok" if quant.get("periods") else "unavailable",
            "reason": None if quant.get("periods") else "No sampled date split into buckets.",
        }
        block["ic_series"] = _downsample([
            {"date": _iso(d), "ic": _clean(r.ic), "rank_ic": _clean(r.rank_ic), "n": int(r.n)}
            for d, r in ic_df.iterrows()
        ])
        return block

    async def _fetch_fundamentals(self, symbols: list[str]) -> dict[str, dict[str, Any]] | None:
        adapter = self.deps.yfinance
        batch = getattr(adapter, "fetch_refdata_batch", None) if adapter else None
        if batch is None:
            return None
        try:
            data = await asyncio.wait_for(batch(symbols), timeout=_SYMBOL_TIMEOUT * 2)
        except Exception:  # noqa: BLE001
            return None
        if not isinstance(data, dict) or not data:
            return None
        return data

    def _factor_panels(
        self,
        prices: pd.DataFrame,
        returns: pd.DataFrame,
        fundamentals: dict[str, dict[str, Any]] | None,
    ) -> tuple[dict[str, pd.DataFrame], dict[str, dict[str, Any]]]:
        panels: dict[str, pd.DataFrame] = {}
        meta: dict[str, dict[str, Any]] = {}

        mom = fl.momentum_12_1(prices)
        panels["momentum"] = mom
        meta["momentum"] = _meta(mom, static=False, reason=None)
        lowvol = fl.low_volatility(returns)
        panels["low_vol"] = lowvol
        meta["low_vol"] = _meta(lowvol, static=False, reason=None)

        index = prices.index
        columns = list(prices.columns)
        for key, reason_missing in (("value", "priceToBook missing from the quote snapshot"),
                                    ("size", "marketCap missing from the quote snapshot")):
            values = {}
            if fundamentals is not None:
                for sym in columns:
                    raw = fundamentals.get(sym)
                    if key == "value":
                        pb = _fundamental(raw, "priceToBook")
                        values[sym] = (1.0 / pb) if pb and pb > 0 else np.nan
                    else:
                        cap = _fundamental(raw, "marketCap")
                        values[sym] = -float(np.log(cap)) if cap and cap > 0 else np.nan
            row_values = pd.Series(values, dtype=float).reindex(columns)
            panel = pd.DataFrame([row_values.to_numpy()] * len(index), index=index, columns=columns)
            panels[key] = panel
            meta[key] = _meta(panel, static=True,
                              reason=None if fundamentals is not None else
                              "Fundamentals batch quote unavailable from yfinance.",
                              missing_reason=reason_missing)

        panels["quality"] = pd.DataFrame(np.nan, index=index, columns=columns)
        meta["quality"] = {
            "available": False, "static": True,
            "reason": "Return-on-equity history is not returned by the wired free providers, so quality is not estimated.",
        }
        return panels, meta

    @staticmethod
    def _snapshot(panels: dict[str, pd.DataFrame], symbols: list[str]) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        latest_dates: dict[str, Any] = {}
        for key in ("momentum", "low_vol", "value", "size"):
            panel = panels[key].dropna(how="all")
            if panel.empty:
                latest_dates[key] = None
                continue
            latest_dates[key] = panel.index[-1]
        for sym in symbols:
            row: dict[str, Any] = {"symbol": sym}
            for key in ("momentum", "low_vol", "value", "size"):
                panel = panels[key]
                value = None
                if latest_dates.get(key) is not None and sym in panel.columns:
                    raw = panel.loc[latest_dates[key], sym]
                    value = _clean(raw)
                row[key] = value
            rows.append(row)
        return rows

    def _exposure(
        self,
        returns: pd.DataFrame,
        target: str,
        regressors: list[str],
        hac_lags: int,
        closes: dict[str, pd.Series],
        warnings: list[str],
    ) -> dict[str, Any]:
        if target not in closes:
            return {"status": "unavailable", "reason": f"No price history for target {target}."}
        target_returns = _returns_of(closes[target])
        usable = [r for r in regressors if r in closes and r != target]
        if not usable:
            return {"status": "unavailable", "reason": "No regressor ETF has price history."}
        frame = pd.DataFrame({r: _returns_of(closes[r]) for r in usable})
        result = fl.ols_regression(target_returns, frame, hac_lags=hac_lags)
        if result is None:
            return {"status": "unavailable", "reason": "Too few overlapping return observations for the regressors."}
        missing = [r for r in regressors if r not in usable]
        if missing:
            warnings.append(f"Regressors without price history were left out: {', '.join(missing)}.")
        residuals = result["residuals"]
        series = _downsample([
            {"date": _iso(d), "value": float(v)} for d, v in residuals.items()
        ])
        return {
            "status": "ok",
            "target": target,
            "n": result["n"],
            "dof": result["dof"],
            "cov_type": result["cov_type"],
            "hac_lags": result["hac_lags"],
            "r2": _clean(result["r2"]),
            "adj_r2": _clean(result["adj_r2"]),
            "coefficients": [
                {k: (_clean(v) if isinstance(v, (float, np.floating)) else v) for k, v in row.items()}
                for row in result["coefficients"]
            ],
            "residuals": series,
        }


def _meta(panel: pd.DataFrame, *, static: bool, reason: str | None, missing_reason: str | None = None) -> dict[str, Any]:
    has_values = bool(panel.notna().to_numpy().any()) if panel is not None and not panel.empty else False
    if not has_values:
        return {"available": False, "static": static, "reason": reason or missing_reason or "No values."}
    return {"available": True, "static": static, "reason": None}


def _returns_of(series: pd.Series) -> pd.Series:
    return series.pct_change(fill_method=None).replace([np.inf, -np.inf], np.nan).dropna()


def _clean(value: Any) -> float | None:
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    return v if np.isfinite(v) else None


__all__ = ["FactFunction"]
