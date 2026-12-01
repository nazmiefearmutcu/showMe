"""GTAI - Trade Policy Interventions.

Two sources, chosen by the ``source`` parameter:

* ``gta`` (default): Global Trade Alert interventions (free key GTA_API_KEY). Rows are filtered
  client-side by implementing country, keyword and product sector. With no key the result is
  ``key_missing`` and no row is invented. Upstream failures are ``provider_unavailable``.
* ``wits``: keyless World Bank WITS MFN tariff indicators for one reporter ISO3 code and year. Each
  row is one partner tariff; ``sector`` is the HS 2-digit chapter the tariff applies to (``all``
  when none is given). A missing tariff is a gap (null), never zero.
"""

from __future__ import annotations

import re
from datetime import UTC, datetime
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.macro import wits_adapter as wits
from showme.engine.data_sources.trade import gta

DEFAULT_DAYS = 90
MAX_DAYS = 365
ROW_LIMIT = 200
SOURCES = ("gta", "wits")
_ISO3 = re.compile(r"^[A-Z]{3}$")
_HS_CHAPTER = re.compile(r"^\d{1,2}$")


def _as_int(value: Any, default: int) -> int:
    try:
        return int(float(str(value)))
    except (TypeError, ValueError):
        return default


def _normalise_sector(value: Any) -> tuple[str | None, str | None]:
    """Return (sector, error). Sector is "all" or a 2-digit HS chapter."""
    text = str(value or "").strip()
    if not text or text.lower() == "all":
        return "all", None
    if _HS_CHAPTER.match(text) and 1 <= int(text) <= 99:
        return text.zfill(2), None
    return None, f"Sector must be all or a 2-digit HS chapter, got '{value}'."


@FunctionRegistry.register
class GTAIFunction(BaseFunction):
    code = "GTAI"
    name = "Trade Policy Interventions"
    category = "trade"
    description = (
        "Trade-policy interventions from Global Trade Alert (free GTA key) or keyless World Bank WITS MFN tariffs, "
        "filtered by country, keyword and product sector; names a missing key and never invents a row."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        now = datetime.now(UTC)
        source = str(params.get("source") or "gta").strip().lower()
        if source not in SOURCES:
            return self._result(instrument, now, _input_error(f"Source must be gta or wits, got '{source}'.", source))
        sector, sector_error = _normalise_sector(params.get("sector"))
        if sector_error or sector is None:
            return self._result(instrument, now, _input_error(sector_error or "Invalid sector.", source))
        if source == "wits":
            return self._result(instrument, now, await _wits_feed(params, sector))
        return self._result(instrument, now, await _gta_feed(params, sector))

    def _result(self, instrument: Instrument | None, now: datetime, data: dict[str, Any]) -> FunctionResult:
        status = str(data.get("status"))
        live = status in ("ok", "empty")
        source_id = "wits_tariffs" if data.get("source") == "wits" else "global_trade_alert"
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={"as_of_fetch": now.isoformat(), **data},
            sources=[source_id] if live else [],
            metadata={
                "days": data.get("window_days"),
                "live": live,
                "data_mode": {
                    "ok": "live",
                    "empty": "empty",
                    "key_missing": "not_configured",
                    "input_error": "input_error",
                }.get(status, "provider_unavailable"),
            },
        )


def _input_error(reason: str, source: str) -> dict[str, Any]:
    return {
        "status": "input_error",
        "reason": reason,
        "source": source,
        "rows": [],
        "sources": [],
        "notes": [],
        "next_actions": ["Correct the highlighted input and run the feed again."],
    }


async def _gta_feed(params: dict[str, Any], sector: str) -> dict[str, Any]:
    days = max(1, min(_as_int(params.get("days"), DEFAULT_DAYS), MAX_DAYS))
    country = str(params.get("country") or "").strip().casefold()
    keyword = str(params.get("keyword") or "").strip().casefold()
    sector_filter = "" if sector == "all" else sector.casefold()
    key_info = gta.key_status()
    base: dict[str, Any] = {"source": "gta", "sector_filter": sector_filter or None}
    if key_info["status"] != "configured":
        return {
            **base,
            "status": "key_missing",
            "reason": key_info["reason"],
            "rows": [],
            "sources": [{"id": "global_trade_alert", "status": "key_missing", "reason": key_info["reason"]}],
            "notes": [],
            "next_actions": ["Create a free Global Trade Alert account and set GTA_API_KEY."],
        }
    try:
        rows = await gta.fetch_interventions(days=days, limit=ROW_LIMIT)
    except gta.GTAError as exc:
        return {
            **base,
            "status": "provider_unavailable",
            "reason": str(exc),
            "rows": [],
            "sources": [{"id": "global_trade_alert", "status": "error", "reason": str(exc)}],
            "notes": [],
            "next_actions": ["Retry later; check the key in GTA_API_KEY if the reason names it."],
        }
    if country:
        rows = [r for r in rows if country in (r.get("country") or "").casefold()]
    if keyword:
        rows = [
            r for r in rows
            if keyword in " ".join(str(r.get(k) or "") for k in ("intervention_type", "sector")).casefold()
        ]
    if sector_filter:
        rows = [r for r in rows if sector_filter in (r.get("sector") or "").casefold()]
    return {
        **base,
        "status": "ok" if rows else "empty",
        "reason": None,
        "rows": rows,
        "window_days": days,
        "filters": {"country": country or None, "keyword": keyword or None, "sector": sector_filter or None},
        "as_of": datetime.now(UTC).isoformat(),
        "sources": [{"id": "global_trade_alert", "status": "ok", "count": len(rows)}],
        "notes": ["Interventions are announcements from the Global Trade Alert database; a missing field is null."],
        "next_actions": [] if rows else ["Widen the window or clear the country, keyword and sector filters."],
    }


async def _wits_feed(params: dict[str, Any], sector: str) -> dict[str, Any]:
    reporter = str(params.get("country") or "").strip().upper()
    year_value = _as_int(params.get("year"), 0)
    base: dict[str, Any] = {"source": "wits", "window_days": None, "sector_filter": None if sector == "all" else sector}
    if not _ISO3.match(reporter):
        reason = "WITS needs the reporter as an ISO3 code in the Country field (for example USA or DEU)."
        return {
            **base,
            "status": "input_error",
            "reason": reason,
            "rows": [],
            "sources": [],
            "notes": [],
            "next_actions": ["Enter an ISO3 reporter code."],
        }
    year = year_value or (datetime.now(UTC).year - 2)
    try:
        tariffs = await wits.fetch_tariffs(reporter, year, "all", sector)
    except wits.WitsError as exc:
        return {
            **base,
            "status": "provider_unavailable",
            "reason": str(exc),
            "rows": [],
            "sources": [{"id": "wits_tariffs", "status": "error", "reason": str(exc)}],
            "notes": [],
            "next_actions": ["Retry later; WITS is a public service and may be slow."],
        }
    rows = [
        {
            "date_announced": None,
            "country": reporter,
            "affected": row.get("partner"),
            "intervention_type": "MFN tariff (simple average, %)",
            "sector": None if sector == "all" else sector,
            "status": "in force",
            "source_url": None,
            "tariff_pct": row.get("value"),
            "year": year,
            "id": None,
        }
        for row in tariffs
    ]
    return {
        **base,
        "status": "ok" if rows else "empty",
        "reason": None,
        "rows": rows,
        "filters": {"country": reporter, "keyword": None, "sector": None if sector == "all" else sector, "year": year},
        "as_of": datetime.now(UTC).isoformat(),
        "sources": [{"id": "wits_tariffs", "status": "ok", "count": len(rows)}],
        "notes": ["WITS MFN simple-average tariff rates by partner. A missing partner has no row; it is not zero."],
        "next_actions": [] if rows else ["Try another year or reporter; WITS may not publish that year yet."],
    }
