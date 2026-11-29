"""Assemble the full backtest report for a saved StrategySpec.

Pure function: takes the loaded OHLCV, the bar-by-bar ``BacktestResult`` from
``backtest.py`` and an optional benchmark, and returns one JSON-ready dict.
Every statistic is measured on the run; anything that cannot be measured
(too few bars, no benchmark, no exposure) is None with a reason. Nothing is
synthesised.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

import pandas as pd

from showme.engine.services.backtest_analytics import (
    benchmark_stats,
    drawdown_episodes,
    drawdown_series,
    exposure_sharpe,
    full_metrics,
    monthly_returns,
    null_baseline,
    rebased_benchmark,
    rolling_metrics,
)

_CURVE_CAP = 5000


def _curve(series: pd.Series, ts_key: str, value_key: str) -> list[dict[str, Any]]:
    n = len(series)
    if n == 0:
        return []
    step = max(1, -(-n // _CURVE_CAP))
    out = []
    for i in range(0, n, step):
        v = series.iloc[i]
        out.append({ts_key: str(series.index[i]),
                    value_key: None if pd.isna(v) else round(float(v), 6)})
    if (n - 1) % step:
        v = series.iloc[-1]
        out.append({ts_key: str(series.index[-1]),
                    value_key: None if pd.isna(v) else round(float(v), 6)})
    return out


def build_report(
    *,
    spec_id: str,
    spec_name: str,
    load: Any,                  # showme.strategies.bars_loader.OhlcvLoad
    result: Any,                # showme.strategies.backtest.BacktestResult
    periods_per_year: float,
    starting_equity: float,
    fee_bps: float,
    slippage_bps: float,
    benchmark_load: Any | None = None,
    rolling_window: int = 63,
) -> dict[str, Any]:
    curve = result.bar_equity_curve
    times = [p["t"] for p in curve]
    eq_values = [float(p["equity"]) for p in curve]
    positions = [float(p.get("position", 0)) for p in curve]
    bar_index = pd.DatetimeIndex(pd.to_datetime(times, utc=True)) if times else pd.DatetimeIndex([])
    eq = pd.Series(eq_values, index=bar_index, dtype=float)

    closes = load.df["close"].astype(float).reindex(bar_index) if len(bar_index) else pd.Series(dtype=float)
    pos_series = pd.Series(positions, index=bar_index, dtype=float)

    trade_returns: list[float] = []
    turnover_notional = 0.0
    for t in result.trades:
        notional = float(t.entry_price) * float(t.qty)
        if notional > 0:
            trade_returns.append(float(t.net_pnl) / notional)
        turnover_notional += (float(t.entry_price) + float(t.exit_price)) * float(t.qty)
    turnover = (turnover_notional / starting_equity) if starting_equity > 0 else None

    metrics = full_metrics(
        eq, periods_per_year_=periods_per_year, trade_returns=trade_returns,
        positions=positions, turnover=turnover,
    )
    metrics["trade_basis"] = "closed trades, net of fees and funding"

    # Null baseline and the strategy's Sharpe are measured on the same basis:
    # market return times the exposure entering each bar (fees excluded).
    market = closes.pct_change().to_numpy() if len(closes) else []
    strat_basis = exposure_sharpe(market, pos_series.to_numpy(), periods_per_year_=periods_per_year) \
        if len(closes) else None
    null = null_baseline(market, pos_series.to_numpy(), strategy_sharpe=strat_basis,
                         periods_per_year_=periods_per_year) if len(closes) else {
        "status": "unavailable", "reason": "no bars", "percentile": None, "p_value": None,
    }

    bench_block: dict[str, Any] = {"symbol": None, "status": "unavailable",
                                   "reason": "benchmark not requested"}
    if benchmark_load is not None:
        if getattr(benchmark_load, "ok", False):
            bclose = benchmark_load.df["close"].astype(float)
            stats = benchmark_stats(eq, bclose, periods_per_year_=periods_per_year)
            rebased = rebased_benchmark(bclose, eq)
            bench_block = {
                "symbol": benchmark_load.symbol,
                "source": benchmark_load.source,
                "as_of": benchmark_load.as_of,
                **stats,
                "rebased_equity": [{"ts": p["t"], "equity": p["equity"]} for p in rebased][-_CURVE_CAP:],
            }
        else:
            bench_block = {"symbol": benchmark_load.symbol, "status": "unavailable",
                           "reason": benchmark_load.reason or "benchmark bars unavailable"}

    dd = drawdown_series(eq) if len(eq) else pd.Series(dtype=float)
    return {
        "status": "ok",
        "spec_id": spec_id,
        "spec_name": spec_name,
        "symbol": load.symbol,
        "interval": load.interval,
        "source": load.source,
        "as_of": load.as_of,
        "generated_at": datetime.now(UTC).isoformat(),
        "bars": int(len(load.df)),
        "bars_evaluated": int(result.bars_evaluated),
        "first_bar": str(load.df.index[0]),
        "last_bar": str(load.df.index[-1]),
        "starting_equity": float(starting_equity),
        "final_equity": round(eq_values[-1], 6) if eq_values else None,
        "assumptions": {
            "fee_bps_per_side": float(fee_bps),
            "slippage_bps": float(slippage_bps),
            "fill_model": "entry and exit fill on the next bar open (exit on the signal bar close), slippage against the position",
            "sizing": {"note": "position size per the strategy spec, recomputed on running equity"},
            "periods_per_year": float(periods_per_year),
            "warmup_bars": int(len(load.df) - result.bars_evaluated),
        },
        "metrics": metrics,
        "trades": [t.to_dict() for t in result.trades],
        "trade_count": len(result.trades),
        "equity_curve": _curve(eq, "ts", "equity"),
        "drawdown_curve": _curve(dd, "ts", "drawdown"),
        "drawdown_episodes": drawdown_episodes(eq, top=5),
        "monthly_returns": monthly_returns(eq),
        "rolling": rolling_metrics(eq, window=rolling_window, periods_per_year_=periods_per_year),
        "benchmark": bench_block,
        "null_baseline": null,
    }


def unavailable_report(*, spec_id: str, load: Any, reason: str) -> dict[str, Any]:
    """Explicit no-data state: names the provider and the reason, no numbers."""
    return {
        "status": "no_data",
        "spec_id": spec_id,
        "symbol": getattr(load, "symbol", None),
        "interval": getattr(load, "interval", None),
        "source": getattr(load, "source", None),
        "as_of": getattr(load, "as_of", None),
        "reason": reason,
        "metrics": None,
        "trades": [],
        "equity_curve": [],
        "drawdown_curve": [],
        "drawdown_episodes": [],
        "monthly_returns": {"status": "unavailable", "reason": reason, "rows": [], "period_total": None},
        "rolling": {"status": "unavailable", "reason": reason, "points": []},
        "benchmark": {"status": "unavailable", "reason": reason},
        "null_baseline": {"status": "unavailable", "reason": reason, "percentile": None,
                          "p_value": None},
    }
