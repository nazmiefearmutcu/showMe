"""CFTC Commitments of Traders: keyless client for the public Socrata reporting API.

Three weekly datasets, all futures-only: Legacy, Disaggregated and Traders in
Financial Futures (TFF). The CFTC publishes each report on Friday afternoon
(about 15:30 ET) for the Tuesday before, so a cached answer stays valid until the
next Friday release (21:00 UTC is used as the boundary, after the release).

Every answer is cached on disk under the app cache folder. When the API is
down, an expired cache entry is served and flagged ``stale`` by the caller; with
no cache at all the adapter raises ``CotProviderError`` and the function reports
``provider_unavailable``. Nothing is ever invented here.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import re
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import httpx

from showme.app_paths import cache_path

BASE_URL = "https://publicreporting.cftc.gov/resource/{dataset}.json"

# Socrata dataset ids (futures-only variants) for each report type.
REPORT_DATASETS: dict[str, str] = {
    "legacy": "6dca-aqww",
    "disaggregated": "72hh-3qpy",
    "tff": "gpe5-46if",
}
REPORT_LABELS: dict[str, str] = {
    "legacy": "Legacy (futures only)",
    "disaggregated": "Disaggregated (futures only)",
    "tff": "Traders in Financial Futures (futures only)",
}

USER_AGENT = "showMe-cot-client/1.0"
REQUEST_TIMEOUT_S = 15.0
# Friday release is about 19:30-20:30 UTC; the cache boundary sits after it.
_RELEASE_HOUR_UTC = 21
_FRIDAY = 4

_CODE_RE = re.compile(r"^[A-Za-z0-9]{4,8}$")
_SEARCH_CHARS_RE = re.compile(r"[^A-Za-z0-9 &./+\-]")


class CotProviderError(RuntimeError):
    """The CFTC API could not answer and no cached answer exists."""


def next_expiry(now: dt.datetime) -> float:
    """Epoch seconds at which a cache written at ``now`` expires: next Friday 21:00 UTC."""
    aware = now.astimezone(dt.UTC) if now.tzinfo else now.replace(tzinfo=dt.UTC)
    days_ahead = (_FRIDAY - aware.weekday()) % 7
    candidate = aware.replace(hour=_RELEASE_HOUR_UTC, minute=0, second=0, microsecond=0) + dt.timedelta(
        days=days_ahead
    )
    if candidate <= aware:
        candidate += dt.timedelta(days=7)
    return candidate.timestamp()


def sanitize_search_text(text: str) -> str:
    """Keep only characters that are safe inside a SoQL string literal."""
    return _SEARCH_CHARS_RE.sub("", str(text or "")).upper().strip()[:40]


def is_contract_code(code: str) -> bool:
    """CFTC contract market codes are 4-8 letters or digits (e.g. 088691, 13874A, 1170E1)."""
    return bool(_CODE_RE.match(str(code or "")))


def _cache_file(key: str) -> Path:
    digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]
    return cache_path(f"cot_{digest}.json")


class CftcCotAdapter:
    """Socrata reader for the three CFTC COT datasets, with a disk cache."""

    def __init__(
        self,
        *,
        http_client: httpx.AsyncClient | None = None,
        clock: Callable[[], dt.datetime] | None = None,
        use_disk_cache: bool = True,
    ) -> None:
        self._client = http_client
        self._clock = clock or (lambda: dt.datetime.now(dt.UTC))
        self._use_disk_cache = use_disk_cache

    async def search_markets(self, report_type: str, text: str) -> tuple[list[dict[str, Any]], str]:
        """Markets whose name contains ``text``. Returns ``(rows, cache_state)``."""
        needle = sanitize_search_text(text)
        return await self._cached_query(
            report_type,
            where=f"upper(market_and_exchange_names) like '%{needle}%'",
            select="distinct cftc_contract_market_code, market_and_exchange_names, commodity_name",
            order="market_and_exchange_names",
            limit=50,
        )

    async def market_history(self, report_type: str, code: str, limit: int) -> tuple[list[dict[str, Any]], str]:
        """Newest-first weekly rows for one contract code. Returns ``(rows, cache_state)``."""
        if not is_contract_code(code):
            raise ValueError(f"invalid CFTC contract code {code!r}")
        return await self._cached_query(
            report_type,
            where=f"cftc_contract_market_code = '{code.upper()}'",
            select=None,
            order="report_date_as_yyyy_mm_dd DESC",
            limit=int(limit),
        )

    async def _cached_query(
        self,
        report_type: str,
        *,
        where: str,
        select: str | None,
        order: str,
        limit: int,
    ) -> tuple[list[dict[str, Any]], str]:
        if report_type not in REPORT_DATASETS:
            raise ValueError(f"unknown COT report type {report_type!r}")
        key = json.dumps([report_type, where, select, order, limit], sort_keys=True)
        cached = self._read_cache(key)
        if cached is not None and cached["expires"] > time.time():
            return cached["rows"], "cached"
        try:
            rows = await self._fetch(report_type, where=where, select=select, order=order, limit=limit)
        except CotProviderError:
            if cached is not None:
                return cached["rows"], "stale"
            raise
        self._write_cache(key, rows)
        return rows, "fresh"

    async def _fetch(
        self,
        report_type: str,
        *,
        where: str,
        select: str | None,
        order: str,
        limit: int,
    ) -> list[dict[str, Any]]:
        params: dict[str, str] = {"$where": where, "$order": order, "$limit": str(limit)}
        if select:
            params["$select"] = select
        url = BASE_URL.format(dataset=REPORT_DATASETS[report_type])
        headers = {"Accept": "application/json", "User-Agent": USER_AGENT}
        try:
            if self._client is not None:
                response = await self._client.get(url, params=params, headers=headers, timeout=REQUEST_TIMEOUT_S)
            else:
                async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT_S) as client:
                    response = await client.get(url, params=params, headers=headers)
            response.raise_for_status()
            payload = response.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise CotProviderError(f"CFTC public reporting API unreachable or invalid: {exc}") from exc
        if isinstance(payload, dict) and payload.get("error"):
            raise CotProviderError(f"CFTC public reporting API error: {payload.get('message') or 'unknown'}")
        if not isinstance(payload, list):
            raise CotProviderError("CFTC public reporting API returned an unexpected payload")
        return [item for item in payload if isinstance(item, dict)]

    def _read_cache(self, key: str) -> dict[str, Any] | None:
        if not self._use_disk_cache:
            return None
        try:
            data = json.loads(_cache_file(key).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if isinstance(data, dict) and isinstance(data.get("rows"), list):
            try:
                return {"rows": data["rows"], "expires": float(data.get("expires", 0))}
            except (TypeError, ValueError):
                return None
        return None

    def _write_cache(self, key: str, rows: list[dict[str, Any]]) -> None:
        if not self._use_disk_cache:
            return
        now = self._clock()
        payload = {"expires": next_expiry(now), "fetched_at": now.isoformat(), "rows": rows}
        try:
            _cache_file(key).write_text(json.dumps(payload), encoding="utf-8")
        except OSError:
            # A read-only cache folder costs freshness, never correctness.
            return


__all__ = [
    "BASE_URL",
    "REPORT_DATASETS",
    "REPORT_LABELS",
    "CftcCotAdapter",
    "CotProviderError",
    "is_contract_code",
    "next_expiry",
    "sanitize_search_text",
]
