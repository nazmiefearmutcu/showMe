"""Kalshi public market-data reader (keyless read endpoints only).

Endpoint used:
    GET https://api.elections.kalshi.com/trade-api/v2/markets

Read-only: no authentication, no order placement, no account data. Parsers are
pure functions so they can be tested without the network. A field the provider
does not send becomes None (a gap), never a zero.

Price convention: Kalshi quotes are dollar amounts per contract in [0, 1]. The
current API returns ``*_dollars`` strings; the legacy integer fields
(``yes_bid`` and friends) are cents and are divided by 100 here.
"""

from __future__ import annotations

from typing import Any

import httpx

KALSHI_BASE = "https://api.elections.kalshi.com/trade-api/v2"
KALSHI_SITE = "https://kalshi.com/markets"

# POLY status id -> Kalshi `status` query value. None = do not send the filter.
STATUS_QUERY: dict[str, str | None] = {
    "open": "open",
    "closed": "closed",
    "resolved": "settled",
    "all": None,
}


def _f(value: Any) -> float | None:
    """Finite float or None. Booleans, NaN and infinities are gaps."""
    if value is None or isinstance(value, bool):
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    if out != out or out in (float("inf"), float("-inf")):
        return None
    return out


def _dollar_price(market: dict[str, Any], base: str) -> float | None:
    """Dollar price for ``base`` (e.g. ``yes_bid``): ``*_dollars`` first, cents second."""
    dollars = _f(market.get(f"{base}_dollars"))
    if dollars is not None:
        return dollars
    cents = _f(market.get(base))
    return None if cents is None else cents / 100.0


def _mid(bid: float | None, ask: float | None) -> float | None:
    if bid is None or ask is None or ask <= 0:
        return None
    return round((bid + ask) / 2.0, 6)


def normalize_market(raw: dict[str, Any]) -> dict[str, Any] | None:
    """Map one Kalshi market object to the POLY row shape. Returns None without a ticker."""
    ticker = raw.get("ticker")
    if not ticker:
        return None
    yes_bid = _dollar_price(raw, "yes_bid")
    yes_ask = _dollar_price(raw, "yes_ask")
    no_bid = _dollar_price(raw, "no_bid")
    no_ask = _dollar_price(raw, "no_ask")
    last = _dollar_price(raw, "last_price")
    # 24h change of the YES quote, only when the venue publishes the prior price.
    # A missing prior price is a gap (None), never zero.
    prev_yes = _dollar_price(raw, "previous_price")

    yes_mid = _mid(yes_bid, yes_ask)
    yes_price, yes_basis = (yes_mid, "mid") if yes_mid is not None else (last, "last_trade")
    no_mid = _mid(no_bid, no_ask)
    if no_mid is not None:
        no_price, no_basis = no_mid, "mid"
    elif yes_price is not None:
        no_price, no_basis = round(1.0 - yes_price, 6), "derived_from_yes"
    else:
        no_price, no_basis = None, None

    title = str(raw.get("title") or raw.get("yes_sub_title") or ticker)
    event = raw.get("event_ticker")
    return {
        "slug": str(ticker),
        "question": title,
        "event_ticker": event,
        "url": f"{KALSHI_SITE}/{event}" if event else None,
        "yes_price": yes_price,
        "no_price": no_price,
        "price_basis": yes_basis,
        "no_price_basis": no_basis,
        "change_24h": (
            round(yes_price - prev_yes, 6)
            if yes_price is not None and prev_yes is not None
            else None
        ),
        "volume": _f(raw.get("volume")),
        "liquidity": _f(raw.get("liquidity_dollars")),
        "open_interest": _f(raw.get("open_interest")),
        "end_date": raw.get("close_time") or raw.get("expiration_time"),
        "status": raw.get("status"),
        "closed": str(raw.get("status") or "").lower() in {"closed", "determined", "settled", "finalized"},
        "active": str(raw.get("status") or "").lower() in {"active", "open"},
        "category": None,
        "source_mode": "kalshi_trade_api",
    }


def parse_markets(payload: Any) -> list[dict[str, Any]]:
    if not isinstance(payload, dict):
        return []
    rows = payload.get("markets")
    if not isinstance(rows, list):
        return []
    out: list[dict[str, Any]] = []
    for item in rows:
        if isinstance(item, dict):
            norm = normalize_market(item)
            if norm is not None:
                out.append(norm)
    return out


async def fetch_markets(
    client: httpx.AsyncClient, *, status: str | None, limit: int = 200
) -> list[dict[str, Any]]:
    """One page of public markets, newest first as Kalshi returns them.

    Kalshi's markets endpoint has no text search, so topic filtering happens in
    the caller over this window.
    """
    params: dict[str, Any] = {"limit": max(1, min(int(limit), 1000))}
    if status:
        params["status"] = status
    r = await client.get(f"{KALSHI_BASE}/markets", params=params)
    r.raise_for_status()
    return parse_markets(r.json())


__all__ = ["KALSHI_BASE", "STATUS_QUERY", "fetch_markets", "normalize_market", "parse_markets"]
