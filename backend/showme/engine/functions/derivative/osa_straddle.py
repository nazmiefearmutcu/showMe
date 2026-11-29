"""OSA ``straddle_sim`` view: an intraday short-ATM-straddle run on real bars and chain IV.

OSA's strategy analysis is unchanged. When the caller sets ``view=straddle_sim`` the
OSA handler delegates here. Inputs are read from the OSA seed: ``underlying``,
``straddle_expiry``, ``straddle_threshold``, ``straddle_slippage``,
``straddle_window_days``, ``risk_free`` and ``dividend_yield``. Missing or invalid
inputs are reported by name; bars and chain IV are never fabricated.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from showme.engine.core.base_function import FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.services import straddle_intraday as si

SOURCE_LABEL = "showMe intraday straddle simulator (model) on yfinance bars and chain IV"


def _pick(params: dict[str, Any], key: str) -> str | None:
    value = params.get(key)
    if value is None:
        return None
    return str(value)


async def straddle_sim_view(instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
    symbol = str(params.get("underlying") or params.get("symbol") or "").strip()
    threshold = params.get("straddle_threshold")
    slippage = params.get("straddle_slippage")
    window = params.get("straddle_window_days")
    parsed, errors = si.parse_straddle_query(
        symbol,
        _pick(params, "straddle_expiry"),
        None if threshold is None else str(threshold),
        None if slippage is None else str(slippage),
        None if window is None else str(window),
        None,
        None if params.get("risk_free") is None else str(params.get("risk_free")),
        None if params.get("dividend_yield") is None else str(params.get("dividend_yield")),
    )
    if not symbol:
        errors.insert(0, {"param": "underlying", "message": "Enter an underlying ticker for the straddle simulation."})
    if errors:
        data = {
            "status": "input_error",
            "view": "straddle_sim",
            "errors": errors,
            "as_of": datetime.now(UTC).isoformat(),
            "source": SOURCE_LABEL,
            "pnl": [],
            "trades": [],
            "summary": None,
            "missing": [e["param"] for e in errors],
            "warnings": [],
        }
        return FunctionResult(code="OSA", instrument=instrument, data=data,
                              metadata={"view": "straddle_sim", "live": False}, sources=[SOURCE_LABEL],
                              warnings=[e["message"] for e in errors])
    payload = await si.run_straddle(
        parsed["symbol"],
        expiry=parsed["expiry"],
        threshold=parsed["threshold"],
        slippage_pct=parsed["slippage_pct"],
        window_days=parsed["window_days"],
        as_of=parsed["as_of"],
        rate=parsed["rate"],
        dividend=parsed["dividend"],
    )
    data = {**payload, "view": "straddle_sim", "errors": [], "source": SOURCE_LABEL}
    warnings = [str(payload["reason"])] if payload.get("status") not in {"ok", None} and payload.get("reason") else []
    return FunctionResult(code="OSA", instrument=instrument, data=data,
                          metadata={"view": "straddle_sim", "live": payload.get("status") == "ok"},
                          sources=[SOURCE_LABEL], warnings=warnings)
