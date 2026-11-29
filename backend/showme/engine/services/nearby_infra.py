"""Nearby infrastructure around a news location, from OpenStreetMap through the Overpass API.

Keyless. The lookup asks Overpass for airports, military sites, power plants and ports within a
radius of a point. Results are cached per geocode (coordinates rounded to about 1 km) and radius,
and requests are spaced out to respect the Overpass usage policy. Every answer names its source:
OpenStreetMap contributors (ODbL). Nothing is estimated; a failed lookup is ``provider_unavailable``
with the reason, never an empty list that could read as "nothing nearby".

Status values: ``ok`` (items within the radius), ``no_results`` (the lookup worked and found none),
``provider_unavailable`` (Overpass failed or timed out), ``invalid_location``, ``invalid_radius``,
``invalid_kinds``.
"""

from __future__ import annotations

import asyncio
import math
import time
from datetime import datetime, timezone
from typing import Any

import httpx

OVERPASS_URL = "https://overpass-api.de/api/interpreter"
USER_AGENT = "showMe-terminal/1.0 (desktop; nearby infrastructure lookup)"
ATTRIBUTION = "© OpenStreetMap contributors (ODbL), via Overpass API"
DEFAULT_RADIUS_KM = 150.0
MAX_RADIUS_KM = 300.0
KINDS: tuple[str, ...] = ("airport", "military", "power_plant", "port")
KIND_LABELS: dict[str, str] = {
    "airport": "Airport",
    "military": "Military site",
    "power_plant": "Power plant",
    "port": "Port",
}
EARTH_RADIUS_KM = 6371.0088
OVERPASS_TIMEOUT_S = 25.0
MIN_INTERVAL_S = 2.0
CACHE_TTL_S = 24 * 3600.0
CACHE_MAX = 256
GEOCODE_ROUND = 2  # decimal places in the cache key, about 1 km cells

_lock = asyncio.Lock()
_last_call = 0.0
_cache: dict[tuple[Any, ...], tuple[float, dict[str, Any]]] = {}


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in kilometres between two WGS84 points."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_KM * math.asin(min(1.0, math.sqrt(a)))


def _coord(value: Any, low: float, high: float) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(number) or number < low or number > high:
        return None
    return number


def parse_location(lat: Any, lon: Any) -> tuple[float, float] | None:
    """Validated (lat, lon) or None. Booleans, NaN and out-of-range values are rejected."""
    la = _coord(lat, -90.0, 90.0)
    lo = _coord(lon, -180.0, 180.0)
    if la is None or lo is None:
        return None
    return la, lo


def parse_radius(value: Any) -> float | None:
    if value in (None, ""):
        return DEFAULT_RADIUS_KM
    if isinstance(value, bool):
        return None
    try:
        radius = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(radius) or radius <= 0 or radius > MAX_RADIUS_KM:
        return None
    return radius


def parse_kinds(kinds: Any) -> tuple[list[str], bool]:
    """Return (kinds to search, valid). Empty or absent means every kind; unknown kinds are invalid."""
    if kinds in (None, "", []):
        return list(KINDS), True
    if isinstance(kinds, str):
        kinds = [kinds]
    if not isinstance(kinds, (list, tuple)):
        return [], False
    requested = [str(k).strip() for k in kinds if str(k).strip()]
    if not requested:
        return list(KINDS), True
    if any(k not in KINDS for k in requested):
        return [], False
    return list(dict.fromkeys(requested)), True


def build_query(lat: float, lon: float, radius_km: float, kinds: list[str]) -> str:
    """Overpass QL for the requested kinds within ``radius_km`` of the point."""
    around = f"(around:{int(round(radius_km * 1000))},{lat:.6f},{lon:.6f})"
    parts: list[str] = []
    if "airport" in kinds:
        parts.append(f'nwr{around}["aeroway"="aerodrome"];')
    if "military" in kinds:
        parts.append(f'nwr{around}["military"];')
        parts.append(f'nwr{around}["landuse"="military"];')
    if "power_plant" in kinds:
        parts.append(f'nwr{around}["power"="plant"];')
    if "port" in kinds:
        parts.append(f'nwr{around}["landuse"="port"];')
        parts.append(f'nwr{around}["harbour"];')
        parts.append(f'nwr{around}["industrial"="port"];')
    return f"[out:json][timeout:{int(OVERPASS_TIMEOUT_S)}];\n(\n" + "\n".join(parts) + "\n);\nout center tags 500;"


def classify(tags: dict[str, Any]) -> str | None:
    """Map OSM tags to one of KINDS, or None when the element is not infrastructure we list."""
    if tags.get("aeroway") == "aerodrome":
        return "airport"
    if tags.get("power") == "plant":
        return "power_plant"
    if tags.get("military") or tags.get("landuse") == "military":
        return "military"
    if tags.get("landuse") == "port" or tags.get("harbour") or tags.get("industrial") == "port":
        return "port"
    return None


def parse_elements(payload: Any, lat: float, lon: float, radius_km: float, kinds: list[str]) -> list[dict[str, Any]]:
    """Shape Overpass elements into items, nearest first. Elements without a position are skipped."""
    if not isinstance(payload, dict) or not isinstance(payload.get("elements"), list):
        raise ValueError("Overpass answer has no elements list")
    items: list[dict[str, Any]] = []
    seen: set[tuple[str, Any]] = set()
    for el in payload["elements"]:
        if not isinstance(el, dict):
            continue
        tags = el.get("tags") if isinstance(el.get("tags"), dict) else {}
        kind = classify(tags)
        if kind is None or kind not in kinds:
            continue
        center = el.get("center") if isinstance(el.get("center"), dict) else el
        la = _coord(center.get("lat"), -90.0, 90.0)
        lo = _coord(center.get("lon"), -180.0, 180.0)
        if la is None or lo is None:
            continue
        key = (str(el.get("type")), el.get("id"))
        if key in seen:
            continue
        seen.add(key)
        distance = haversine_km(lat, lon, la, lo)
        if distance > radius_km:
            continue
        name = str(tags.get("name") or tags.get("name:en") or "").strip()
        items.append({
            "kind": kind,
            "kind_label": KIND_LABELS[kind],
            "name": name or f"Unnamed {KIND_LABELS[kind].lower()}",
            "named": bool(name),
            "lat": la,
            "lon": lo,
            "distance_km": round(distance, 1),
            "osm_type": el.get("type"),
            "osm_id": el.get("id"),
        })
    items.sort(key=lambda h: (h["distance_km"], h["name"]))
    return items


def _cache_key(lat: float, lon: float, radius_km: float, kinds: list[str]) -> tuple[Any, ...]:
    return (round(lat, GEOCODE_ROUND), round(lon, GEOCODE_ROUND), round(radius_km, 1), tuple(sorted(kinds)))


def _cache_get(key: tuple[Any, ...], now: float) -> dict[str, Any] | None:
    hit = _cache.get(key)
    if hit and now - hit[0] < CACHE_TTL_S:
        return hit[1]
    return None


def _cache_put(key: tuple[Any, ...], now: float, value: dict[str, Any]) -> None:
    _cache[key] = (now, value)
    while len(_cache) > CACHE_MAX:
        _cache.pop(next(iter(_cache)))


def reset_cache() -> None:
    _cache.clear()


def _base(point: tuple[float, float] | None, radius: float | None, kinds: list[str]) -> dict[str, Any]:
    return {
        "center": {"lat": point[0], "lon": point[1]} if point else None,
        "radius_km": radius,
        "kinds_requested": kinds,
        "items": [],
        "counts": {},
        "kinds_missing": [],
        "source": "OpenStreetMap via Overpass API",
        "attribution": ATTRIBUTION,
        "as_of": None,
        "cached": False,
    }


def _iso_utc(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()


async def lookup(
    lat: Any,
    lon: Any,
    *,
    radius_km: Any = DEFAULT_RADIUS_KM,
    kinds: Any = None,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Overpass lookup around a point. Never raises; every failure is a named status."""
    global _last_call
    point = parse_location(lat, lon)
    radius = parse_radius(radius_km)
    wanted, kinds_ok = parse_kinds(kinds)
    base = _base(point, radius, wanted)
    if point is None:
        return {**base, "status": "invalid_location", "reason": "lat and lon must be finite numbers in range."}
    if radius is None:
        return {**base, "status": "invalid_radius",
                "reason": f"radius_km must be above 0 and at most {MAX_RADIUS_KM:g} km."}
    if not kinds_ok:
        return {**base, "status": "invalid_kinds",
                "reason": f"kinds must be one or more of: {', '.join(KINDS)}."}

    now = time.time()
    key = _cache_key(point[0], point[1], radius, wanted)
    cached = _cache_get(key, now)
    if cached is not None:
        return {**cached, "cached": True}

    query = build_query(point[0], point[1], radius, wanted)
    owns = client is None
    http = client or httpx.AsyncClient(timeout=httpx.Timeout(OVERPASS_TIMEOUT_S + 5, connect=8.0))
    try:
        async with _lock:
            wait = MIN_INTERVAL_S - (time.monotonic() - _last_call)
            if wait > 0:
                await asyncio.sleep(wait)
            _last_call = time.monotonic()
            try:
                resp = await http.post(
                    OVERPASS_URL,
                    content=("data=" + query).encode("utf-8"),
                    headers={
                        "User-Agent": USER_AGENT,
                        "Content-Type": "application/x-www-form-urlencoded",
                        "Accept": "application/json",
                    },
                )
            except httpx.HTTPError as exc:
                return {**base, "status": "provider_unavailable",
                        "reason": f"Overpass unreachable: {type(exc).__name__}"}
    finally:
        if owns:
            await http.aclose()

    if resp.status_code != 200:
        detail = "rate limited, try again later" if resp.status_code == 429 else f"HTTP {resp.status_code}"
        return {**base, "status": "provider_unavailable", "reason": f"Overpass answered {detail}."}
    try:
        payload = resp.json()
        items = parse_elements(payload, point[0], point[1], radius, wanted)
    except ValueError:
        return {**base, "status": "provider_unavailable", "reason": "Overpass returned an unreadable answer."}
    remark = payload.get("remark") if isinstance(payload, dict) else None
    if remark and "runtime error" in str(remark).lower():
        return {**base, "status": "provider_unavailable", "reason": f"Overpass stopped early: {str(remark)[:160]}"}

    counts: dict[str, int] = {}
    for item in items:
        counts[item["kind"]] = counts.get(item["kind"], 0) + 1
    status = "ok" if items else "no_results"
    reason = None
    if status == "no_results":
        labels = ", ".join(KIND_LABELS[k].lower() + "s" for k in wanted)
        reason = f"No {labels} in OpenStreetMap within {radius:g} km of this location."
    value = {
        **base,
        "status": status,
        "reason": reason,
        "items": items,
        "counts": counts,
        "kinds_missing": [k for k in wanted if not counts.get(k)],
        "as_of": _iso_utc(now),
    }
    _cache_put(key, now, value)
    return value
