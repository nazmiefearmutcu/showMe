"""GTAI — Trade Policy Interventions: Global Trade Alert feed (free key ``GTA_API_KEY``).

Rows are interventions as GTA publishes them, filtered client-side by implementing country and
keyword. With no key the result is ``key_missing`` and no row is invented. Upstream failures are
``provider_unavailable`` with the reason.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.trade import gta

DEFAULT_DAYS = 90
MAX_DAYS = 365
ROW_LIMIT = 200


def _as_int(value: Any, default: int) -> int:
    try:
        return int(float(str(value)))
    except (TypeError, ValueError):
        return default


@FunctionRegistry.register
class GTAIFunction(BaseFunction):
    code = "GTAI"
    name = "Trade Policy Interventions"
    category = "trade"
    description = (
        "Global Trade Alert feed of tariff, subsidy and other trade-policy interventions, filtered by "
        "implementing country and keyword; needs a free GTA key and says so when it is missing."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        now = datetime.now(timezone.utc)
        days = max(1, min(_as_int(params.get("days"), DEFAULT_DAYS), MAX_DAYS))
        country = str(params.get("country") or "").strip().casefold()
        keyword = str(params.get("keyword") or "").strip().casefold()
        key_info = gta.key_status()
        if key_info["status"] != "configured":
            return self._result(instrument, now, {
                "status": "key_missing",
                "reason": key_info["reason"],
                "rows": [],
                "sources": [{"id": "global_trade_alert", "status": "key_missing", "reason": key_info["reason"]}],
                "notes": [],
                "next_actions": ["Create a free Global Trade Alert account and set GTA_API_KEY."],
            })
        try:
            rows = await gta.fetch_interventions(days=days, limit=ROW_LIMIT)
        except gta.GTAError as exc:
            return self._result(instrument, now, {
                "status": "provider_unavailable",
                "reason": str(exc),
                "rows": [],
                "sources": [{"id": "global_trade_alert", "status": "error", "reason": str(exc)}],
                "notes": [],
                "next_actions": ["Retry later; check the key in GTA_API_KEY if the reason names it."],
            })
        if country:
            rows = [r for r in rows if country in (r.get("country") or "").casefold()]
        if keyword:
            rows = [
                r for r in rows
                if keyword in " ".join(str(r.get(k) or "") for k in ("intervention_type", "sector")).casefold()
            ]
        return self._result(instrument, now, {
            "status": "ok" if rows else "empty",
            "reason": None,
            "rows": rows,
            "window_days": days,
            "filters": {"country": country or None, "keyword": keyword or None},
            "as_of": now.isoformat(),
            "sources": [{"id": "global_trade_alert", "status": "ok", "count": len(rows)}],
            "notes": [
                "Interventions are announcements from the Global Trade Alert database; a missing field is null.",
            ],
            "next_actions": [] if rows else ["Widen the window or clear the country and keyword filters."],
        })

    def _result(self, instrument: Instrument | None, now: datetime, data: dict[str, Any]) -> FunctionResult:
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={"as_of_fetch": now.isoformat(), **data},
            sources=["global_trade_alert"] if data.get("status") in ("ok", "empty") else [],
            metadata={
                "days": data.get("window_days"),
                "live": data.get("status") in ("ok", "empty"),
                "data_mode": {
                    "ok": "live",
                    "empty": "empty",
                    "key_missing": "not_configured",
                }.get(str(data.get("status")), "provider_unavailable"),
            },
        )
