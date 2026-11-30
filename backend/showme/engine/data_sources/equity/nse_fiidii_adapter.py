"""NSE India FII/FPI and DII daily trading activity: keyless client, cache and local history.

Source: the JSON feed behind NSE's public FII/DII trading activity report
(https://www.nseindia.com/reports/fii-dii). The feed carries only the latest
session: buy, sell and net value in rupee crore for FII/FPI and for DII. No
history is served, so each session seen is stored under
``<app_home>/state/fiidii_daily.json`` and the history grows from the first day
collected. Nothing is back-filled or estimated.

Access is one plain GET with a showMe user agent. When NSE refuses the request or
answers with something other than JSON, the adapter raises ``FiiDiiProviderError``
and the function reports the outage. No session, cookie or bot-detection
workaround is attempted.
"""

from __future__ import annotations

import datetime as dt
import json
import math
import os
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

import httpx

from showme.app_paths import cache_path, state_path

NSE_URL = "https://www.nseindia.com/api/fiidiiTradeReact"
SOURCE_LABEL = "NSE India FII/FPI and DII trading activity (api/fiidiiTradeReact)"
USER_AGENT = "showMe-flows-client/1.0"
REQUEST_TIMEOUT_S = 15.0
# NSE publishes each session in the evening after the close. Indian Standard Time is a
# fixed UTC+05:30 (no daylight saving). A published session is cached until the next
# publication window (18:00 IST on a weekday), so each trading day is fetched at most once
# after it is published.
IST = dt.timezone(dt.timedelta(hours=5, minutes=30))
PUBLICATION_TIME_IST = dt.time(18, 0)
# A session not published yet (or an older one while the latest is due) is retried this often.
NOT_PUBLISHED_RETRY_S = 1800
HISTORY_FILE = "fiidii_daily.json"
CACHE_FILE = "fiidii_latest.json"

_CATEGORY_KEYS = {"FII/FPI": "fii", "DII": "dii"}
_LOCK = threading.Lock()


class FiiDiiProviderError(RuntimeError):
    """The NSE feed could not answer, or answered in an unexpected shape."""


def _num(value: Any) -> float | None:
    """A feed number as a float, or None when the value is absent or not finite."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        number = float(value)
    else:
        text = str(value).replace(",", "").strip()
        if text in {"", "-", "NA", "nan", "None"}:
            return None
        try:
            number = float(text)
        except ValueError:
            return None
    return number if math.isfinite(number) else None


def parse_trade_date(text: Any) -> dt.date | None:
    """NSE dates look like ``27-Nov-2026``."""
    try:
        return dt.datetime.strptime(str(text or "").strip(), "%d-%b-%Y").date()
    except ValueError:
        return None


def expected_session_date(now: dt.datetime) -> dt.date:
    """The newest NSE trade date that should be published at ``now``.

    Before the evening window the newest session is the previous weekday, and weekends
    never carry a session. Exchange holidays are not modelled: on a holiday the feed keeps
    the retry cadence until the next window.
    """
    local = now.astimezone(IST)
    day = local.date()
    if local.time() < PUBLICATION_TIME_IST:
        day -= dt.timedelta(days=1)
    while day.weekday() >= 5:
        day -= dt.timedelta(days=1)
    return day


def next_publication_window(now: dt.datetime) -> dt.datetime:
    """The next 18:00 IST weekday publication window strictly after ``now``, in UTC."""
    local = now.astimezone(IST)
    candidate = dt.datetime.combine(local.date(), PUBLICATION_TIME_IST, tzinfo=IST)
    if candidate <= local:
        candidate += dt.timedelta(days=1)
    while candidate.weekday() >= 5:
        candidate += dt.timedelta(days=1)
    return candidate.astimezone(dt.UTC)


def cache_expiry(now: dt.datetime, record: dict[str, Any] | None) -> float:
    """Epoch seconds until which a fetched answer may be served from the disk cache.

    A published session that is the newest one due is valid until the next publication
    window: the trading day's figures cannot change before then. A session older than the
    one due (NSE has not released today's yet), and a 'not published' answer, expire after
    ``NOT_PUBLISHED_RETRY_S`` so that the evening release is picked up promptly.
    """
    if record is None:
        return now.timestamp() + NOT_PUBLISHED_RETRY_S
    try:
        session = dt.date.fromisoformat(str(record.get("date")))
    except ValueError:
        return now.timestamp() + NOT_PUBLISHED_RETRY_S
    if session >= expected_session_date(now):
        return next_publication_window(now).timestamp()
    return now.timestamp() + NOT_PUBLISHED_RETRY_S


def _side(item: dict[str, Any]) -> dict[str, float | None]:
    buy = _num(item.get("buyValue"))
    sell = _num(item.get("sellValue"))
    net = _num(item.get("netValue"))
    if net is None and buy is not None and sell is not None:
        # The feed gives buy and sell, so the net is their difference, rounded to paise.
        net = round(buy - sell, 2)
    return {"buy": buy, "sell": sell, "net": net}


def _stored_side(raw: Any) -> dict[str, float | None]:
    """A side as stored by ``record_session`` (buy, sell, net keys), with gaps kept as None."""
    source = raw if isinstance(raw, dict) else {}
    return {"buy": _num(source.get("buy")), "sell": _num(source.get("sell")), "net": _num(source.get("net"))}


def parse_payload(payload: Any) -> dict[str, Any] | None:
    """One session record ``{date, fii, dii}`` from the feed, or None when NSE has no session yet.

    Raises ``FiiDiiProviderError`` for an unexpected shape, so a changed feed is
    reported as an outage and never as a plausible-looking number.
    """
    if not isinstance(payload, list):
        raise FiiDiiProviderError("NSE FII/DII feed returned an unexpected payload")
    if not payload:
        return None
    sides: dict[str, dict[str, float | None]] = {}
    trade_date: dt.date | None = None
    for item in payload:
        if not isinstance(item, dict):
            continue
        key = _CATEGORY_KEYS.get(str(item.get("category") or "").strip().upper())
        if key is None:
            continue
        parsed_date = parse_trade_date(item.get("date"))
        if trade_date is None and parsed_date is not None:
            trade_date = parsed_date
        sides[key] = _side(item)
    if trade_date is None or not sides:
        raise FiiDiiProviderError("NSE FII/DII feed had no recognisable FII/FPI or DII rows")
    empty = {"buy": None, "sell": None, "net": None}
    return {"date": trade_date.isoformat(), "fii": sides.get("fii", dict(empty)), "dii": sides.get("dii", dict(empty))}


def _read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _write_json_atomic(path: Path, payload: Any) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, path)


def load_history(path: Path | None = None) -> list[dict[str, Any]]:
    """Stored sessions, oldest first. A missing or unreadable file reads as no history."""
    target = path or state_path(HISTORY_FILE)
    doc = _read_json(target)
    if not isinstance(doc, dict) or not isinstance(doc.get("days"), dict):
        return []
    rows: list[dict[str, Any]] = []
    for date_text, day in doc["days"].items():
        if not isinstance(day, dict):
            continue
        rows.append(
            {
                "date": date_text,
                "fii": _stored_side(day.get("fii")),
                "dii": _stored_side(day.get("dii")),
                "fetched_at": day.get("fetched_at"),
            }
        )
    return sorted(rows, key=lambda r: r["date"])


def _read_history_doc(path: Path) -> dict[str, Any]:
    """The stored history document, or an empty one when none exists yet.

    A file that exists but cannot be read raises ``OSError`` so that it is never
    overwritten with a one-session history. Corrupt JSON is moved aside as
    ``<name>.corrupt.json`` for inspection and a new history is started.
    """
    if not path.exists():
        return {}
    text = path.read_text(encoding="utf-8")
    try:
        doc = json.loads(text)
    except ValueError:
        os.replace(path, path.with_name(f"{path.stem}.corrupt.json"))
        return {}
    return doc if isinstance(doc, dict) else {}


def record_session(record: dict[str, Any], fetched_at: str, path: Path | None = None) -> list[dict[str, Any]]:
    """Store one session (idempotent per trade date) and return the full history, oldest first.

    Raises ``OSError`` when the local history cannot be read or written.
    """
    target = path or state_path(HISTORY_FILE)
    with _LOCK:
        doc = _read_history_doc(target)
        days = doc.get("days") if isinstance(doc.get("days"), dict) else {}
        days[record["date"]] = {
            "fii": record["fii"],
            "dii": record["dii"],
            "fetched_at": fetched_at,
        }
        _write_json_atomic(target, {"version": 1, "source": SOURCE_LABEL, "days": days})
    return load_history(target)


def _cache_file() -> Path:
    return cache_path(CACHE_FILE)


class NseFiiDiiAdapter:
    """Reads the latest NSE session with a per-trading-day disk cache and a stale fallback."""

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

    async def fetch_latest(self) -> tuple[dict[str, Any] | None, str, str]:
        """``(record, cache_state, fetched_at)``.

        ``record`` is None when NSE has not published a session yet. ``cache_state``
        is ``fresh``, ``cached`` (within the cache life) or ``stale`` (an older
        cached session served because NSE could not be reached). With no answer
        and no cache this raises ``FiiDiiProviderError``.
        """
        now = self._clock()
        cached = self._read_cache()
        if cached is not None and cached["expires"] > now.timestamp():
            return cached["record"], "cached", cached["fetched_at"]
        try:
            payload = await self._fetch()
            record = parse_payload(payload)
        except FiiDiiProviderError:
            # Only a cached session can stand in for an outage. A cached "not published"
            # answer must not be served as one, or an outage would read as no release.
            if cached is not None and cached["record"] is not None:
                return cached["record"], "stale", cached["fetched_at"]
            raise
        fetched_at = now.isoformat()
        self._write_cache(record, fetched_at, cache_expiry(now, record))
        return record, "fresh", fetched_at

    async def _fetch(self) -> Any:
        headers = {"Accept": "application/json", "User-Agent": USER_AGENT}
        try:
            if self._client is not None:
                response = await self._client.get(
                    NSE_URL, headers=headers, timeout=REQUEST_TIMEOUT_S, follow_redirects=True
                )
            else:
                async with httpx.AsyncClient(timeout=REQUEST_TIMEOUT_S, follow_redirects=True) as client:
                    response = await client.get(NSE_URL, headers=headers)
            response.raise_for_status()
        except httpx.HTTPError as exc:
            raise FiiDiiProviderError(f"NSE FII/DII feed unreachable: {exc}") from exc
        try:
            return response.json()
        except ValueError as exc:
            raise FiiDiiProviderError(
                "NSE FII/DII feed answered with a non-JSON page; automated access may be refused."
            ) from exc

    def _read_cache(self) -> dict[str, Any] | None:
        if not self._use_disk_cache:
            return None
        data = _read_json(_cache_file())
        if not isinstance(data, dict):
            return None
        record = data.get("record")
        if record is not None and not isinstance(record, dict):
            return None
        try:
            expires = float(data.get("expires", 0))
        except (TypeError, ValueError):
            return None
        return {"record": record, "expires": expires, "fetched_at": str(data.get("fetched_at") or "")}

    def _write_cache(self, record: dict[str, Any] | None, fetched_at: str, expires: float) -> None:
        if not self._use_disk_cache:
            return
        try:
            _write_json_atomic(
                _cache_file(), {"record": record, "fetched_at": fetched_at, "expires": expires}
            )
        except OSError:
            # A read-only cache folder costs freshness, never correctness.
            return


__all__ = [
    "FiiDiiProviderError",
    "IST",
    "PUBLICATION_TIME_IST",
    "NSE_URL",
    "NseFiiDiiAdapter",
    "SOURCE_LABEL",
    "cache_expiry",
    "expected_session_date",
    "load_history",
    "next_publication_window",
    "parse_payload",
    "parse_trade_date",
    "record_session",
]
