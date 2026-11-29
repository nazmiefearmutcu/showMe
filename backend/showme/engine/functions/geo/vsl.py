"""VSL — Maritime: live vessel positions from AISStream, served from a local AIS store.

One handler, six views selected by ``view``:

* ``fleet``: one bounded AISStream session (cached 60 s) writes positions to the local store;
  the fleet is the latest position per vessel seen in the last two hours.
* ``lookup``: IMO and/or MMSI lookup against the store (repeat lookups cost nothing).
* ``area``: bounding-box search against the store; no extra connection.
* ``track``: locally recorded positions for one MMSI; history starts at the first fix kept.
* ``ports``: OpenStreetMap Nominatim place search (a geocoder, not a UN/LOCODE catalogue).
* ``routes``: vessels grouped by their self-reported AIS destination.

Without ``AISSTREAM_API_KEY`` no connection is made and no vessel is sampled: the result names
the missing key. Missing values are null, never zero.
"""

from __future__ import annotations

import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionDeps, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.maritime import aisstream, geocode
from showme.engine.services import maritime_model as mm
from showme.engine.services import maritime_store as store

VIEWS = ("fleet", "lookup", "area", "track", "ports", "routes")
SNAPSHOT_TTL_S = 60.0
DEFAULT_LISTEN_S = 20
MAX_LISTEN_S = 60
FLEET_LIMIT = 2000
TRACK_LIMIT = 500
ROUTE_LIMIT = 100
PORT_LIMIT = 15

_snapshot_cache: dict[str, Any] = {"at": 0.0, "key": None, "meta": None}

NOTE_UNIVERSAL = (
    "Positions are self-reported AIS messages from AISStream (terrestrial receivers, so coverage "
    "is best near coasts). Speed and heading are null when the transmitter does not send them. "
    "Destination is typed by the crew and is often stale."
)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _as_int(value: Any, default: int) -> int:
    try:
        return int(float(str(value)))
    except (TypeError, ValueError):
        return default


def _db_path() -> Path:
    return store.default_path()


def _age_min(ts: str | None, now: datetime) -> float | None:
    """Minutes between an AIS UTC timestamp and ``now``; None when absent or unreadable."""
    if not ts:
        return None
    try:
        seen = datetime.strptime(ts, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    except ValueError:
        return None
    return round((now - seen).total_seconds() / 60, 1)


def _vessel_public(row: dict[str, Any], now: datetime) -> dict[str, Any]:
    sog = row.get("sog")
    age_min = _age_min(row.get("ts"), now)
    return {
        "mmsi": row.get("mmsi"),
        "imo": row.get("imo"),
        "name": row.get("name"),
        "lat": row.get("lat"),
        "lon": row.get("lon"),
        "sog": sog,
        "cog": row.get("cog"),
        "heading": row.get("heading"),
        "speed_band": mm.speed_band(sog),
        "moving": mm.is_moving(sog),
        "destination": row.get("destination"),
        "ship_type": row.get("ship_type"),
        "last_ais_utc": row.get("ts"),
        "age_min": age_min,
        # When the static message (name, IMO, destination) was last stored, and how old that is.
        "static_updated": row.get("updated"),
        "static_age_min": _age_min(row.get("updated"), now),
    }


async def _snapshot(conn: Any, bbox: tuple[float, float, float, float] | None, seconds: int,
                    now: datetime) -> dict[str, Any]:
    """One bounded AISStream session, cached for SNAPSHOT_TTL_S per bounding box."""
    key_info = aisstream.key_status()
    if key_info["status"] != "configured":
        return {"status": "key_missing", "reason": key_info["reason"], "cached": False}
    cache_key = repr(bbox)
    if _snapshot_cache["key"] == cache_key and time.monotonic() - _snapshot_cache["at"] < SNAPSHOT_TTL_S:
        return {**_snapshot_cache["meta"], "cached": True}
    result = await aisstream.read_snapshot(aisstream.api_key() or "", bbox, seconds=seconds)
    written = store.write_snapshot(conn, result.positions, result.statics, now=now)
    if result.error and result.messages == 0:
        status, reason = "provider_unavailable", result.error
    elif result.error:
        status, reason = "partial", result.error
    else:
        status, reason = "ok", None
    meta = {
        "status": status,
        "reason": reason,
        "cached": False,
        "listen_seconds": seconds,
        "elapsed_s": result.elapsed_s,
        "messages": result.messages,
        "positions_written": written["positions"],
        "statics_written": written["statics"],
        "last_message_utc": max((p["ts"] for p in result.positions if p.get("ts")), default=None),
    }
    _snapshot_cache.update({"at": time.monotonic(), "key": cache_key, "meta": meta})
    return meta


@FunctionRegistry.register
class VSLFunction(BaseFunction):
    code = "VSL"
    name = "Maritime"
    category = "news"
    description = (
        "Live vessel positions from AISStream aggregated into a local store: fleet snapshot, IMO/MMSI "
        "lookup, bounding-box area search, per-vessel track, port place search and destination routes."
    )

    def __init__(self, deps: FunctionDeps | None = None) -> None:
        super().__init__(deps)

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        now = _utc_now()
        view = str(params.get("view") or "fleet").strip().lower()
        if view not in VIEWS:
            return self._envelope(instrument, view, {
                "status": "input_error",
                "reason": f"view must be one of {', '.join(VIEWS)} (got {view!r})",
            }, now=now)
        try:
            bbox = mm.parse_bbox(params.get("bbox"))
        except ValueError as exc:
            return self._envelope(instrument, view, {"status": "input_error", "reason": str(exc)}, now=now)
        listen = max(5, min(_as_int(params.get("listen_seconds"), DEFAULT_LISTEN_S), MAX_LISTEN_S))

        if view == "ports":
            return await self._ports(instrument, params, now)

        conn = store.connect(_db_path())
        try:
            if view == "fleet":
                data = await self._fleet(conn, bbox, listen, now)
            elif view == "lookup":
                data = await self._lookup_live(conn, params, now, listen)
            elif view == "area":
                data = self._area(conn, bbox, now)
            elif view == "track":
                data = self._track(conn, params)
            else:
                data = self._routes(conn, now)
        finally:
            conn.close()
        return self._envelope(instrument, view, data, now=now)

    async def _fleet(self, conn: Any, bbox: tuple[float, float, float, float] | None, listen: int,
                     now: datetime) -> dict[str, Any]:
        snap = await _snapshot(conn, bbox, listen, now)
        rows = store.latest_positions(conn, now=now, limit=FLEET_LIMIT)
        vessels = [_vessel_public(r, now) for r in rows]
        in_region = [v for v in vessels if mm.in_bbox(v["lat"], v["lon"], bbox)] if bbox else None
        known = [v for v in vessels if v["moving"] is not None]
        if vessels:
            status = "ok"
        elif snap["status"] == "key_missing":
            status = "key_missing"
        elif snap["status"] == "provider_unavailable":
            status = "provider_unavailable"
        else:
            status = "empty"
        return {
            "status": status,
            "reason": snap.get("reason") if status in ("key_missing", "provider_unavailable") else None,
            "snapshot": snap,
            "as_of": rows[0]["ts"] if rows else None,
            "vessels": vessels,
            "kpis": {
                "loaded": len(vessels),
                "in_region": len(in_region) if in_region is not None else None,
                "moving": sum(1 for v in known if v["moving"]),
                "moving_known": len(known),
                "avg_speed_kn": mm.average([v["sog"] for v in vessels if v["sog"] is not None]),
            },
            "bbox": list(bbox) if bbox else None,
            "sources": [
                {
                    "id": "aisstream",
                    "status": snap["status"],
                    "reason": snap.get("reason"),
                    "last_message_utc": snap.get("last_message_utc"),
                    "age_min": _age_min(snap.get("last_message_utc"), now),
                    "messages": snap.get("messages"),
                },
                {"id": "local_store", "status": "ok" if vessels else "empty", "count": len(vessels)},
            ],
            "notes": [NOTE_UNIVERSAL],
            "next_actions": [],
        }

    async def _lookup_live(self, conn: Any, params: dict[str, Any], now: datetime, listen: int) -> dict[str, Any]:
        """Answer from the store; when identifiers are still unseen and a key is set, run one bounded listen.

        Type 5 static messages arrive every few minutes per vessel, so a short global listen can miss a
        vessel. A miss stays ``not_found`` and the result states the listen window, it is never an error.
        """
        data = self._lookup(conn, params, now)
        if not data.get("not_found") or aisstream.key_status()["status"] != "configured":
            return data
        snap = await _snapshot(conn, None, listen, now)
        if snap["status"] in ("ok", "partial"):
            data = self._lookup(conn, params, now)
        elif snap["status"] == "provider_unavailable" and not data.get("vessels"):
            data["status"] = "provider_unavailable"
            data["reason"] = snap.get("reason")
        data["live_query"] = {
            "status": snap["status"],
            "reason": snap.get("reason"),
            "cached": snap.get("cached"),
            "listen_seconds": snap.get("listen_seconds"),
            "messages": snap.get("messages"),
            "statics_written": snap.get("statics_written"),
            "last_message_utc": snap.get("last_message_utc"),
        }
        data["sources"] = [
            *data.get("sources", []),
            {"id": "aisstream", "status": snap["status"], "reason": snap.get("reason"),
             "last_message_utc": snap.get("last_message_utc"),
             "age_min": _age_min(snap.get("last_message_utc"), now)},
        ]
        if data.get("not_found") and snap["status"] in ("ok", "partial"):
            data["notes"] = [
                *data.get("notes", []),
                f"Identifiers not seen in the {snap.get('listen_seconds') or listen}-second AIS listen are "
                "reported as not found; a vessel that transmits its static data rarely may need a retry.",
            ]
        return data

    def _lookup(self, conn: Any, params: dict[str, Any], now: datetime) -> dict[str, Any]:
        imos, bad_imo = mm.parse_id_list(params.get("imo"), kind="imo")
        mmsis, bad_mmsi = mm.parse_id_list(params.get("mmsi"), kind="mmsi")
        if not imos and not mmsis:
            return {"status": "needs_input", "reason": "Enter IMO numbers (7 digits) or MMSI numbers (9 digits)."}
        found_static = store.find_vessels(conn, imos=imos, mmsis=mmsis)
        rows = []
        for vessel in found_static:
            pos = store.latest_for_mmsi(conn, vessel["mmsi"]) or {}
            rows.append({**vessel, **{k: pos.get(k) for k in ("lat", "lon", "sog", "cog", "heading", "ts")}})
        found_imos = {str(v["imo"]) for v in found_static if v.get("imo")}
        found_mmsis = {str(v["mmsi"]) for v in found_static}
        not_found = [i for i in imos if i not in found_imos] + [m for m in mmsis if m not in found_mmsis]
        key_info = aisstream.key_status()
        if rows:
            status = "ok"
        elif key_info["status"] != "configured":
            status = "key_missing"
        else:
            status = "empty"
        return {
            "status": status,
            "reason": key_info["reason"] if status == "key_missing" else None,
            "vessels": [_vessel_public(r, now) for r in rows],
            "not_found": not_found,
            "rejected": bad_imo + bad_mmsi,
            "as_of": max((r["ts"] for r in rows if r.get("ts")), default=None),
            "sources": [{"id": "local_store", "status": "ok" if rows else "empty", "count": len(rows)}],
            "notes": ["Static data (name, IMO, destination) comes from AIS message type 5 and is cached locally."],
            "next_actions": [],
        }

    def _area(self, conn: Any, bbox: tuple[float, float, float, float] | None, now: datetime) -> dict[str, Any]:
        if bbox is None:
            return {"status": "needs_input", "reason": "Enter a bounding box: lat_min,lon_min,lat_max,lon_max."}
        rows = [r for r in store.latest_positions(conn, now=now, limit=FLEET_LIMIT)
                if mm.in_bbox(r["lat"], r["lon"], bbox)]
        status = "ok" if rows else "empty"
        return {
            "status": status,
            "vessels": [_vessel_public(r, now) for r in rows],
            "total": len(rows),
            "bbox": list(bbox),
            "window_hours": store.RECENT_HOURS,
            "as_of": max((r["ts"] for r in rows), default=None),
            "sources": [{"id": "local_store", "status": status, "count": len(rows)}],
            "notes": [
                f"Searches the local AIS store (last {store.RECENT_HOURS} hours). Run the fleet view to "
                "receive a fresh snapshot for this area.",
            ],
            "next_actions": [],
        }

    def _track(self, conn: Any, params: dict[str, Any]) -> dict[str, Any]:
        mmsis, bad = mm.parse_id_list(params.get("mmsi"), kind="mmsi", limit=1)
        if not mmsis:
            return {"status": "needs_input", "reason": "Enter one MMSI (9 digits) to draw its track."}
        mmsi = int(mmsis[0])
        points = store.track(conn, mmsi, limit=TRACK_LIMIT)
        first = store.first_recorded_ts(conn, mmsi)
        return {
            "status": "ok" if points else "empty",
            "mmsi": mmsi,
            "points": [
                {"ts": p["ts"], "lat": p["lat"], "lon": p["lon"], "sog": p["sog"], "cog": p["cog"],
                 "heading": p["heading"], "speed_band": mm.speed_band(p["sog"])}
                for p in points
            ],
            "history_starts": first,
            "as_of": points[-1]["ts"] if points else None,
            "rejected": bad,
            "sources": [{"id": "local_store", "status": "ok" if points else "empty", "count": len(points)}],
            "notes": [
                "History starts at the first position this app recorded; archived AIS history is not free.",
            ],
            "next_actions": [] if points else ["Run the fleet view while the vessel is in coverage."],
        }

    async def _ports(self, instrument: Instrument | None, params: dict[str, Any], now: datetime) -> FunctionResult:
        query = str(params.get("query") or "").strip()
        if not query:
            return self._envelope(instrument, "ports", {
                "status": "needs_input", "reason": "Enter a port or place name, for example Rotterdam.",
            }, now=now)
        try:
            rows = await geocode.search_places(f"{query} port", limit=PORT_LIMIT)
        except geocode.GeocodeError as exc:
            return self._envelope(instrument, "ports", {
                "status": "provider_unavailable",
                "reason": str(exc),
                "ports": [],
                "sources": [{"id": "openstreetmap_nominatim", "status": "error", "reason": str(exc)}],
                "notes": [],
                "next_actions": ["Nominatim allows about one request per second; retry shortly."],
            }, now=now)
        return self._envelope(instrument, "ports", {
            "status": "ok" if rows else "empty",
            "ports": rows,
            "as_of": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "sources": [{"id": "openstreetmap_nominatim", "status": "ok", "count": len(rows)}],
            "notes": [
                "Places are geocoded from OpenStreetMap. This is not a UN/LOCODE port catalogue: "
                "results can be a town, a waterway or a harbour, so check the class and type fields.",
            ],
            "next_actions": [],
        }, now=now)

    def _routes(self, conn: Any, now: datetime) -> dict[str, Any]:
        rows = store.latest_positions(conn, now=now, limit=FLEET_LIMIT)
        groups: dict[str, dict[str, Any]] = {}
        for r in rows:
            dest = (r.get("destination") or "").strip()
            if not dest:
                continue
            g = groups.setdefault(dest, {"destination": dest, "vessels": 0, "moving": 0, "sogs": []})
            g["vessels"] += 1
            if mm.is_moving(r.get("sog")):
                g["moving"] += 1
            if r.get("sog") is not None:
                g["sogs"].append(r["sog"])
        ordered = sorted(groups.values(), key=lambda g: (-g["vessels"], g["destination"]))[:ROUTE_LIMIT]
        out = [
            {
                "destination": g["destination"],
                "vessels": g["vessels"],
                "moving": g["moving"],
                "avg_speed_kn": mm.average(g["sogs"]),
                "progress": None,
            }
            for g in ordered
        ]
        return {
            "status": "ok" if out else "empty",
            "routes": out,
            "as_of": rows[0]["ts"] if rows else None,
            "sources": [{"id": "local_store", "status": "ok" if out else "empty", "count": len(out)}],
            "notes": [
                "Destinations are self-reported in AIS and often stale. Origin is not in the feed, so "
                "route progress is null rather than estimated.",
            ],
            "next_actions": [],
        }

    def _envelope(
        self, instrument: Instrument | None, view: str, data: dict[str, Any], *, now: datetime,
    ) -> FunctionResult:
        payload = {"view": view, "as_of_fetch": now.isoformat(), **data}
        names = [s["id"] for s in data.get("sources", []) if isinstance(s, dict) and s.get("id")]
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=payload,
            sources=names,
            metadata={
                "view": view,
                "live": data.get("status") == "ok",
                "data_mode": {
                    "ok": "live",
                    "empty": "empty",
                    "key_missing": "not_configured",
                    "input_error": "unavailable",
                }.get(str(data.get("status")), "provider_unavailable"),
            },
        )
