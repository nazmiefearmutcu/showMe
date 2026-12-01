"""Run one walk-forward re-fit schedule and shape the result for the store.

A run calls the real BTFW function with live=true, so it fetches OHLCV through
the configured provider and measures every window out of sample. A run that
cannot be measured (provider down, too little history) is still recorded, with
its named status and reason and no metrics. Nothing is substituted or zero-filled.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any



def default_deps() -> Any:
    """FunctionDeps wired from the configured factory (yfinance is the OHLCV source)."""
    from showme.engine.core.base_function import FunctionDeps
    try:
        from showme.engine.services.function_factory import get_factory
        return FunctionDeps(yfinance=get_factory().adapter("yfinance"))
    except Exception:  # noqa: BLE001 - no factory means the run reports provider_unavailable
        return FunctionDeps()


def _summary_from(data: dict[str, Any]) -> dict[str, Any]:
    summary = data.get("summary") or {}
    provenance = data.get("provenance") or {}
    windows = data.get("oos_windows") or []
    return {
        "oos_sharpe": summary.get("oos_sharpe"),
        "oos_total_return": summary.get("oos_total_return"),
        "oos_max_drawdown": summary.get("oos_max_drawdown"),
        "sample_sufficient": summary.get("sample_sufficient"),
        "walk_steps": data.get("walk_steps"),
        "window_count": len(windows),
        "measured_windows": sum(1 for w in windows if w.get("measured")),
        "bars": provenance.get("bars"),
        "first_bar": provenance.get("first_bar"),
        "last_bar": provenance.get("last_bar"),
        "as_of": provenance.get("as_of"),
        "source": provenance.get("source") or "OHLCV provider",
    }


def _drift_from(data: dict[str, Any]) -> dict[str, Any]:
    drift = data.get("drift") or {}
    if drift.get("status") != "ok":
        return {"status": drift.get("status") or "unavailable", "reason": drift.get("reason"),
                "drift_count": None, "events": []}
    return {
        "status": "ok",
        "drift_count": drift.get("drift_count"),
        "last_drift_date": drift.get("last_drift_date"),
        "prequential_hit_rate": drift.get("prequential_hit_rate"),
        "momentum_baseline_hit_rate": drift.get("momentum_baseline_hit_rate"),
        "events": list(drift.get("drift_events") or [])[-50:],
        "as_of": drift.get("as_of"),
    }


async def run_schedule(record: dict[str, Any], *, deps: Any = None, now: datetime | None = None) -> dict[str, Any]:
    """Execute one schedule now. Always returns a run record (never raises for a data gap)."""
    from showme.engine.core.instrument import Instrument
    from showme.engine.functions.portfolio.btfw import BTFWFunction

    moment = now or datetime.now(timezone.utc)
    run_id = uuid.uuid4().hex
    params = {
        "strategy_id": record["strategy_id"],
        "window_length": record["window_length"],
        "walk_steps": record["walk_steps"],
        "train_pct": record["train_pct"],
        "walk_mode": record["walk_mode"],
        "commission_bps": record["commission_bps"],
        "interval": record.get("interval", "1d"),
        "benchmark": record.get("benchmark", "SPY"),
        "live": True,
    }
    fn = BTFWFunction(deps=deps if deps is not None else default_deps())
    try:
        result = await fn.execute(instrument=Instrument.equity(record["symbol"]), **params)
    except Exception as exc:  # noqa: BLE001 - a run failure is recorded, not raised to the scheduler
        return {
            "run_id": run_id,
            "ran_at": moment.isoformat(),
            "status": "run_failed",
            "reason": f"BTFW raised {type(exc).__name__}: {exc}",
            "params": params,
            "summary": None,
            "windows": [],
            "drift": {"status": "unavailable", "events": []},
        }
    data = dict(result.data or {})
    status = str(data.get("status") or "unknown")
    reason = data.get("reason") or (result.warnings[0] if result.warnings else None)
    windows = list(data.get("oos_windows") or [])
    return {
        "run_id": run_id,
        "ran_at": moment.isoformat(),
        "status": status,
        "reason": reason,
        "params": params,
        "summary": _summary_from(data) if status == "ok" else {
            "oos_sharpe": None, "oos_total_return": None, "oos_max_drawdown": None,
            "sample_sufficient": None, "walk_steps": None, "window_count": 0,
            "measured_windows": 0, "bars": None, "first_bar": None, "last_bar": None,
            "as_of": moment.isoformat(), "source": "OHLCV provider",
        },
        "windows": windows,
        "drift": _drift_from(data) if status == "ok" else {"status": "unavailable", "events": []},
    }
