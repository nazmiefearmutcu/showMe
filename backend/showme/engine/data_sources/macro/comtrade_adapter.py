"""UN Comtrade public preview client (keyless) with a 7-day disk cache.

Endpoints used:
    GET https://comtradeapi.un.org/public/v1/preview/C/A/HS
        reporterCode, period, flowCode (X, M or X,M), cmdCode (TOTAL, a 2-digit
        HS chapter or AG2), optional partnerCode. Omitting partnerCode returns
        every partner (world = 0) in one call. The preview endpoint is limited
        to 500 rows per call and rate-limits bursts (HTTP 429), so calls run
        one at a time with a short gap and one retry.
    GET https://comtradeapi.un.org/files/v1/app/reference/partnerAreas.json
    GET https://comtradeapi.un.org/files/v1/app/reference/HS.json
        Reference names and ISO codes (keyless static files).

Only successful, non-empty responses are cached, so a rate-limited or empty
answer is retried on the next request instead of sticking for a week.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import time
from pathlib import Path
from typing import Any

import httpx

from showme.app_paths import runtime_path

PREVIEW_URL = "https://comtradeapi.un.org/public/v1/preview/C/A/HS"
PARTNER_AREAS_URL = "https://comtradeapi.un.org/files/v1/app/reference/partnerAreas.json"
HS_REFERENCE_URL = "https://comtradeapi.un.org/files/v1/app/reference/HS.json"
CACHE_TTL_S = 7 * 24 * 3600
REFERENCE_TTL_S = CACHE_TTL_S
# Preview calls are rate-limited; the gap keeps a three-call panel under the burst limit.
MIN_GAP_S = 1.5
RETRY_WAIT_S = 3.5
TIMEOUT_S = 20.0
USER_AGENT = "showme-terminal/1.0"

_last_call_at = 0.0


def cache_dir() -> Path:
    """Directory of cached responses (under the app runtime folder)."""
    return runtime_path("comtrade_cache.json").parent


def _cache_file(url: str, params: dict[str, Any]) -> Path:
    key = json.dumps({"url": url, "params": sorted(params.items())}, sort_keys=True, default=str)
    digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]
    return cache_dir() / f"comtrade-{digest}.json"


def _cache_load(url: str, params: dict[str, Any], ttl: int) -> dict[str, Any] | None:
    try:
        path = _cache_file(url, params)
        if not path.exists():
            return None
        stored = json.loads(path.read_text(encoding="utf-8"))
        if time.time() - float(stored.get("ts", 0)) < ttl:
            return stored.get("payload")
    except Exception:  # noqa: BLE001 - a corrupt cache entry is a miss, never an error
        return None
    return None


def _cache_save(url: str, params: dict[str, Any], payload: dict[str, Any]) -> None:
    try:
        path = _cache_file(url, params)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"ts": int(time.time()), "payload": payload}), encoding="utf-8")
    except Exception:  # noqa: BLE001 - a read-only disk must not break the panel
        return


async def _http_get_json(url: str, params: dict[str, Any]) -> tuple[Any | None, str | None]:
    """One paced GET with a single retry on HTTP 429. Returns (json, error)."""
    global _last_call_at
    error: str | None = None
    for attempt in range(2):
        wait = MIN_GAP_S - (time.monotonic() - _last_call_at)
        if wait > 0:
            await asyncio.sleep(wait)
        _last_call_at = time.monotonic()
        try:
            async with httpx.AsyncClient(timeout=TIMEOUT_S, headers={"User-Agent": USER_AGENT}) as client:
                response = await client.get(url, params=params)
        except httpx.HTTPError as exc:
            return None, f"comtrade unreachable: {type(exc).__name__}"
        if response.status_code == 429:
            error = "comtrade rate limited (HTTP 429)"
            if attempt == 0:
                await asyncio.sleep(RETRY_WAIT_S)
                continue
            return None, error
        if response.status_code != 200:
            return None, f"comtrade HTTP {response.status_code}"
        try:
            return response.json(), None
        except ValueError:
            return None, "comtrade returned a non-JSON body"
    return None, error


async def get_cached_json(url: str, params: dict[str, Any], *, ttl: int, is_usable) -> tuple[Any | None, str | None, bool]:
    """Return (payload, error, from_cache). Only payloads accepted by ``is_usable`` are stored."""
    cached = _cache_load(url, params, ttl)
    if cached is not None:
        return cached, None, True
    payload, error = await _http_get_json(url, params)
    if error is None and payload is not None and is_usable(payload):
        _cache_save(url, params, payload)
    return payload, error, False


def _preview_usable(payload: Any) -> bool:
    return isinstance(payload, dict) and not payload.get("error") and bool(payload.get("data"))


async def preview_rows(
    reporter_code: int,
    period: int,
    flow_codes: str,
    cmd_code: str,
    partner_code: int | None = None,
) -> tuple[list[dict[str, Any]], str | None, bool]:
    """Annual HS trade rows for one reporter (all partners unless ``partner_code`` is given).

    Returns (rows, error, from_cache).
    """
    params: dict[str, Any] = {
        "reporterCode": reporter_code,
        "period": period,
        "flowCode": flow_codes,
        "cmdCode": cmd_code,
    }
    if partner_code is not None:
        params["partnerCode"] = partner_code
    payload, error, from_cache = await get_cached_json(PREVIEW_URL, params, ttl=CACHE_TTL_S, is_usable=_preview_usable)
    if error is not None:
        return [], error, False
    if not isinstance(payload, dict):
        return [], "comtrade returned an unexpected payload", False
    if payload.get("error"):
        return [], f"comtrade error: {payload.get('error')}", False
    rows = payload.get("data") or []
    return [row for row in rows if isinstance(row, dict)], None, from_cache


async def reference_rows(url: str) -> tuple[list[dict[str, Any]] | None, str | None]:
    """Reference table ``results`` list (partner areas or HS codes)."""
    payload, error, _ = await get_cached_json(
        url, {}, ttl=REFERENCE_TTL_S,
        is_usable=lambda p: isinstance(p, dict) and isinstance(p.get("results"), list) and bool(p["results"]),
    )
    if error is not None:
        return None, error
    results = payload.get("results") if isinstance(payload, dict) else None
    if not isinstance(results, list):
        return None, "comtrade reference table has an unexpected shape"
    return [row for row in results if isinstance(row, dict)], None
