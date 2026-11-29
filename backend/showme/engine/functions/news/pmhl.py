"""PMHL - prediction markets linked to headlines.

The news pane sends the headlines it is showing. PMHL matches open binary markets from Polymarket
(real money) and Manifold (play money) to those headlines on shared distinctive words, and attaches
each market's probability history. Odds are market-implied, not a forecast of record. A source that
fails is named in ``sources``; a headline with no matching market gets no market, never a made-up one.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.services import prediction_markets as pm

LABEL = "Market-implied odds, not a forecast of record."


@FunctionRegistry.register
class PMHLFunction(BaseFunction):
    """PMHL - open prediction markets that share distinctive words with the headlines on screen."""

    code = "PMHL"
    name = "Prediction markets linked to headlines"
    category = "news"
    description = (
        "Open Polymarket (real money) and Manifold (play money) markets matched to headlines, with "
        "probability history. Market-implied odds, not a forecast."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        headlines = pm.clean_headlines(params.get("headlines"))
        as_of = datetime.now(timezone.utc).isoformat()
        if not headlines:
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    "status": "empty",
                    "reason": "No headlines to match. Open a news list with stories first.",
                    "markets": [],
                    "sources": [],
                    "label": LABEL,
                    "as_of": as_of,
                    "next_actions": ["Open a news list with stories to link prediction markets."],
                },
                sources=[],
                warnings=[],
                metadata={"live": False, "data_mode": "empty", "as_of": as_of},
            )

        linked = await pm.linked_markets(headlines)
        sources = linked.get("sources") or []
        live_sources = [s["id"] for s in sources if s.get("status") == "ok"]
        warnings = [f"{s['id']} unavailable: {s['reason']}" for s in sources if s.get("status") == "error" and s.get("reason")]
        status = linked["status"]
        data = {
            "status": status,
            "reason": linked.get("reason") if status == "provider_unavailable" else None,
            "headline_count": len(headlines),
            "markets": linked.get("markets") or [],
            "sources": sources,
            "label": LABEL,
            "as_of": as_of,
            "min_shared_terms": pm.MIN_SHARED_TERMS,
            "next_actions": [],
        }
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=data,
            sources=live_sources,
            warnings=warnings,
            metadata={
                "live": bool(live_sources),
                "data_mode": "delayed_reference" if live_sources else "unavailable",
                "as_of": as_of,
                "headline_count": len(headlines),
            },
        )
