"""OpenStreetMap Nominatim place search for the VSL ports view (keyless).

Nominatim policy: at most one request per second, identifying User-Agent, and results
cached. The result is a geocoded place, not a UN/LOCODE port catalogue; the handler says so.
"""

from __future__ import annotations

import asyncio
import time
from typing import Any

import httpx

NOMINATIM_URL = "https://nominatim.openstreetmap.org/search"
USER_AGENT = "showMe-terminal/1.0 (desktop; maritime port lookup)"
MIN_INTERVAL_S = 1.0
CACHE_TTL_S = 300.0
MAX_LIMIT = 40

_lock = asyncio.Lock()
_last_call = 0.0
_cache: dict[tuple[str, int], tuple[float, list[dict[str, Any]]]] = {}


class GeocodeError(Exception):
    """Nominatim could not answer. The message is shown as the reason."""


def _parse(rows: list[Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        try:
            lat = float(row["lat"])
            lon = float(row["lon"])
        except (KeyError, TypeError, ValueError):
            continue
        out.append(
            {
                "name": str(row.get("name") or row.get("display_name") or "").strip() or None,
                "display_name": row.get("display_name"),
                "lat": lat,
                "lon": lon,
                "class": row.get("class"),
                "type": row.get("type"),
                "importance": row.get("importance"),
            }
        )
    return out


async def search_places(query: str, *, limit: int = 10, client: httpx.AsyncClient | None = None) -> list[dict[str, Any]]:
    """Geocode ``query``. Raises GeocodeError on transport or HTTP failure."""
    global _last_call
    lim = max(1, min(int(limit), MAX_LIMIT))
    key = (query.strip().casefold(), lim)
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < CACHE_TTL_S:
        return hit[1]
    owns = client is None
    http = client or httpx.AsyncClient(timeout=httpx.Timeout(15.0, connect=8.0))
    try:
        async with _lock:
            wait = MIN_INTERVAL_S - (time.monotonic() - _last_call)
            if wait > 0:
                await asyncio.sleep(wait)
            _last_call = time.monotonic()
            try:
                resp = await http.get(
                    NOMINATIM_URL,
                    params={"q": query, "format": "jsonv2", "limit": lim},
                    headers={"User-Agent": USER_AGENT, "Accept-Language": "en"},
                )
            except httpx.HTTPError as exc:
                raise GeocodeError(f"Nominatim unreachable: {type(exc).__name__}") from exc
        if resp.status_code != 200:
            raise GeocodeError(f"Nominatim answered HTTP {resp.status_code}")
        try:
            payload = resp.json()
        except ValueError as exc:
            raise GeocodeError("Nominatim returned a non-JSON answer") from exc
        rows = _parse(payload if isinstance(payload, list) else [])
    finally:
        if owns:
            await http.aclose()
    _cache[key] = (time.monotonic(), rows)
    while len(_cache) > 128:
        _cache.pop(next(iter(_cache)))
    return rows
