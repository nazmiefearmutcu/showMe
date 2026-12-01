"""Alert fire feed and monitor sync.

* GET  /api/alerts/fires     the background AlertEngine (started by the server
  lifespan) appends every fire to the local fire log. The notification centre
  polls this route with the timestamp of the newest fire it has already shown,
  so each fire lands in the history once. Nothing here evaluates a rule.
* PUT  /api/alerts/monitors  the ALRT pane pushes the rules it wants checked in
  the background. Only rules the pane owns (source "pane") are replaced; rules
  added through the ALRT function are left alone.
"""

from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException, Query

from . import AppDeps

MAX_MONITOR_RULES = 200
_RULE_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")
DEFAULT_MONITOR_INTERVAL_SECONDS = 60
DEFAULT_MONITOR_COOLDOWN_SECONDS = 300
MIN_MONITOR_COOLDOWN_SECONDS = 60
MAX_MONITOR_COOLDOWN_SECONDS = 86_400


def _check_rule(raw: Any, seen: set[str], kept_ids: set[str]) -> tuple[dict[str, Any] | None, str | None, str | None]:
    """Validate one pane rule. Returns (rule, id, rejection reason)."""
    from showme.engine.services.alert_dsl import parse_condition, validate_interval

    if not isinstance(raw, dict):
        return None, None, "rule must be an object"
    rid = str(raw.get("id") or "")
    if not _RULE_ID_RE.fullmatch(rid):
        return None, rid or None, "id must be 1 to 80 letters, digits, dot, dash or underscore"
    if rid in seen:
        return None, rid, "duplicate id"
    if rid in kept_ids:
        return None, rid, "id is already used by another alert"
    parsed, why = parse_condition(str(raw.get("condition") or ""))
    if parsed is None:
        return None, rid, why
    raw_interval = raw.get("interval_seconds")
    interval, why = validate_interval(DEFAULT_MONITOR_INTERVAL_SECONDS if raw_interval is None else raw_interval)
    if why is not None or interval is None:
        return None, rid, why or "interval is missing"
    cooldown_raw = raw.get("cooldown_seconds", DEFAULT_MONITOR_COOLDOWN_SECONDS)
    if (
        isinstance(cooldown_raw, bool)
        or not isinstance(cooldown_raw, (int, float))
        or not MIN_MONITOR_COOLDOWN_SECONDS <= int(cooldown_raw) <= MAX_MONITOR_COOLDOWN_SECONDS
    ):
        return None, rid, f"cooldown must be {MIN_MONITOR_COOLDOWN_SECONDS} to {MAX_MONITOR_COOLDOWN_SECONDS} seconds"
    note = raw.get("note")
    return {
        "id": rid,
        "condition": str(raw.get("condition")).strip(),
        "interval_seconds": interval,
        "cooldown_seconds": int(cooldown_raw),
        "active": bool(raw.get("active", True)),
        "note": str(note).strip()[:200] if note else None,
    }, rid, None


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    @router.get("/api/alerts/fires")
    async def alert_fires(
        since: str | None = Query(None, max_length=40),
        limit: int = Query(50, ge=1, le=200),
    ) -> dict[str, Any]:
        from showme.engine.services.alert_engine import engine_status, fires_since

        fires = fires_since(since, limit)
        return {
            "fires": fires,
            "evaluator": engine_status(),
            "source": "local alert fire log (written by the background evaluator)",
        }

    @router.put("/api/alerts/monitors")
    async def sync_monitors(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """Replace the pane-owned monitor rules with the list the ALRT pane sends.

        Each accepted rule keeps its last-fired time, so a restart or a re-sync
        does not refire it inside its cooldown. Rejected rules come back with a
        reason; the rest are stored.
        """
        from showme.engine.functions.misc import alrt as alrt_mod
        from showme.engine.services.alert_engine import engine_status

        rules = (payload or {}).get("rules")
        if not isinstance(rules, list):
            raise HTTPException(status_code=400, detail="rules must be a list")
        if len(rules) > MAX_MONITOR_RULES:
            raise HTTPException(status_code=400, detail=f"at most {MAX_MONITOR_RULES} monitor rules")

        with alrt_mod._STORE_LOCK:
            alerts, warning = alrt_mod._load_alerts()
            if warning:
                raise HTTPException(
                    status_code=409,
                    detail="alerts.json is unreadable, so the monitor sync was refused to avoid overwriting it.",
                )
            previous = {a.id: a for a in alerts if a.source == "pane"}
            kept = [a for a in alerts if a.source != "pane"]
            kept_ids = {a.id for a in kept}
            seen: set[str] = set()
            accepted: list[dict[str, Any]] = []
            rejected: list[dict[str, Any]] = []
            for raw in rules:
                rule, rid, reason = _check_rule(raw, seen, kept_ids)
                if rule is None:
                    rejected.append({"id": rid, "reason": reason})
                    continue
                seen.add(rule["id"])
                accepted.append(rule)
            now = datetime.now(timezone.utc).isoformat()
            pane_alerts = []
            for rule in accepted:
                old = previous.get(rule["id"])
                pane_alerts.append(alrt_mod.Alert(
                    id=rule["id"],
                    condition=rule["condition"],
                    actions=["notify"],
                    cooldown_seconds=rule["cooldown_seconds"],
                    last_fired=old.last_fired if old else None,
                    created_at=old.created_at if old else now,
                    enabled=rule["active"],
                    note=rule["note"],
                    interval_seconds=rule["interval_seconds"],
                    source="pane",
                ))
            alrt_mod._save_alerts(kept + pane_alerts)

        status = engine_status()
        return {
            "synced": len(pane_alerts),
            "active": sum(1 for a in pane_alerts if a.enabled),
            "rejected": rejected,
            "armed": bool(status.get("running")),
            "evaluator": status,
            "as_of": now,
        }

    app.include_router(router)
