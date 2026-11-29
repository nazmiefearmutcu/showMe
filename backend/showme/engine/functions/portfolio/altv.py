"""ALTV — Alternatives Analyser.

``analysis`` selects one of: ``startup`` (VC method, Berkus, scorecard, First
Chicago, risk-factor summation), ``private_funds`` (LP IRR, TVPI, DPI, RVPI),
``hedge_fund`` (gross vs net of management and performance fees with a
high-water mark) or ``real_estate`` (NOI, cap rate, DCF value, loan and
cash-on-cash). All inputs come from the user in ``payload``; nothing is fetched
and no missing input is defaulted silently.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any

from showme.analytical import alt as a
from showme.analytical.mna import InputError
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument

ANALYSES = ("startup", "private_funds", "hedge_fund", "real_estate")

_METHODOLOGY = (
    "ALTV runs alternatives analytics on user-entered inputs: startup valuation (VC method, "
    "Berkus, scorecard, First Chicago, risk-factor summation with a consensus range), private "
    "fund IRR and multiples from dated LP cash flows and NAV, hedge-fund gross versus net returns "
    "after fees, and direct real-estate NOI, cap rate, DCF and financing. Missing inputs are "
    "reported by name; no market value is substituted."
)

_RUNNERS = {
    "private_funds": a.private_capital,
    "hedge_fund": a.hedge_fund_fees,
    "real_estate": a.real_estate,
}


def _payload(params: dict[str, Any]) -> dict[str, Any]:
    raw = params.get("payload")
    if raw in (None, ""):
        return {}
    if isinstance(raw, dict):
        return raw
    try:
        parsed = json.loads(str(raw))
    except json.JSONDecodeError as exc:
        raise InputError(f"'payload' is not valid JSON: {exc.msg}.") from None
    if not isinstance(parsed, dict):
        raise InputError("'payload' must be a JSON object.")
    return parsed


@FunctionRegistry.register
class ALTVFunction(BaseFunction):
    code = "ALTV"
    name = "Alternatives Analyser"
    asset_classes = (AssetClass.FUND,)
    category = "portfolio"
    description = (
        "Alternatives analyser: startup valuation methods with consensus, private-fund IRR/TVPI/DPI/RVPI, "
        "hedge-fund gross vs net-of-fee statistics with fee drag, and real-estate NOI/cap rate/DCF/cash-on-cash."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        analysis = str(params.get("analysis") or "startup").strip().lower()
        if analysis not in ANALYSES:
            return self._error(analysis, instrument, f"analysis must be one of {', '.join(ANALYSES)}.")
        try:
            payload = _payload(params)
            if analysis == "startup":
                result = a.startup_consensus(payload)
            else:
                result = _RUNNERS[analysis](payload)
        except InputError as exc:
            return self._error(analysis, instrument, str(exc))
        except (ValueError, TypeError, ZeroDivisionError, KeyError) as exc:
            return self._error(analysis, instrument, f"invalid input: {exc or type(exc).__name__}")
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={
                "status": "ok",
                "analysis": analysis,
                "result": result,
                "as_of": datetime.now(timezone.utc).isoformat(),
                "methodology": _METHODOLOGY,
            },
            sources=["user_input"],
            metadata={"analysis": analysis, "data_mode": "modeled", "input_source": "user_input", "live": False},
        )

    def _error(self, analysis: str, instrument: Instrument | None, reason: str) -> FunctionResult:
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={"status": "input_error", "analysis": analysis, "reason": reason,
                  "as_of": datetime.now(timezone.utc).isoformat(), "methodology": _METHODOLOGY},
            sources=["user_input"],
            warnings=[reason],
            metadata={"analysis": analysis, "data_mode": "modeled", "input_source": "user_input", "live": False},
        )
