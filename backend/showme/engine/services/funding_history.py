"""Perpetual funding-rate history for paper positions, from the keyless Binance public endpoint.

The public funding-rate history needs no account or key. Only crypto symbols quoted in
USD (the ``BTC-USD`` form) map to a perpetual contract (``BTCUSDT``); an equity or index
symbol has no funding and is reported as such, never charged a guessed rate.

A failed request is a reported state (``FundingUnavailable`` carrying the reason), not a
zero rate: a paper book whose funding could not be fetched is not charged for it.
"""

from __future__ import annotations

import asyncio
import math
from typing import Any, Awaitable, Callable

import httpx

FUNDING_URL = "https://fapi.binance.com/fapi/v1/fundingRate"
MAX_ROWS = 1000
DEFAULT_TIMEOUT_S = 8.0

FundingEvents = list[tuple[int, float]]
"""(funding time in epoch milliseconds, rate as a decimal) in time order."""

FundingFetcher = Callable[
    [list[str], int, int],
    Awaitable[tuple[dict[str, FundingEvents], dict[str, str]]],
]


class FundingUnavailable(RuntimeError):
    """The funding history for a symbol could not be read; the message says why."""


def perp_symbol(symbol: str) -> str | None:
    """The Binance USDT perpetual for a ``XXX-USD`` symbol, or None when there is no such contract here."""
    text = str(symbol or "").strip().upper()
    if text.endswith("-USD") and len(text) > len("-USD"):
        return text[: -len("-USD")] + "USDT"
    return None


def parse_funding_rows(rows: Any) -> FundingEvents:
    """Validated (time, rate) pairs from the endpoint's rows. Malformed rows raise ValueError."""
    if not isinstance(rows, list):
        raise ValueError("funding response is not a list")
    out: FundingEvents = []
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("funding row is not an object")
        t = int(row["fundingTime"])
        rate = float(row["fundingRate"])
        if not math.isfinite(rate):
            raise ValueError("funding rate is not finite")
        out.append((t, rate))
    out.sort()
    return out


async def fetch_funding_events(
    symbol: str,
    start_ms: int,
    end_ms: int,
    *,
    timeout: float = DEFAULT_TIMEOUT_S,
    transport: httpx.AsyncBaseTransport | None = None,
) -> FundingEvents:
    """Funding events strictly after ``start_ms`` and no later than ``end_ms``."""
    perp = perp_symbol(symbol)
    if perp is None:
        raise FundingUnavailable("no perpetual contract for this symbol, so no funding applies")
    if end_ms <= start_ms:
        return []
    params = {"symbol": perp, "startTime": int(start_ms) + 1, "endTime": int(end_ms), "limit": MAX_ROWS}
    try:
        async with httpx.AsyncClient(timeout=timeout, transport=transport) as client:
            res = await client.get(FUNDING_URL, params=params)
    except httpx.HTTPError as exc:
        raise FundingUnavailable(f"funding request failed: {type(exc).__name__}") from exc
    if res.status_code >= 400:
        raise FundingUnavailable(f"funding endpoint returned HTTP {res.status_code}")
    try:
        return parse_funding_rows(res.json())
    except (ValueError, KeyError, TypeError) as exc:
        raise FundingUnavailable("funding response could not be read") from exc


def make_binance_funding_fetcher(
    *, transport: httpx.AsyncBaseTransport | None = None, timeout: float = DEFAULT_TIMEOUT_S,
) -> FundingFetcher:
    """A fetcher over several symbols: ``(events by symbol, error by symbol)``. Symbols with no perp are errors."""

    async def fetch(symbols: list[str], start_ms: int, end_ms: int) -> tuple[dict[str, FundingEvents], dict[str, str]]:
        events: dict[str, FundingEvents] = {}
        errors: dict[str, str] = {}

        async def one(sym: str) -> None:
            try:
                events[sym] = await asyncio.wait_for(
                    fetch_funding_events(sym, start_ms, end_ms, timeout=timeout, transport=transport),
                    timeout=timeout + 1,
                )
            except FundingUnavailable as exc:
                errors[sym] = str(exc)
            except Exception as exc:  # noqa: BLE001 - a funding failure is a reported gap, not a crash
                errors[sym] = f"funding request failed: {type(exc).__name__}"

        await asyncio.gather(*(one(s) for s in symbols))
        return events, errors

    return fetch


__all__ = [
    "FUNDING_URL",
    "FundingEvents",
    "FundingFetcher",
    "FundingUnavailable",
    "fetch_funding_events",
    "make_binance_funding_fetcher",
    "parse_funding_rows",
    "perp_symbol",
]
