"""VSLS - Vessel summary for the home dashboard.

Reads the local AIS store that the VSL pane fills and reports how many vessels were
seen recently, how many are moving and the speed summary, with the as-of time of the
newest fix. It never opens an AISStream connection: the store is read only when the
AISSTREAM_API_KEY is configured, and without the key the result names the missing key
and carries no vessel counts at all (null, never zero, never sampled).
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionDeps, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.maritime import aisstream
from showme.engine.services import maritime_model as mm
from showme.engine.services import maritime_store as store

FLEET_LIMIT = 2000

NOTE_STORE = (
    "Counts come from the local AIS store (positions received in the last "
    f"{store.RECENT_HOURS} hours). Open the Maritime pane to collect a fresh AISStream snapshot."
)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def summarize(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Pure summary of latest-position rows. Unknown speed stays null; it is never counted as zero."""
    sogs = [float(r["sog"]) for r in rows if r.get("sog") is not None]
    moving = sum(1 for s in sogs if mm.is_moving(s))
    anchored = len(sogs) - moving
    return {
        "vessels_loaded": len(rows),
        "moving": moving if sogs else None,
        "anchored": anchored if sogs else None,
        "speed_unknown": len(rows) - len(sogs),
        "avg_speed_kn": mm.average(sogs),
        "max_speed_kn": round(max(sogs), 2) if sogs else None,
        "as_of": max((r["ts"] for r in rows if r.get("ts")), default=None),
    }


@FunctionRegistry.register
class VSLSFunction(BaseFunction):
    code = "VSLS"
    name = "Vessel summary"
    category = "news"
    description = (
        "Vessel count and speed summary from the local AIS store, gated on the AISStream key; "
        "names the missing key and reports no counts without one."
    )

    def __init__(self, deps: FunctionDeps | None = None) -> None:
        super().__init__(deps)

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        now = _utc_now()
        key = aisstream.key_status()
        if key["status"] != "configured":
            return self._envelope(instrument, {
                "status": "key_missing",
                "reason": key["reason"],
                "env": key["env"],
                "vessels_loaded": None,
                "moving": None,
                "anchored": None,
                "speed_unknown": None,
                "avg_speed_kn": None,
                "max_speed_kn": None,
                "as_of": None,
                "window_hours": store.RECENT_HOURS,
                "sources": [{"id": "aisstream", "status": "key_missing", "reason": key["reason"]}],
                "notes": [],
                "next_actions": [f"Set {key['env']} to a free AISStream key to see vessel counts."],
            }, now=now)

        conn = store.connect(store.default_path())
        try:
            raw = store.latest_positions(conn, now=now, limit=FLEET_LIMIT + 1)
        finally:
            conn.close()
        truncated = len(raw) > FLEET_LIMIT
        rows = raw[:FLEET_LIMIT]
        summary = summarize(rows)
        status = "ok" if rows else "empty"
        notes = [NOTE_STORE]
        if truncated:
            notes.append(
                f"The store holds more than {FLEET_LIMIT} vessels; the counts above cover only the newest "
                f"{FLEET_LIMIT}."
            )
        return self._envelope(instrument, {
            "status": status,
            "reason": None,
            **summary,
            "truncated": truncated,
            "env": key["env"],
            "window_hours": store.RECENT_HOURS,
            "sources": [{"id": "local_store", "status": status, "count": len(rows)}],
            "notes": notes,
            "next_actions": [] if rows else ["Open the Maritime pane while AIS coverage is active."],
        }, now=now)

    def _envelope(self, instrument: Instrument | None, data: dict[str, Any], *, now: datetime) -> FunctionResult:
        payload = {"as_of_fetch": now.isoformat(), **data}
        names = [s["id"] for s in data.get("sources", []) if isinstance(s, dict) and s.get("id")]
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=payload,
            sources=names,
            metadata={
                "live": data.get("status") == "ok",
                "data_mode": {
                    "ok": "cached_snapshot",
                    "empty": "empty",
                    "key_missing": "not_configured",
                }.get(str(data.get("status")), "provider_unavailable"),
            },
        )


__all__ = ["VSLSFunction", "summarize"]
