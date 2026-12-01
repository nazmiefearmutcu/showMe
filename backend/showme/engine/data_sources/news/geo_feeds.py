"""Geocoded feeds for the GEO map: GDELT GEO 2.0 PointData (keyless) and ACLED (optional key).

* GDELT GEO returns places with a document count. It is rate limited per IP, so calls are
  spaced and cached in-process. A failure raises ``GeoFeedError`` with the reason; the caller
  reports it as a warning and never substitutes sample points.
* ACLED needs a free myACLED account. The key and the account email come from the environment
  (``SHOWME_ACLED_KEY``, ``SHOWME_ACLED_EMAIL``). Without both, ``acled_status`` reports
  ``key_missing`` and no request is made.
"""

from __future__ import annotations

import asyncio
import os
from showme.secret_store import resolve_env
import time
from datetime import datetime
from typing import Any

import httpx

GDELT_GEO_URL = "https://api.gdeltproject.org/api/v2/geo/geo"
ACLED_READ_URL = "https://api.acleddata.com/acled/read"
GDELT_SPACING_S = 5.1
CACHE_TTL_S = 300.0
ACLED_LIMIT = 500


class GeoFeedError(Exception):
    """A geocoded feed could not answer. The message is shown to the user as the reason."""


_gate = asyncio.Lock()
_next_gdelt_call = 0.0
_cache: dict[tuple, tuple[float, Any]] = {}


def _cache_get(key: tuple) -> Any | None:
    hit = _cache.get(key)
    if hit and time.monotonic() - hit[0] < CACHE_TTL_S:
        return hit[1]
    return None


def _cache_put(key: tuple, value: Any) -> None:
    _cache[key] = (time.monotonic(), value)
    while len(_cache) > 64:
        _cache.pop(next(iter(_cache)))


def acled_credentials() -> tuple[str | None, str | None]:
    key = (resolve_env("SHOWME_ACLED_KEY") or "").strip() or None
    email = (os.environ.get("SHOWME_ACLED_EMAIL") or "").strip() or None
    return key, email


def acled_status() -> dict[str, Any]:
    key, email = acled_credentials()
    if key and email:
        return {"status": "configured", "reason": None}
    missing = [name for name, val in (("SHOWME_ACLED_KEY", key), ("SHOWME_ACLED_EMAIL", email)) if not val]
    return {
        "status": "key_missing",
        "reason": "ACLED is optional. Set " + " and ".join(missing) + " (free myACLED account) to add coded events.",
    }


async def fetch_gdelt_points(
    query: str,
    timespan: str,
    *,
    client: httpx.AsyncClient,
) -> dict[str, Any]:
    """Return the raw GeoJSON payload for a GDELT GEO PointData query."""
    global _next_gdelt_call
    key = ("gdelt_geo", query, timespan)
    cached = _cache_get(key)
    if cached is not None:
        return cached
    async with _gate:
        delay = _next_gdelt_call - time.monotonic()
        if delay > 0:
            await asyncio.sleep(delay)
        _next_gdelt_call = time.monotonic() + GDELT_SPACING_S
        params = {"query": query, "mode": "PointData", "format": "GeoJSON", "timespan": timespan}
        try:
            response = await client.get(GDELT_GEO_URL, params=params)
        except httpx.HTTPError as exc:
            raise GeoFeedError(f"GDELT GEO unreachable: {type(exc).__name__}") from exc
    if response.status_code == 429:
        raise GeoFeedError("GDELT GEO is rate limited (HTTP 429); retry later")
    if response.status_code >= 400:
        raise GeoFeedError(f"GDELT GEO returned HTTP {response.status_code}")
    try:
        payload = response.json()
    except ValueError as exc:
        raise GeoFeedError("GDELT GEO returned a non-JSON body") from exc
    if not isinstance(payload, dict):
        raise GeoFeedError("GDELT GEO returned an unexpected body")
    _cache_put(key, payload)
    return payload


async def fetch_acled(
    start: datetime,
    end: datetime,
    *,
    client: httpx.AsyncClient,
) -> dict[str, Any]:
    """Return the raw ACLED read payload for the window. Raises GeoFeedError when no key is set."""
    key, email = acled_credentials()
    if not key or not email:
        raise GeoFeedError(acled_status()["reason"] or "ACLED key missing")
    window = f"{start.date().isoformat()}|{end.date().isoformat()}"
    cache_key = ("acled", window)
    cached = _cache_get(cache_key)
    if cached is not None:
        return cached
    params = {
        "key": key,
        "email": email,
        "event_date": window,
        "event_date_where": "BETWEEN",
        "limit": ACLED_LIMIT,
    }
    try:
        response = await client.get(ACLED_READ_URL, params=params)
    except httpx.HTTPError as exc:
        raise GeoFeedError(f"ACLED unreachable: {type(exc).__name__}") from exc
    if response.status_code >= 400:
        raise GeoFeedError(f"ACLED returned HTTP {response.status_code}")
    try:
        payload = response.json()
    except ValueError as exc:
        raise GeoFeedError("ACLED returned a non-JSON body") from exc
    if not isinstance(payload, dict):
        raise GeoFeedError("ACLED returned an unexpected body")
    _cache_put(cache_key, payload)
    return payload


def reset_cache() -> None:
    """Drop cached feed payloads (tests and manual refresh)."""
    _cache.clear()


__all__ = [
    "GeoFeedError",
    "acled_credentials",
    "acled_status",
    "fetch_acled",
    "fetch_gdelt_points",
    "reset_cache",
]
