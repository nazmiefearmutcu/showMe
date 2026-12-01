"""BTFW — Walk-forward backtest function.

Runs a real walk-forward evaluation via
``showme.engine.services.backtest_framework.WalkForwardBacktest``: sequential
train/test folds, parameters fitted on the train slice only, results reported
from the out-of-sample slices with a leakage tripwire and worst-fold reporting.

Inputs are read under the names the manifest declares (strategy_id,
window_length, commission_bps, walk_steps, train_pct, walk_mode). The legacy
names (strategy, days, fee_bps, n_splits) are still accepted. A value that is
typed but not a valid number, or is out of range, returns an explicit
input_error instead of a silently substituted default.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

import numpy as np
import pandas as pd

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.services.backtest_analytics import (
    benchmark_stats,
    drawdown_episodes,
    drawdown_series,
    exposure_sharpe,
    full_metrics,
    monthly_returns,
    null_baseline,
    periods_per_year,
    rebased_benchmark,
    rolling_metrics,
    round_trip_returns,
)
from showme.engine.services.backtest_framework import (
    STRATEGY_REGISTRY, WalkForwardBacktest,
)
from showme.engine.services.incremental_model import run_incremental

# Cap on the ledger returned to the UI. The full ledger is exported from the
# UI's own rows, so the cap is stated in the payload, never silently applied.
_LEDGER_CAP = 5000
_CURVE_CAP = 5000
_BENCHMARK_DEFAULT = "SPY"

# Manifest window_length -> calendar days of history. 3Y matches the handler's
# historical default (365 * 3 days).
WINDOW_DAYS: dict[str, int] = {
    "30d": 30, "90d": 90, "180d": 180, "1Y": 365, "2Y": 730, "3Y": 1095,
}
DEFAULT_WINDOW = "3Y"
DEFAULT_WALK_STEPS = 5


# BTFW#1 sample floor for the headline out-of-sample Sharpe/CAGR.
_MIN_OOS_BARS = 126  # about half a trading year of daily bars
_WARMUP_DEFAULT = 30
_MIN_OOS_TRADES = 5



class _InputError(ValueError):
    """A typed BTFW input that is not a valid value; the message names it."""


@dataclass(frozen=True)
class _RunConfig:
    strategy: str
    days: int
    fee_bps: float
    allow_short: bool
    cash: float
    walk_steps: int
    train_pct: float
    walk_mode: str
    warmup: int
    live: bool
    interval: str
    notes: tuple[str, ...]
    scheme: str = "walk_forward"
    purge_bars: int | None = None
    embargo_pct: float = 0.01
    benchmark: str = _BENCHMARK_DEFAULT
    rolling_window: int = 63
    # Label-driven strategy (optional). None means a registry or saved strategy runs.
    label_method: str | None = None
    label_horizon: int = 10
    label_entry: int = 1
    label_exit: int = -1
    label_k_sigma: float = 2.0


LABEL_METHODS = ("fixed_horizon", "triple_barrier", "trend_scanning", "mean_reversion", "bollinger")


def _label_config(params: dict[str, Any]) -> dict[str, Any]:
    """Resolve the optional label-driven strategy inputs. Raises _InputError for a bad value."""
    raw = params.get("label_method")
    if raw in (None, "", "none"):
        return {"label_method": None, "label_horizon": 10, "label_entry": 1,
                "label_exit": -1, "label_k_sigma": 2.0}
    method = str(raw).strip()
    if method not in LABEL_METHODS:
        raise _InputError(f"BTFW: label_method must be none or one of {', '.join(LABEL_METHODS)}, got {raw!r}.")
    horizon = _int_param(params, ("label_horizon",), 10)
    if horizon < 2 or horizon > 250:
        raise _InputError(f"BTFW: label_horizon must be between 2 and 250, got {horizon}.")
    entry = _int_param(params, ("label_entry",), 1)
    exit_ = _int_param(params, ("label_exit",), -1)
    for name, value in (("label_entry", entry), ("label_exit", exit_)):
        if value not in (-1, 0, 1):
            raise _InputError(f"BTFW: {name} must be -1, 0 or 1, got {value}.")
    if entry == exit_:
        raise _InputError("BTFW: label_entry and label_exit must differ.")
    k_sigma = _float_param(params, ("label_k_sigma",), 2.0)
    if not 0.1 <= k_sigma <= 10.0:
        raise _InputError(f"BTFW: label_k_sigma must be between 0.1 and 10, got {k_sigma}.")
    return {"label_method": method, "label_horizon": horizon, "label_entry": entry,
            "label_exit": exit_, "label_k_sigma": k_sigma}


def _label_strategy(close_frame: pd.DataFrame, cfg: _RunConfig) -> tuple[Any, list[str], int]:
    """Build a causal strategy fn from labels: enter long on the entry event, exit on the exit event.

    A label at bar t reads prices up to t + horizon, so its event is applied
    only from bar t + horizon (a shift by the horizon). The decision at each bar
    then depends only on prices up to that bar. Returns (strategy_fn, warnings,
    horizon).
    """
    from showme.engine.quantlab import labels as lab

    close = close_frame["close"].astype(float).tolist()
    h = cfg.label_horizon
    method = cfg.label_method
    if method == "fixed_horizon":
        res = lab.fixed_horizon_labels(close, horizon=h)
    elif method == "triple_barrier":
        res = lab.triple_barrier_labels(close, horizon=h)
    elif method == "trend_scanning":
        res = lab.trend_scanning_labels(close, window_min=min(5, h), window_max=h)
    elif method == "mean_reversion":
        res = lab.mean_reversion_labels(close, window=h, k_sigma=cfg.label_k_sigma)
    else:
        res = lab.bollinger_labels(close, window=h, k_sigma=cfg.label_k_sigma)
    events = lab.label_to_signal(res.labels, cfg.label_entry, cfg.label_exit)
    # Forward-reading labels lag by their horizon; the Bollinger label reads up to t, so lag 0.
    lag = lab.signal_lag(res.method, res.horizon)
    # event[t] becomes actionable at bar t + lag, so no decision reads prices past its bar.
    shifted: list[int] = [0] * len(events)
    for i in range(lag, len(events)):
        ev = events[i - lag]
        shifted[i] = 0 if ev is None else int(ev)
    pos_of = {ts: i for i, ts in enumerate(close_frame.index)}

    def fn(window: pd.DataFrame, state: dict[str, Any]) -> int:
        i = pos_of.get(window.iloc[-1, 0])
        held = int(state.get("pos", 0))
        if i is None:
            return held
        ev = shifted[i]
        if held == 0:
            return 1 if ev == 1 else 0
        return 0 if ev == -1 else held

    return fn, list(res.warnings), lag


def _first_present(params: dict[str, Any], keys: tuple[str, ...]) -> tuple[str | None, Any]:
    for key in keys:
        value = params.get(key)
        if value not in (None, ""):
            return key, value
    return None, None


def _float_param(params: dict[str, Any], keys: tuple[str, ...], default: float) -> float:
    key, value = _first_present(params, keys)
    if key is None:
        return default
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise _InputError(f"BTFW: {key} must be a number, got {value!r}.") from None
    if not math.isfinite(number):
        raise _InputError(f"BTFW: {key} must be a finite number, got {value!r}.")
    return number


def _int_param(params: dict[str, Any], keys: tuple[str, ...], default: int) -> int:
    number = _float_param(params, keys, float(default))
    if not number.is_integer():
        key, value = _first_present(params, keys)
        raise _InputError(f"BTFW: {key} must be a whole number, got {value!r}.")
    return int(number)


def _requested_strategy(params: dict[str, Any]) -> str:
    """The strategy the caller asked for, under the declared or legacy name."""
    return str(params.get("strategy_id") or params.get("strategy") or "sma_crossover").strip()


def _run_config(params: dict[str, Any]) -> _RunConfig:
    """Resolve the declared BTFW inputs. Raises _InputError for a bad value."""
    strategy = _requested_strategy(params)
    notes: list[str] = []

    key, window = _first_present(params, ("window_length",))
    if key is not None and str(window) not in WINDOW_DAYS:
        raise _InputError(
            f"BTFW: window_length must be one of {', '.join(WINDOW_DAYS)}, got {window!r}."
        )
    days_key, _ = _first_present(params, ("days",))
    if key is None or days_key is not None:
        days = _int_param(params, ("days",), WINDOW_DAYS[DEFAULT_WINDOW])
    else:
        days = WINDOW_DAYS[str(window)]

    fee_bps = _float_param(params, ("commission_bps", "fee_bps"), 5.0)
    train_pct = _float_param(params, ("train_pct",), 0.7)
    if not 0.1 <= train_pct <= 0.95:
        raise _InputError(f"BTFW: train_pct must be between 0.1 and 0.95, got {train_pct}.")
    walk_steps = _int_param(params, ("walk_steps", "n_splits"), DEFAULT_WALK_STEPS)
    if walk_steps < 2:
        raise _InputError(f"BTFW: walk_steps must be at least 2, got {walk_steps}.")
    walk_mode = str(params.get("walk_mode") or "anchored").strip()
    if walk_mode not in ("anchored", "rolling"):
        raise _InputError(f"BTFW: walk_mode must be 'anchored' or 'rolling', got {walk_mode!r}.")
    warmup = _int_param(params, ("warmup",), 30)
    allow_short = bool(params.get("allow_short", True))
    cash = _float_param(params, ("initial_cash",), 10_000.0)
    # The real walk-forward run is the default. Only an explicit false (for
    # example live=false in a test or a saved view) returns the placeholder.
    live_raw = params.get("live_backtest", params.get("live"))
    live = True if live_raw in (None, "") else _truthy(live_raw)
    interval = str(params.get("interval") or "1d")
    scheme = str(params.get("scheme") or "walk_forward").strip()
    if scheme not in ("walk_forward", "purged_kfold"):
        raise _InputError(f"BTFW: scheme must be 'walk_forward' or 'purged_kfold', got {scheme!r}.")
    purge_bars = _int_param(params, ("purge_bars",), -1)
    embargo_pct = _float_param(params, ("embargo_pct",), 0.01)
    if not 0.0 <= embargo_pct <= 0.2:
        raise _InputError(f"BTFW: embargo_pct must be between 0 and 0.2, got {embargo_pct}.")
    rolling_window = _int_param(params, ("rolling_window",), 63)
    benchmark = str(params.get("benchmark") or _BENCHMARK_DEFAULT).strip().upper()

    if key is not None and _first_present(params, ("days",))[0] is not None:
        notes.append(
            "BTFW: window_length is not applied because days was also given; days sets the history length."
        )
    return _RunConfig(
        strategy=strategy, days=days, fee_bps=fee_bps, allow_short=allow_short,
        cash=cash, walk_steps=walk_steps, train_pct=train_pct, walk_mode=walk_mode,
        warmup=warmup, live=live, interval=interval, notes=tuple(notes),
        scheme=scheme, purge_bars=None if purge_bars < 0 else purge_bars,
        embargo_pct=embargo_pct, benchmark=benchmark, rolling_window=rolling_window,
        **_label_config(params),
    )


def _load_saved_spec(strategy_id: str) -> Any | None:
    """A saved StrategySpec with this id, or None (registry names come first)."""
    from showme.strategies.store import StrategyStore, UnknownStrategy
    try:
        return StrategyStore.fresh().get(strategy_id)
    except (UnknownStrategy, ValueError):
        return None
    except Exception:  # noqa: BLE001 - a broken store must not crash the function
        return None


@FunctionRegistry.register
class BTFWFunction(BaseFunction):
    code = "BTFW"
    name = "Walk-Forward Backtest"
    asset_classes = (AssetClass.EQUITY, AssetClass.CRYPTO, AssetClass.ETF, AssetClass.FX)
    category = "portfolio"
    description = ("Walk-forward a registered strategy over historical OHLCV: "
                   "fit per fold on train, report out-of-sample equity, Sharpe, "
                   "drawdown and the worst fold.")

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        if instrument is None:
            raise ValueError("BTFW requires instrument")
        try:
            cfg = _run_config(params)
        except _InputError as exc:
            return _input_error(instrument, str(exc), _requested_strategy(params))
        try:
            import asyncio
            result = await asyncio.wait_for(
                self._execute_inner(instrument, cfg),
                timeout=25.0,
            )
            if cfg.notes:
                result.warnings = [*cfg.notes, *result.warnings]
            return result
        except (asyncio.TimeoutError, TimeoutError) as exc:
            # A run that exceeded its budget is a named state, never the
            # no-run placeholder: the user asked for a live result.
            reason = (f"BTFW execution timed out after 25 s: "
                      f"{str(exc) or type(exc).__name__}. No metrics are reported; retry.")
            return _named_state(
                instrument, cfg.strategy, cfg.cash, status="run_timed_out", reason=reason,
                sources=["backtest_run_timed_out"], next_action="Retry BTFW with a shorter history or fewer walk steps.",
                metadata={"days": cfg.days, "fee_bps": cfg.fee_bps, "allow_short": cfg.allow_short,
                          "provider_errors": [reason]},
            )

    async def _execute_inner(
        self,
        instrument: Instrument,
        cfg: _RunConfig,
    ) -> FunctionResult:
        strategy_name = cfg.strategy
        if cfg.label_method is not None:
            # A label-driven run replaces the registry or saved strategy.
            strategy_name = f"label_{cfg.label_method}"
        days = cfg.days
        fee_bps = cfg.fee_bps
        allow_short = cfg.allow_short
        cash = cfg.cash
        sources = ["yfinance"]
        fetch_error = ""
        spec = None
        if cfg.label_method is None and strategy_name not in STRATEGY_REGISTRY:
            # Any saved StrategySpec can be validated out of sample, not only
            # the three built-in registry strategies.
            spec = _load_saved_spec(strategy_name)
            if spec is None:
                return FunctionResult(code=self.code, instrument=instrument, data={},
                                      warnings=[f"unknown strategy {strategy_name}",
                                                f"available: {list(STRATEGY_REGISTRY)}"])
        if not cfg.live:
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data=_walk_forward_template(instrument.symbol, strategy_name, cash),
                sources=["placeholder_no_backtest_run"],
                warnings=["No backtest was run — showing an illustrative "
                          "placeholder. Pass live=true to compute a real "
                          "out-of-sample result."],
                metadata={"days": days, "fee_bps": fee_bps, "allow_short": allow_short,
                          "live": False, "is_placeholder": True},
            )
        elif self.deps.yfinance:
            try:
                df = await self.deps.yfinance.fetch(DataRequest(
                    kind=DataKind.OHLCV, instrument=instrument,
                    start=datetime.now(timezone.utc) - timedelta(days=days),
                    interval=cfg.interval,
                ))
            except Exception as exc:
                fetch_error = f"{type(exc).__name__}: {exc}"
                df = pd.DataFrame()
        else:
            fetch_error = "no OHLCV provider configured"
            df = pd.DataFrame()
        if df.empty:
            # DATA POLICY: no synthetic history is ever substituted for market
            # data. The run is reported as unavailable, with no metrics.
            reason = (
                "Live OHLCV was unavailable for this symbol, so no walk-forward "
                "backtest was run. No synthetic history is substituted."
            )
            if fetch_error:
                reason += f" Provider error: {fetch_error}."
            return _provider_unavailable(
                instrument, strategy_name, cash, reason, days, fee_bps, allow_short,
            )
        walk_steps = cfg.walk_steps
        train_pct = cfg.train_pct
        walk_mode = cfg.walk_mode
        label_warnings: list[str] = []
        label_lag = 0
        try:
            strategy_fn = None
            if cfg.label_method is not None:
                strategy_fn, label_warnings, label_lag = _label_strategy(df, cfg)
            elif spec is not None:
                from showme.strategies.walkforward_spec import spec_strategy_fn
                strategy_fn = spec_strategy_fn(spec, df)
            wf = WalkForwardBacktest(
                df, strategy_name, n_splits=walk_steps, train_pct=train_pct,
                mode=walk_mode, initial_cash=cash, fee_bps=fee_bps,
                allow_short=allow_short, warmup=cfg.warmup,
                strategy_fn=strategy_fn, scheme=cfg.scheme,
                # Purge defaults to the label horizon for label-driven runs (purge = horizon).
                purge_len=(cfg.purge_bars if cfg.purge_bars is not None
                           else (cfg.label_horizon if cfg.label_method else None)),
                embargo_pct=cfg.embargo_pct,
            )
            res = wf.run()
        except ValueError as exc:
            reason = (f"walk-forward could not run on this history: "
                      f"{str(exc) or type(exc).__name__}. No metrics are reported.")
            return _named_state(
                instrument, strategy_name, cash, status="run_failed", reason=reason,
                sources=["backtest_run_failed"],
                next_action="Use a longer history or fewer walk steps, then run again.",
                metadata={"days": days, "fee_bps": fee_bps, "allow_short": allow_short},
            )

        eq = res.oos_equity_curve
        idx_strs = [str(i) for i in eq.index]
        step = max(1, len(eq) // 500)
        # BTFW#1: a headline OOS Sharpe from a few months of bars and a handful
        # of trades is noise (a 3-month history gave Sharpe 2.36 from 3 trades
        # with a -22 worst fold). Below the sample floor the headline is nulled
        # and the reason is stated; the curve and per-fold figures stay visible.
        summary = dict(res.summary)
        oos_bars = sum(int(f.test_bars or 0) for f in res.folds)
        fold_trades = [f.metrics.get("trades") for f in res.folds]
        oos_trades = (sum(int(t) for t in fold_trades if isinstance(t, (int, float)))
                      if any(isinstance(t, (int, float)) for t in fold_trades) else len(res.trades))
        sample_warnings: list[str] = []
        thin: list[str] = []
        if oos_bars < _MIN_OOS_BARS:
            thin.append(f"{oos_bars} out-of-sample bars (< {_MIN_OOS_BARS})")
        if oos_trades < _MIN_OOS_TRADES:
            thin.append(f"{oos_trades} trades (< {_MIN_OOS_TRADES})")
        summary["oos_bars"] = oos_bars
        summary["oos_trades"] = oos_trades
        summary["sample_sufficient"] = not thin
        if thin:
            for key in ("oos_sharpe", "oos_cagr"):
                if key in summary:
                    summary[key] = None
            sample_warnings.append(
                "Sample too small for a headline out-of-sample Sharpe/CAGR: " + "; ".join(thin)
                + ". Use a longer history (for example 1Y+) or more walk steps."
            )
        analytics = await _analytics_payload(
            self.deps, instrument, df, res, cfg, sample_ok=not thin,
        )
        data: dict[str, Any] = {
                "status": "ok",
                "symbol": instrument.symbol,
                "strategy": strategy_name,
                "walk_mode": walk_mode,
                "train_pct": train_pct,
                "walk_steps": res.summary["n_splits"],
                "window_days": days,
                "oos_equity_curve": [
                    {"ts": idx_strs[i], "equity": float(eq.iloc[i])}
                    for i in range(0, len(eq), step)
                ],
                # Back-compat alias for older consumers; same OOS series.
                "equity_curve": [
                    {"ts": idx_strs[i], "equity": float(eq.iloc[i])}
                    for i in range(0, len(eq), step)
                ],
                "per_step_metrics": [
                    {
                        "step": f.fold,
                        "train_start": f.train_start, "train_end": f.train_end,
                        "test_start": f.test_start, "test_end": f.test_end,
                        "train_bars": f.train_bars, "test_bars": f.test_bars,
                        "params": f.params,
                        "oos_return": f.oos_return,
                        "sharpe": f.metrics.get("sharpe"),
                        "cagr": f.metrics.get("cagr"),
                        "max_drawdown": f.metrics.get("max_drawdown"),
                        "trades": f.metrics.get("trades"),
                    }
                    for f in res.folds
                ],
                "final_equity": float(eq.iloc[-1]),
                "trades": res.trades[:_LEDGER_CAP],
                "summary": summary,
                "methodology": (
                    "Single-symbol walk-forward backtest. The history is cut into "
                    f"{res.summary['n_splits']} successive folds; in each fold the first "
                    f"{train_pct:.0%} of bars fits the strategy's parameters by grid search "
                    "and the remainder is evaluated out-of-sample with those parameters "
                    "frozen. A per-fold tripwire asserts the test slice starts strictly "
                    "after the last bar the fit could see. Reported metrics come from the "
                    "stitched out-of-sample equity curve only; the worst fold is reported "
                    "alongside so a single favourable fold cannot be quoted on its own. "
                    "Position size is a fraction of current equity and fees are charged on "
                    "the notional actually traded, so returns are scale-free."
                ),
                "field_dictionary": {
                    "oos_equity_curve": "Stitched out-of-sample equity: only test-slice bars contribute.",
                    "per_step_metrics": "Per-fold train/test boundaries, fitted parameters and local metrics.",
                    "summary.oos_sharpe": ("Annualized Sharpe of the stitched out-of-sample curve; null when "
                                           "the sample is below the floor (summary.sample_sufficient)."),
                    "summary.oos_bars": "Out-of-sample bars across all folds.",
                    "summary.oos_trades": "Out-of-sample trades across all folds.",
                    "summary.sample_sufficient": (f"True when there are at least {_MIN_OOS_BARS} out-of-sample "
                                                  f"bars and {_MIN_OOS_TRADES} trades."),
                    "summary.positive_steps_pct": "Fraction of folds with a positive out-of-sample return.",
                    "summary.worst_fold": "The weakest fold, always reported to prevent cherry-picking.",
                    "equity": "Account equity after marking the position on each bar, net of fees.",
                    "total_return": "Final equity divided by initial equity minus one.",
                    "max_drawdown": "Worst peak-to-trough equity decline.",
                    "trades": "Number of entry/exit trade events.",
                    "walk_steps": "Number of walk-forward folds actually run.",
                    "window_days": "Calendar days of history requested for this run.",
                },
        }
        # One Sharpe / CAGR per run: the headline summary reads the same
        # annualised, interval-aware measurement as the metrics block, not the
        # legacy fixed sqrt(252) figure computed inside the walk-forward loop.
        measured = analytics["metrics"]
        summary["oos_sharpe"] = measured.get("sharpe")
        summary["oos_cagr"] = measured.get("cagr")
        summary["oos_total_return"] = measured.get("total_return")
        summary["oos_max_drawdown"] = measured.get("max_drawdown")
        summary["oos_sortino"] = measured.get("sortino")
        summary["oos_calmar"] = measured.get("calmar")
        ppy = periods_per_year(cfg.interval, crypto=instrument.asset_class == AssetClass.CRYPTO)
        # Per-window OOS results: each fold's test slice measured on its own, so the
        # UI can chart the window-by-window history a single headline hides.
        data["oos_windows"] = oos_window_records(eq, res.folds, ppy)
        data["window_count"] = len(data["oos_windows"])
        data.update(analytics)
        data["label_method"] = cfg.label_method
        data["label_horizon"] = cfg.label_horizon if cfg.label_method else None
        data["label_entry"] = cfg.label_entry if cfg.label_method else None
        data["label_exit"] = cfg.label_exit if cfg.label_method else None
        # A label at bar t is only actionable from bar t + horizon (causal shift).
        data["signal_lag_bars"] = label_lag if cfg.label_method else None
        # Drift monitor: the incremental model run over the same bars. It is a
        # strategy-independent diagnostic of how predictable the price path is.
        data["drift"] = _drift_monitor(df)
        return FunctionResult(
            code=self.code, instrument=instrument,
            data=data,
            sources=sources,
            warnings=[*[f"labels: {w}" for w in label_warnings], *sample_warnings],
            metadata={"days": days, "fee_bps": fee_bps, "allow_short": allow_short,
                      "walk_steps": res.summary["n_splits"], "walk_mode": walk_mode,
                      "scheme": cfg.scheme, "in_sample": False, "synthetic_history": False},
        )


def _drift_monitor(df: pd.DataFrame) -> dict[str, Any]:
    """Incremental model and ADWIN drift events over the run's close series."""
    if "close" not in df.columns or df.empty:
        return {"status": "unavailable", "measured": False, "reason": "no close column in OHLCV"}
    last = df.index[-1]
    as_of = str(pd.Timestamp(last).date())
    try:
        return run_incremental(df["close"].astype(float), as_of=as_of)
    except Exception as exc:  # noqa: BLE001 - the monitor is a diagnostic; a failure is named
        return {"status": "unavailable", "measured": False,
                "reason": f"drift monitor failed: {type(exc).__name__}"}


def oos_window_records(eq: Any, folds: Any, ppy: float) -> list[dict[str, Any]]:
    """One record per walk-forward window, measured on that window's out-of-sample
    slice of the stitched OOS curve. Sharpe is annualised with ``ppy``; a window with
    too few bars reports null with the reason, never zero."""
    values = np.asarray(eq, dtype=float)
    total = values.size
    out: list[dict[str, Any]] = []
    offset = 0
    for f in folds:
        n_bars = int(f.test_bars or 0)
        # The stitched curve starts at the initial cash and gains one point per OOS
        # return. A fold of n bars is scored from its first bar, so it contributes
        # n - 1 returns: its equity path is the n points from where the previous
        # fold ended (values[offset]) to values[offset + n - 1].
        n_ret = max(n_bars - 1, 0)
        lo, hi = min(offset, total), min(offset + n_ret + 1, total)
        offset += n_ret
        base_rec: dict[str, Any] = {
            "window": int(f.fold) + 1,
            "test_start": f.test_start,
            "test_end": f.test_end,
            "test_bars": n_bars,
            "trades": f.metrics.get("trades"),
        }
        if hi - lo < 2:
            out.append({**base_rec, "measured": False, "oos_return": None, "sharpe": None,
                        "max_drawdown": None, "reason": "fewer than two out-of-sample bars in this window"})
            continue
        path = values[lo:hi]
        base = path[0]
        if not np.isfinite(path).all() or base <= 0:
            out.append({**base_rec, "measured": False, "oos_return": None, "sharpe": None,
                        "max_drawdown": None, "reason": "non-finite equity in this window"})
            continue
        rets = path[1:] / path[:-1] - 1.0
        sharpe = None
        if rets.size >= 5:
            sd = float(np.std(rets, ddof=1))
            if sd > 0 and math.isfinite(sd):
                sharpe = round(float(np.mean(rets)) / sd * math.sqrt(ppy), 4)
        running_peak = np.maximum.accumulate(path)
        max_dd = float(np.min(path / running_peak - 1.0))
        out.append({
            **base_rec,
            "measured": True,
            "oos_return": round(float(path[-1] / path[0] - 1.0), 6),
            "sharpe": sharpe,
            "max_drawdown": round(max_dd, 6),
            "reason": None if sharpe is not None else "Sharpe needs at least five bars with variance",
        })
    return out


def estimated_bars(days: int, interval: str, *, crypto: bool) -> int:
    """Bars a history of ``days`` calendar days holds at ``interval`` (an estimate;
    the exact count comes from the provider when a run is made)."""
    return max(0, int(round(float(days) * periods_per_year(interval, crypto=crypto) / 365.0)))


def window_preview(n_bars: int, *, walk_steps: int, train_pct: float, walk_mode: str = "anchored",
                   warmup: int = _WARMUP_DEFAULT) -> dict[str, Any]:
    """Fold boundaries a walk-forward run with these settings would use on ``n_bars``.

    The arithmetic mirrors WalkForwardBacktest's walk-forward fold layout (a test
    asserts the two agree), so the windows can be shown before any data is fetched.
    """
    if walk_steps < 2:
        return {"status": "input_error", "reason": "walk_steps must be at least 2", "folds": []}
    if not 0.1 <= train_pct <= 0.95:
        return {"status": "input_error", "reason": "train_pct must be between 0.1 and 0.95", "folds": []}
    if walk_mode not in ("anchored", "rolling"):
        return {"status": "input_error", "reason": "walk_mode must be 'anchored' or 'rolling'", "folds": []}
    usable = int(n_bars) - int(warmup)
    if usable < walk_steps * 4:
        return {"status": "insufficient_bars", "bars": int(n_bars), "warmup": int(warmup), "folds": [],
                "reason": f"{walk_steps} windows need at least {walk_steps * 4 + warmup} bars; got {n_bars}."}
    fold_len = usable // walk_steps
    folds: list[dict[str, Any]] = []
    for k in range(walk_steps):
        fold_lo = warmup + k * fold_len
        fold_hi = warmup + (k + 1) * fold_len if k < walk_steps - 1 else int(n_bars)
        n_train = max(2, int((fold_hi - fold_lo) * train_pct))
        train_lo = 0 if walk_mode == "anchored" else fold_lo
        train_hi = fold_lo + n_train
        test_lo, test_hi = train_hi, fold_hi
        if test_hi - test_lo < 2:
            continue
        folds.append({
            "window": k + 1,
            "train_lo": train_lo, "train_hi": train_hi,
            "test_lo": test_lo, "test_hi": test_hi,
            "train_bars": train_hi - train_lo,
            "test_bars": test_hi - test_lo,
        })
    return {"status": "ok", "bars": int(n_bars), "warmup": int(warmup), "walk_steps": walk_steps,
            "walk_mode": walk_mode, "train_pct": train_pct, "folds": folds}


def _curve_points(series: Any, ts_key: str, value_key: str) -> list[dict[str, Any]]:
    """Stride-sample a dated series to at most _CURVE_CAP points (first and last kept)."""
    n = len(series)
    if n == 0:
        return []
    step = max(1, n // _CURVE_CAP + (1 if n > _CURVE_CAP else 0))
    idx = list(range(0, n, step))
    if idx[-1] != n - 1:
        idx.append(n - 1)
    out = []
    for i in idx:
        v = series.iloc[i]
        out.append({ts_key: str(series.index[i]),
                    value_key: None if not np.isfinite(v) else round(float(v), 6)})
    return out


async def _analytics_payload(
    deps: Any, instrument: Instrument, df: pd.DataFrame, res: Any, cfg: _RunConfig,
    *, sample_ok: bool,
) -> dict[str, Any]:
    """Metrics, drawdown, monthly, rolling, benchmark and null baseline for a run.

    Every value is measured on the stitched OOS curve. A missing benchmark, a
    short sample or an absent exposure series is returned as null with the
    reason, never as zero.
    """
    eq = res.oos_equity_curve
    crypto = instrument.asset_class == AssetClass.CRYPTO
    ppy = periods_per_year(cfg.interval, crypto=crypto)
    closes = df["close"].astype(float).reindex(eq.index)
    mkt_returns = closes.pct_change().to_numpy()
    positions = None
    if res.oos_positions is not None:
        positions = res.oos_positions.reindex(eq.index).fillna(0.0).to_numpy(dtype=float)
    trade_rets = round_trip_returns(closes.to_numpy(), positions) if positions is not None else []
    notional = sum(float(t.get("notional") or 0.0) for t in res.trades)
    turnover = notional / cfg.cash if cfg.cash > 0 else None
    metrics = full_metrics(eq, periods_per_year_=ppy, trade_returns=trade_rets,
                           positions=positions, turnover=turnover)
    metrics["trade_basis"] = "price round trips, before fees"
    if not sample_ok:
        metrics["sharpe"] = None
        metrics["cagr"] = None
        metrics["calmar"] = None
        metrics["sample_note"] = "Headline ratios withheld: sample below the floor."

    basis_sharpe = (exposure_sharpe(mkt_returns, positions, periods_per_year_=ppy)
                    if positions is not None else None)
    if positions is not None:
        null = null_baseline(mkt_returns, positions, strategy_sharpe=basis_sharpe,
                             periods_per_year_=ppy)
    else:
        null = {"status": "unavailable", "reason": "no out-of-sample exposure series",
                "percentile": None, "p_value": None, "samples": 0, "runs": 200,
                "seed": None, "random_sharpes": []}

    bench_meta: dict[str, Any] = {"symbol": cfg.benchmark, "status": "unavailable",
                                  "reason": "benchmark disabled"}
    bench_close = None
    if cfg.benchmark not in ("", "NONE", "OFF") and deps.yfinance:
        try:
            bdf = await deps.yfinance.fetch(DataRequest(
                kind=DataKind.OHLCV, instrument=Instrument.equity(cfg.benchmark),
                start=datetime.now(timezone.utc) - timedelta(days=cfg.days),
                interval=cfg.interval,
            ))
            if bdf is not None and not bdf.empty and "close" in bdf.columns:
                bench_close = bdf["close"].astype(float)
                bench_meta = {"symbol": cfg.benchmark, "status": "ok"}
            else:
                bench_meta = {"symbol": cfg.benchmark, "status": "unavailable",
                              "reason": f"no {cfg.benchmark} bars returned"}
        except Exception as exc:  # noqa: BLE001 - a missing benchmark is a gap, not a failure
            bench_meta = {"symbol": cfg.benchmark, "status": "unavailable",
                          "reason": f"{cfg.benchmark} fetch failed: {type(exc).__name__}"}
    elif cfg.benchmark not in ("", "NONE", "OFF"):
        bench_meta["reason"] = "no OHLCV provider configured for the benchmark"
    bench_stats = benchmark_stats(eq, bench_close, periods_per_year_=ppy)
    # A failed fetch keeps its named reason; stats only add numbers in that case.
    bench = ({**bench_stats, **bench_meta} if bench_close is None
             else {**bench_meta, **bench_stats})
    rebased = rebased_benchmark(bench_close, eq)
    bench["rebased_equity"] = _curve_points(
        pd.Series([p["equity"] for p in rebased], index=[p["t"] for p in rebased],
                  dtype=float),
        "ts", "equity") if rebased else []

    dd = drawdown_series(eq)
    rolling = rolling_metrics(eq, window=cfg.rolling_window, periods_per_year_=ppy)
    return {
        "metrics": metrics,
        "drawdown_curve": _curve_points(dd, "ts", "drawdown"),
        "drawdown_episodes": drawdown_episodes(eq, top=5),
        "monthly_returns": monthly_returns(eq),
        "rolling": {**rolling, "points": rolling["points"][-_CURVE_CAP:]},
        "benchmark": bench,
        "null_baseline": null,
        "trade_ledger": {
            "rows": res.trades[:_LEDGER_CAP],
            "total": len(res.trades),
            "truncated": len(res.trades) > _LEDGER_CAP,
            "cap": _LEDGER_CAP,
        },
        "provenance": {
            "source": "OHLCV provider via yfinance adapter",
            "interval": cfg.interval,
            "bars": int(len(df)),
            "first_bar": str(df.index[0]) if len(df) else None,
            "last_bar": str(df.index[-1]) if len(df) else None,
            "as_of": datetime.now(timezone.utc).isoformat(),
            "oos_bars": int(sum(int(f.test_bars or 0) for f in res.folds)),
            "costs": {"fee_bps": cfg.fee_bps, "allow_short": cfg.allow_short},
            "scheme": cfg.scheme,
            "fill_model": "exposure of current equity; fees on traded notional",
        },
        "methodology_analytics": (
            "Metrics use the stitched out-of-sample curve. Trade statistics are price round "
            "trips before fees. The null baseline shifts the strategy's positions cyclically "
            "against the same market returns (seeded), keeping trade count, holding periods "
            "and exposure; the percentile is how often a random timing gets a lower Sharpe."
        ),
    }


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in {"1", "true", "yes", "on"}


def _input_error(instrument: Instrument, reason: str, strategy: str) -> FunctionResult:
    """A typed input that cannot be run: named, with no measured values."""
    data = _walk_forward_template(instrument.symbol, strategy, 10_000.0)
    data.update({"status": "input_error", "reason": reason, "is_placeholder": False,
                 "measured": False, "metrics": None,
                 "next_actions": ["Correct the named BTFW input and run again."]})
    return FunctionResult(
        code="BTFW",
        instrument=instrument,
        data=data,
        sources=["input_error"],
        warnings=[reason],
        metadata={"live": False, "is_placeholder": False, "synthetic_history": False},
    )


def _named_state(
    instrument: Instrument, strategy: str, cash: float, *, status: str, reason: str,
    sources: list[str], next_action: str, metadata: dict[str, Any],
) -> FunctionResult:
    """A live run that could not produce results: named status, no measured values.

    This is not the no-run placeholder (that exists only for an explicit
    live=false). It carries the reason and the next action and nothing else.
    """
    data = _walk_forward_template(instrument.symbol, strategy, cash)
    data.update({
        "status": status,
        "reason": reason,
        "measured": False,
        "is_placeholder": False,
        "metrics": None,
        "summary": {"strategy": strategy, "measured": False, "reason": reason,
                    "oos_sharpe": None, "oos_total_return": None,
                    "oos_max_drawdown": None, "trades": None},
        "next_actions": [next_action],
    })
    return FunctionResult(
        code="BTFW",
        instrument=instrument,
        data=data,
        sources=sources,
        warnings=[reason],
        metadata={**metadata, "live": True, "is_placeholder": False,
                  "synthetic_history": False, "provider_errors": [reason]},
    )


def _provider_unavailable(
    instrument: Instrument, strategy: str, cash: float, reason: str,
    days: int, fee_bps: float, allow_short: bool,
) -> FunctionResult:
    """Explicit no-data state: named status, no measured values."""
    return _named_state(
        instrument, strategy, cash, status="provider_unavailable", reason=reason,
        sources=["provider_unavailable"],
        next_action="Retry BTFW with live=true once OHLCV history for this symbol is reachable.",
        metadata={"days": days, "fee_bps": fee_bps, "allow_short": allow_short},
    )


def _walk_forward_template(symbol: str, strategy: str, cash: float) -> dict[str, Any]:
    """Empty payload returned when no backtest was actually run.

    No equity curve and no final equity are shipped: a drawn ramp would be
    an invented series (the old 1.0015^n template). Metrics are None and the
    payload is flagged on every level a consumer might read. The caller is
    told to re-run with live=true for a measured out-of-sample curve.
    """
    curve: list[dict[str, Any]] = []
    final_equity = None
    disclaimer = (
        "PLACEHOLDER — no backtest was run, so there is no equity curve and no "
        "metrics for this strategy or symbol. Re-run with live=true to compute a "
        "real out-of-sample result."
    )
    return {
        "status": "placeholder",
        "is_placeholder": True,
        "measured": False,
        "symbol": symbol,
        "strategy": strategy,
        "disclaimer": disclaimer,
        "metrics": {
            "is_placeholder": True,
            "sharpe": None,
            "total_return": None,
            "max_drawdown": None,
            "trades": None,
            "note": disclaimer,
        },
        "final_equity": final_equity,
        "trades": [],
        "equity_curve": curve,
        "oos_equity_curve": curve,
        "per_step_metrics": [],
        "summary": {
            "strategy": strategy,
            "is_placeholder": True,
            "measured": False,
            "oos_sharpe": None,
            "oos_total_return": None,
            "oos_max_drawdown": None,
            "positive_steps_pct": None,
            "trades": None,
            "source_mode": "placeholder_shape_only",
            "note": disclaimer,
        },
        "methodology": (
            "No backtest was run. No equity curve is shown and no metrics are reported; "
            "a curve is only produced by a live run on market data."
        ),
        "field_dictionary": {
            "is_placeholder": "True when no backtest was run; the payload carries no measured values.",
            "equity_curve": "Empty until a live (live=true) run completes on market data.",
        },
        "next_actions": [
            "Run BTFW with live=true to compute a real out-of-sample equity curve.",
        ],
    }
