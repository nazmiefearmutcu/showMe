"""World Bank WITS tariff client (keyless) with a 7-day disk cache.

Endpoint used (WITS tradestats-tariff datasource, JSON output):
    GET https://wits.worldbank.org/API/V1/wits/datasource/tradestats-tariff/
        reporter/{reporter}/year/{year}/partner/{partner}/product/{product}/indicator/{indicator}
        ?format=JSON
    reporter and partner are numeric M49 codes or "all"/"000"-style WITS tokens; product is a
    2-digit HS chapter or "all"; indicator is a WITS tariff indicator code (see INDICATORS).

VERIFICATION STATUS: the WITS documentation pages could not be read at implementation time
(the API base answered HTTP 405 and the help pages HTTP 403 to automated fetches). The URL
template, the indicator codes and the JSON shape below are therefore a best reading of the
public API and MUST be re-checked against the live WITS documentation before release.
Live probe on 2026-11-29 (keyless GET and POST, with and without the browser-style headers): the
legacy path 307-redirects to ``WITSApiService.svc/datasource/tradestats-tariff/...`` and every
method on that path answers HTTP 405 "Method not allowed", so no recorded answer could be captured
and the fixtures in the tests are hand-written. Until a 200 JSON answer is recorded, the module
reports provider_unavailable honestly. Parsing
is defensive: rows that lack a numeric value are dropped (a gap, never a zero), and any HTTP,
network or shape failure is reported as ``provider_unavailable`` with the reason.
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

BASE_URL = "https://wits.worldbank.org/API/V1/wits/datasource/tradestats-tariff"
CACHE_TTL_S = 7 * 24 * 3600
TIMEOUT_S = 25.0
MIN_GAP_S = 1.0
USER_AGENT = "showme-terminal/1.0"
# Indicator codes as used by the WITS tariff datasource (verify before release, see module docstring).
INDICATORS = {
    "mfn_simple": "AHS-SMPL-AVRG",
    "applied_simple": "AHS-SMPL-AVRG-APPLIED",
}
PROVIDER_LABEL = "World Bank WITS tariffs (keyless)"

FAILURE_PAUSE_S = 600.0
_last_call_at = 0.0
_paused_until: dict[str, float] = {}


class WitsError(Exception):
    """WITS could not answer. The message is shown as the reason."""


def cache_dir() -> Path:
    return runtime_path("wits_cache.json").parent


def _cache_file(url: str) -> Path:
    digest = hashlib.sha256(url.encode("utf-8")).hexdigest()[:24]
    return cache_dir() / f"wits-{digest}.json"


def _cache_load(url: str, ttl: int) -> Any | None:
    try:
        path = _cache_file(url)
        if not path.exists():
            return None
        stored = json.loads(path.read_text(encoding="utf-8"))
        if time.time() - float(stored.get("ts", 0)) < ttl:
            return stored.get("payload")
    except Exception:  # noqa: BLE001 - a corrupt cache entry is a miss
        return None
    return None


def _cache_save(url: str, payload: Any) -> None:
    try:
        path = _cache_file(url)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"ts": int(time.time()), "payload": payload}), encoding="utf-8")
    except Exception:  # noqa: BLE001 - a read-only disk must not break the panel
        return


def build_url(reporter: str, year: int, partner: str, product: str, indicator: str) -> str:
    return (
        f"{BASE_URL}/reporter/{reporter}/year/{year}/partner/{partner}"
        f"/product/{product}/indicator/{indicator}?format=JSON"
    )


def _row_value(row: dict[str, Any]) -> float | None:
    raw = row.get("value", row.get("Value"))
    if raw is None or isinstance(raw, bool):
        return None
    try:
        number = float(raw)
    except (TypeError, ValueError):
        return None
    return number if number == number and abs(number) != float("inf") else None


def parse_rows(payload: Any) -> list[dict[str, Any]]:
    """Normalise a WITS answer to ``[{partner, product, indicator, year, value}]``.

    Accepts the ``dataset`` list of data points used by the WITS JSON answer and a bare list.
    Rows without a numeric value are dropped rather than returned as zero.
    """
    if isinstance(payload, dict):
        rows = payload.get("dataset") or payload.get("data") or payload.get("results") or []
    elif isinstance(payload, list):
        rows = payload
    else:
        raise WitsError("WITS returned an unexpected payload shape")
    if not isinstance(rows, list):
        raise WitsError("WITS answer had no data list")
    out: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        value = _row_value(row)
        if value is None:
            continue
        out.append({
            "partner": str(row.get("partner") or row.get("partnerIso") or row.get("Partner") or "") or None,
            "product": str(row.get("product") or row.get("Product") or "") or None,
            "indicator": str(row.get("indicator") or row.get("Indicator") or "") or None,
            "year": row.get("year", row.get("Year")),
            "value": value,
        })
    return out


async def fetch_tariffs(
    reporter: str,
    year: int,
    partner: str,
    product: str = "all",
    indicator: str = INDICATORS["mfn_simple"],
    *,
    client: httpx.AsyncClient | None = None,
) -> list[dict[str, Any]]:
    """Return normalised tariff rows. Raises WitsError on any failure.

    A successful answer (even one with no rows) is cached for CACHE_TTL_S. A failure is not cached,
    but the same URL is not retried for FAILURE_PAUSE_S, so a WITS outage does not add the full
    request timeout to every panel refresh.
    """
    url = build_url(reporter, year, partner, product, indicator)
    cached = _cache_load(url, CACHE_TTL_S)
    if cached is not None:
        return parse_rows(cached)
    paused_until = _paused_until.get(url, 0.0)
    if time.monotonic() < paused_until:
        raise WitsError("WITS failed a few minutes ago; it is not retried until the pause ends")
    try:
        return await _fetch_live(url, client)
    except WitsError:
        _paused_until[url] = time.monotonic() + FAILURE_PAUSE_S
        raise


async def _fetch_live(url: str, client: httpx.AsyncClient | None) -> list[dict[str, Any]]:
    global _last_call_at
    wait = MIN_GAP_S - (time.monotonic() - _last_call_at)
    if wait > 0:
        await asyncio.sleep(wait)
    _last_call_at = time.monotonic()
    owns = client is None
    http = client or httpx.AsyncClient(timeout=TIMEOUT_S, headers={"User-Agent": USER_AGENT})
    try:
        try:
            response = await http.get(url)
        except httpx.HTTPError as exc:
            raise WitsError(f"WITS unreachable: {type(exc).__name__}") from exc
    finally:
        if owns:
            await http.aclose()
    if response.status_code != 200:
        raise WitsError(f"WITS HTTP {response.status_code}")
    try:
        payload = response.json()
    except ValueError as exc:
        raise WitsError("WITS returned a non-JSON body") from exc
    rows = parse_rows(payload)
    _cache_save(url, payload)
    return rows
