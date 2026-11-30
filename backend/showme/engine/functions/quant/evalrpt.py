"""EVALRPT - evaluation report bundle for one factor over a universe.

Loads daily OHLCV through the same provider hook QLAB uses, evaluates the factor
expression, and hands the panel to ``showme.engine.services.eval_report``, which
computes the sections (rank IC, quantile spread, risk, holdout IC) and skips any
section without enough data. Every number in the payload carries its method and n.

Honesty rules: a provider failure or too small a universe is a named status with the
sections listed as skipped, never zeros. Nothing here places an order.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any

import pandas as pd

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.quant import qlab
from showme.engine.quantlab import factor_expr
from showme.engine.services import eval_report

DEFAULT_EXPRESSION = "ts_mean(close, 20) / close"
_NEXT_ACTIONS = [
    "Add symbols so at least five names have prices on the same dates.",
    "Lengthen the lookback so the holdout split has enough dates on each side.",
]


def _label(value: Any) -> str:
    return str(value.date()) if hasattr(value, "date") else str(value)


def _int(params: dict[str, Any], key: str, default: int, lo: int, hi: int) -> int:
    raw = params.get(key, default)
    try:
        value = int(raw)
    except (TypeError, ValueError):
        raise ValueError(f"{key} must be an integer") from None
    if value < lo or value > hi:
        raise ValueError(f"{key} must be between {lo} and {hi}")
    return value


def _float(params: dict[str, Any], key: str, default: float, lo: float, hi: float) -> float:
    raw = params.get(key, default)
    try:
        value = float(raw)
    except (TypeError, ValueError):
        raise ValueError(f"{key} must be a number between {lo} and {hi}") from None
    if not (lo <= value <= hi):
        raise ValueError(f"{key} must be between {lo} and {hi}")
    return value


async def _load_frame(deps: Any, symbol: str, days: int, interval: str) -> pd.DataFrame | None:
    try:
        df = await qlab._default_ohlcv(deps, symbol, days, interval)
    except Exception:  # a provider failure drops the symbol, it never becomes a zero price
        return None
    return qlab._normalise_ohlcv(df)


def _priced_span(frames: dict[str, pd.DataFrame]) -> tuple[Any, Any, int]:
    """First and last date with a close on any priced symbol, and how many such dates there are."""
    dates = sorted({ts for f in frames.values() for ts in f.index[f["close"].notna()]})
    if not dates:
        return None, None, 0
    return dates[0], dates[-1], len(dates)


@FunctionRegistry.register
class EVALRPTFunction(BaseFunction):
    code = "EVALRPT"
    name = "Evaluation Report"
    asset_classes = (
        AssetClass.EQUITY,
        AssetClass.ETF,
        AssetClass.CRYPTO,
        AssetClass.INDEX,
    )
    category = "portfolio"
    description = (
        "Evaluation report bundle for a factor over a universe: rank IC, quantile spread, drawdown and "
        "VaR, and holdout IC, with method, n and skipped sections."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        try:
            forward_bars = _int(params, "forward_bars", 5, 1, 60)
            quantiles = _int(params, "quantiles", 5, 2, 10)
            cost_bps = _float(params, "cost_bps", 10.0, 0.0, 500.0)
            oos_fraction = _float(params, "oos_fraction", 0.3, 0.1, 0.5)
            days = _int(params, "days", 730, 30, 20 * 365)
        except ValueError as exc:
            return self._result(_envelope("invalid_input", reason=str(exc)), [])
        interval = str(params.get("interval") or "1d")
        expression = str(params.get("expression") or DEFAULT_EXPRESSION)
        symbols = qlab._symbols({"universe": params.get("universe")})
        if not symbols:
            return self._result(_envelope("needs_input", reason="Enter a universe of symbols."), [])
        try:
            factor_expr.validate_expression(expression)
        except factor_expr.FactorExprError as exc:
            return self._result(_envelope("invalid_input", reason=str(exc), expression=expression), [])

        deps = getattr(self, "deps", None)
        frames_list = await asyncio.gather(*(_load_frame(deps, s, days, interval) for s in symbols))
        frames = {s: f for s, f in zip(symbols, frames_list) if f is not None}
        missing = [s for s in symbols if s not in frames]
        sources = ["yfinance"] if frames else []
        if len(frames) < 2:
            reason = f"Need at least two priced symbols; got {len(frames)}."
            sections = [
                {"id": sid, "title": eval_report.SECTION_TITLES[sid], "status": "skipped", "reason": reason}
                for sid in eval_report.SECTION_ORDER
            ]
            start, end, bars = _priced_span(frames)
            cover = _cover(start, end, bars, list(frames), missing, expression, forward_bars, quantiles, cost_bps, oos_fraction, interval, 0)
            if not frames:
                # Nothing was priced, so the cover must not claim a data source that returned no bars.
                cover["data_source"] = "No prices returned by the keyless daily OHLCV provider (yfinance)"
            report = eval_report.compose_report(cover, sections)
            payload = _envelope(
                "insufficient_universe",
                source=sources[0] if sources else None,
                reason=reason,
                missing_symbols=missing,
                cover=cover,
                sections=[],
                skipped=report["skipped"],
                computed_count=0,
            )
            return self._result(payload, sources)

        panel = qlab._build_panel(frames)
        try:
            values = factor_expr.evaluate(expression, panel)
        except factor_expr.FactorExprError as exc:
            return self._result(_envelope("invalid_input", reason=str(exc), expression=expression), sources)
        close = panel["close"]
        forward = close.shift(-forward_bars) / close - 1.0
        pairs = int((values.notna() & forward.notna()).to_numpy().sum())
        sections = eval_report.build_sections(
            values, close, forward, quantiles=quantiles, cost_bps=cost_bps,
            oos_fraction=oos_fraction, interval=interval,
        )
        priced_dates = close.dropna(how="all").index
        cover = _cover(
            priced_dates[0] if len(priced_dates) else None,
            priced_dates[-1] if len(priced_dates) else None,
            len(priced_dates),
            list(frames),
            missing,
            expression,
            forward_bars,
            quantiles,
            cost_bps,
            oos_fraction,
            interval,
            pairs,
        )
        report = eval_report.compose_report(cover, sections, as_of=datetime.now(tz=timezone.utc).isoformat())
        computed = report.pop("status") == "ok"
        payload = _envelope("ok" if computed else "empty", **report)
        payload["source"] = "yfinance" if sources else None
        payload["missing_symbols"] = missing
        payload["reason"] = None if computed else "No section had enough data for this universe and range."
        return self._result(payload, sources)

    def _result(self, data: dict[str, Any], sources: list[str]) -> FunctionResult:
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=data,
            sources=sources,
            metadata={"next_actions": _NEXT_ACTIONS},
        )


def _envelope(status: str, **extra: Any) -> dict[str, Any]:
    data: dict[str, Any] = {
        "status": status,
        "as_of": datetime.now(tz=timezone.utc).isoformat(),
        "source": "yfinance" if status not in ("needs_input", "invalid_input") else None,
        "sections": [],
        "skipped": [],
        "cover": None,
    }
    data.update(extra)
    return data


def _cover(
    start: Any,
    end: Any,
    bars: int,
    symbols: list[str],
    missing: list[str],
    expression: str,
    forward_bars: int,
    quantiles: int,
    cost_bps: float,
    oos_fraction: float,
    interval: str,
    pairs: int,
) -> dict[str, Any]:
    return {
        "data_source": "yfinance daily OHLCV (keyless)" if interval == "1d" else f"yfinance OHLCV, {interval} bars",
        "date_range": {
            "start": _label(start) if start is not None else None,
            "end": _label(end) if end is not None else None,
            "bars": int(bars),
        },
        "costs": {
            "cost_bps": cost_bps,
            "model": "Flat cost in basis points on every unit of notional traded (buys and sells). No slippage or borrow model.",
        },
        "sample_size": {
            "symbols": len(symbols),
            "symbols_missing": missing,
            "scored_pairs": pairs,
            "method": "Count of (date, symbol) pairs with both a factor value and a forward return.",
        },
        "parameters": {
            "expression": expression,
            "forward_bars": forward_bars,
            "quantiles": quantiles,
            "oos_fraction": oos_fraction,
            "interval": interval,
        },
    }


__all__ = ["EVALRPTFunction", "DEFAULT_EXPRESSION"]
