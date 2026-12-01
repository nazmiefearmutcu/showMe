"""Plumbing shared by the Data Explorer provider adapters.

Every adapter goes through this module for four things:

* HTTP with a per-host polite gap between calls (``_pace``) and a single
  place that maps HTTP failures onto named states (never onto numbers).
* A disk cache with a TTL under the app home. Only successful, usable
  payloads are cached, so a failure is retried on the next request.
* The normalised series shape ``{id, title, unit, frequency, source,
  observations: [{date, value}]}``. Unparseable dates are dropped and
  counted; missing values are ``None`` (a gap), never zero.
* Period and number parsing that refuses to invent a value.

The ``_TRANSPORT`` seam lets tests inject an ``httpx.MockTransport`` so the
real request code runs against recorded fixtures without network access.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
import re
import time
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass, field
from datetime import date, datetime
from pathlib import Path
from typing import Any

import httpx

from showme.app_paths import app_home

USER_AGENT = "showme-terminal/1.0 (data explorer)"
TIMEOUT_S = 20.0
TTL_CATALOG_S = 24 * 3600
TTL_SEARCH_S = 6 * 3600
TTL_OBSERVATIONS_S = 3600
TTL_LONG_CATALOG_S = 7 * 24 * 3600

# Test seam. Production leaves this None so httpx uses the real network stack.
_TRANSPORT: httpx.AsyncBaseTransport | None = None
_next_slot: dict[str, float] = {}

FREQUENCIES = ("daily", "weekly", "monthly", "quarterly", "semiannual", "annual")
_FREQUENCY_WORDS = {
    "d": "daily", "daily": "daily", "b": "daily", "business": "daily",
    "w": "weekly", "weekly": "weekly",
    "m": "monthly", "monthly": "monthly",
    "q": "quarterly", "quarterly": "quarterly",
    "s": "semiannual", "semiannual": "semiannual", "half-yearly": "semiannual",
    "a": "annual", "y": "annual", "annual": "annual", "yearly": "annual", "annually": "annual",
}


class ProviderError(Exception):
    """A provider answer the explorer reports as a named state, never as data.

    ``state`` is one of: ``input_error``, ``not_found``, ``empty``,
    ``rate_limited``, ``key_missing``, ``provider_unavailable``.
    """

    def __init__(
        self, state: str, message: str, next_action: str = "", details: dict[str, Any] | None = None
    ) -> None:
        super().__init__(message)
        self.state = state
        self.message = message
        self.next_action = next_action
        # Extra facts the handler may show (for example candidate SDMX keys); never values.
        self.details: dict[str, Any] = dict(details or {})


@dataclass
class FetchResult:
    """One normalised series plus the provenance the panel must state."""

    series: dict[str, Any]
    dropped_rows: int
    source: str
    endpoint: str
    from_cache: bool = False
    notes: list[str] = field(default_factory=list)


# ---------------------------------------------------------------- disk cache


def cache_dir() -> Path:
    """Directory of cached provider payloads (under the app home)."""
    return app_home() / "cache" / "dexp"


def _cache_file(namespace: str, key: dict[str, Any]) -> Path:
    digest = hashlib.sha256(
        json.dumps({"ns": namespace, **key}, sort_keys=True, default=str).encode("utf-8")
    ).hexdigest()[:32]
    return cache_dir() / f"{namespace}-{digest}.json"


def cache_load(namespace: str, key: dict[str, Any], ttl_s: float) -> Any | None:
    """Return a cached payload younger than ``ttl_s``; a corrupt entry is a miss."""
    try:
        path = _cache_file(namespace, key)
        if not path.exists():
            return None
        stored = json.loads(path.read_text(encoding="utf-8"))
        if time.time() - float(stored.get("ts", 0)) < ttl_s:
            return stored.get("payload")
    except Exception:  # noqa: BLE001 - a broken cache file is a miss, never an error
        return None
    return None


def cache_save(namespace: str, key: dict[str, Any], payload: Any) -> None:
    """Persist a payload. A read-only disk must never break the explorer."""
    try:
        path = _cache_file(namespace, key)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"ts": time.time(), "payload": payload}, default=str), encoding="utf-8")
    except Exception:  # noqa: BLE001
        return


def clear_cache() -> None:
    """Delete every cached payload (test seam and manual reset)."""
    try:
        for path in cache_dir().glob("*.json"):
            path.unlink()
    except Exception:  # noqa: BLE001
        return


async def cached(
    namespace: str,
    key: dict[str, Any],
    ttl_s: float,
    fetch: Callable[[], Awaitable[Any]],
    *,
    usable: Callable[[Any], bool] | None = None,
    bypass: bool = False,
) -> tuple[Any, bool]:
    """Return ``(payload, from_cache)``. Only payloads accepted by ``usable`` are stored.

    ``bypass=True`` skips the cache read (a forced re-fetch) but still stores a
    usable answer, so the next normal call is fresh. ``key`` must never contain
    credentials: it is hashed into the file name.
    """
    hit = None if bypass else cache_load(namespace, key, ttl_s)
    if hit is not None:
        return hit, True
    payload = await fetch()
    accept = usable if usable is not None else (lambda value: value is not None)
    if accept(payload):
        cache_save(namespace, key, payload)
    return payload, False


# ---------------------------------------------------------------- HTTP


async def _pace(host: str, min_gap_s: float) -> None:
    """Keep at least ``min_gap_s`` seconds between calls to one host.

    The next free slot is reserved before sleeping, so concurrent callers
    queue behind each other instead of waking together.
    """
    if min_gap_s <= 0:
        return
    now = time.monotonic()
    slot = max(_next_slot.get(host, 0.0), now)
    _next_slot[host] = slot + min_gap_s
    wait = slot - now
    if wait > 0:
        await asyncio.sleep(wait)


def _state_for_status(host: str, status: int) -> ProviderError | None:
    if status < 400:
        return None
    if status == 429:
        return ProviderError(
            "rate_limited",
            f"{host} rate limit reached (HTTP 429)",
            "Wait a few minutes; the explorer fetches again on its next update.",
        )
    if status in (400, 404):
        return ProviderError(
            "not_found",
            f"{host} has no such series or dataset (HTTP {status})",
            "Check the series id for this provider.",
        )
    if status == 409 and host.endswith("statcan.gc.ca"):
        # WDS user guide, Availability: tables are locked from midnight to 8:30 a.m. Eastern
        # while the day's release loads, and methods can answer 409 in that window.
        return ProviderError(
            "provider_unavailable",
            "Statistics Canada locks its tables from midnight to 8:30 a.m. Eastern while it loads "
            "the day's release (HTTP 409)",
            "Data return after 8:30 a.m. Eastern; the pane fetches again on its next update.",
        )
    return ProviderError(
        "provider_unavailable",
        f"{host} answered HTTP {status}",
        "The provider refused the request. Try again later.",
    )


async def _request(
    method: str,
    url: str,
    *,
    params: dict[str, Any] | None = None,
    json_body: Any = None,
    min_gap_s: float = 0.5,
    headers: dict[str, str] | None = None,
) -> httpx.Response:
    host = httpx.URL(url).host
    await _pace(host, min_gap_s)
    from showme.providers._http import FRED_USER_AGENT, user_agent_for

    agent = FRED_USER_AGENT if user_agent_for(url) == FRED_USER_AGENT else USER_AGENT
    merged = {"User-Agent": agent, **(headers or {})}
    try:
        async with httpx.AsyncClient(
            timeout=TIMEOUT_S,
            headers=merged,
            transport=_TRANSPORT,
        ) as client:
            response = await client.request(method, url, params=params, json=json_body)
    except httpx.HTTPError as exc:
        raise ProviderError(
            "provider_unavailable",
            f"{host} is unreachable ({type(exc).__name__})",
            "Try again in a few minutes.",
        ) from exc
    failure = _state_for_status(host, response.status_code)
    if failure is not None:
        raise failure
    return response


async def request_json(
    method: str,
    url: str,
    *,
    params: dict[str, Any] | None = None,
    json_body: Any = None,
    min_gap_s: float = 0.5,
    headers: dict[str, str] | None = None,
) -> Any:
    """GET/POST returning parsed JSON; a non-JSON body is provider_unavailable."""
    response = await _request(
        method, url, params=params, json_body=json_body, min_gap_s=min_gap_s, headers=headers,
    )
    try:
        return response.json()
    except ValueError as exc:
        raise ProviderError(
            "provider_unavailable",
            f"{httpx.URL(url).host} returned a body that is not JSON",
            "Try again later.",
        ) from exc


async def request_text(
    url: str,
    *,
    params: dict[str, Any] | None = None,
    min_gap_s: float = 0.5,
    headers: dict[str, str] | None = None,
) -> str:
    """GET returning the response text (CSV endpoints)."""
    response = await _request("GET", url, params=params, min_gap_s=min_gap_s, headers=headers)
    return response.text


# ---------------------------------------------------------------- parsing


_MONTHS = {
    name: index
    for index, name in enumerate(
        ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"],
        start=1,
    )
}
_ISO_DAY = re.compile(r"^(\d{4})-(\d{2})-(\d{2})")
_YEAR_MONTH = re.compile(r"^(\d{4})[-M](\d{2})$")
_YEAR_QUARTER = re.compile(r"^(\d{4})\s*-?\s*Q([1-4])$", re.IGNORECASE)
_YEAR_SEMI = re.compile(r"^(\d{4})-?S([12])$", re.IGNORECASE)
_YEAR = re.compile(r"^(\d{4})$")
_DAY_MONTH_YEAR = re.compile(r"^(\d{2})/(\d{2})/(\d{4})$")
_YEAR_MON_NAME = re.compile(r"^(\d{4})\s+([A-Za-z]{3})$")
# Only a one- or two-digit fraction after a comma is a decimal; "1,234" is
# refused (it could be a thousands separator) rather than read as 1.234.
_COMMA_DECIMAL = re.compile(r"^-?\d+,\d{1,2}$")
_MISSING_TOKENS = {"", ".", "..", "-", "--", ":", "x", "NA", "N/A", "n/a", "NaN", "nan", "null", "None"}


def _iso(year: int, month: int, day: int) -> str | None:
    try:
        return date(year, month, day).isoformat()
    except ValueError:
        return None


def parse_period(raw: Any) -> str | None:
    """Map a provider period label onto an ISO date (period start), or None.

    Understood: ``YYYY-MM-DD``, ``YYYY-MM``, ``YYYYMmm``, ``YYYYQn``,
    ``YYYY-Qn``, ``YYYY-Sn``, ``YYYY``, ``dd/mm/yyyy`` and ``YYYY MON``.
    Anything else returns None so the caller drops and counts the row.
    """
    if isinstance(raw, datetime):
        return raw.date().isoformat()
    if isinstance(raw, date):
        return raw.isoformat()
    if raw is None or isinstance(raw, bool):
        return None
    text = str(raw).strip()
    if not text:
        return None
    if match := _ISO_DAY.match(text):
        return _iso(int(match[1]), int(match[2]), int(match[3]))
    if match := _YEAR_MONTH.match(text):
        return _iso(int(match[1]), int(match[2]), 1)
    if match := _YEAR_QUARTER.match(text):
        return _iso(int(match[1]), 3 * (int(match[2]) - 1) + 1, 1)
    if match := _YEAR_SEMI.match(text):
        return _iso(int(match[1]), 1 if match[2] == "1" else 7, 1)
    if match := _YEAR.match(text):
        return _iso(int(match[1]), 1, 1)
    if match := _DAY_MONTH_YEAR.match(text):
        return _iso(int(match[3]), int(match[2]), int(match[1]))
    if match := _YEAR_MON_NAME.match(text):
        month = _MONTHS.get(match[2].lower())
        if month:
            return _iso(int(match[1]), month, 1)
    return None


def to_number(raw: Any) -> float | None:
    """Return a finite float, or None for any missing or non-numeric marker."""
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        value = float(raw)
    else:
        text = str(raw).strip()
        if text in _MISSING_TOKENS:
            return None
        if _COMMA_DECIMAL.match(text):
            text = text.replace(",", ".")
        try:
            value = float(text.replace(" ", ""))
        except ValueError:
            return None
    return value if math.isfinite(value) else None


def normalise_frequency(raw: Any) -> str | None:
    """Map a provider frequency word or code onto the explorer's labels."""
    if raw is None:
        return None
    return _FREQUENCY_WORDS.get(str(raw).strip().lower())


def infer_frequency(observations: list[dict[str, Any]]) -> str | None:
    """Infer the frequency from the median gap between observation dates."""
    dates = sorted({date.fromisoformat(item["date"]) for item in observations})
    if len(dates) < 2:
        return None
    gaps = sorted((later - earlier).days for earlier, later in zip(dates, dates[1:]))
    median = gaps[len(gaps) // 2]
    if median <= 4:
        return "daily"
    if median <= 10:
        return "weekly"
    if median <= 45:
        return "monthly"
    if median <= 120:
        return "quarterly"
    return "annual"


def clean_rows(rows: Iterable[tuple[Any, Any]]) -> tuple[list[dict[str, Any]], int]:
    """Turn raw ``(period, value)`` pairs into sorted ``{date, value}`` rows.

    Returns ``(observations, dropped)``. A row whose period cannot be read is
    dropped and counted; a row whose value is missing is kept with ``None``.
    """
    by_date: dict[str, float | None] = {}
    dropped = 0
    for period, raw_value in rows:
        iso = parse_period(period)
        if iso is None:
            dropped += 1
            continue
        value = to_number(raw_value)
        # A repeated period keeps a real value over a later gap.
        if iso not in by_date or by_date[iso] is None:
            by_date[iso] = value
    observations = [{"date": day, "value": by_date[day]} for day in sorted(by_date)]
    return observations, dropped


def build_series(
    *,
    series_id: str,
    title: str | None,
    unit: str | None,
    frequency: str | None,
    source: str,
    rows: Iterable[tuple[Any, Any]],
) -> tuple[dict[str, Any], int]:
    """Build the normalised series shape. Returns ``(series, dropped_rows)``."""
    observations, dropped = clean_rows(rows)
    series = {
        "id": series_id,
        "title": title or series_id,
        "unit": unit or None,
        "frequency": frequency or infer_frequency(observations),
        "source": source,
        "observations": observations,
    }
    return series, dropped


def valid_code(value: str, pattern: str, label: str) -> str:
    """Return ``value`` when it matches ``pattern``; raise an input_error otherwise."""
    if not re.fullmatch(pattern, value or ""):
        raise ProviderError("input_error", f"{label} {value!r} is not valid for this provider")
    return value


def utc_now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


__all__ = [
    "FREQUENCIES",
    "FetchResult",
    "ProviderError",
    "TTL_CATALOG_S",
    "TTL_LONG_CATALOG_S",
    "TTL_OBSERVATIONS_S",
    "TTL_SEARCH_S",
    "build_series",
    "cache_dir",
    "cache_load",
    "cache_save",
    "cached",
    "clean_rows",
    "clear_cache",
    "infer_frequency",
    "normalise_frequency",
    "parse_period",
    "request_json",
    "request_text",
    "to_number",
    "valid_code",
    "utc_now_iso",
]
