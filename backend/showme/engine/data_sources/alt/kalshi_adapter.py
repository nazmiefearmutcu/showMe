"""Kalshi public market-data reader (keyless read endpoints only).

Endpoints used (verified keyless 2026-11-29):
    GET {KALSHI_BASE}/markets                      market list (no text search)
    GET {KALSHI_BASE}/markets/{ticker}/orderbook   bid ladder for YES and NO
    GET {KALSHI_BASE}/markets/trades               recent prints (ticker filter)

Read-only: no authentication, no order placement, no account data. Parsers are
pure functions so they can be tested without the network. A field the provider
does not send becomes None (a gap), never a zero.

Price convention: Kalshi quotes are dollar amounts per contract in [0, 1]. The
current API returns ``*_dollars`` strings and ``*_fp`` fixed-point counts; the
legacy integer fields (``yes_bid`` and friends) are cents and are divided by 100.
"""

from __future__ import annotations

import re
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

_TICKER_RE = re.compile(r"[A-Za-z0-9._-]{1,120}")


def valid_ticker(value: Any) -> bool:
    """Kalshi tickers are identifiers; anything else is refused before a request.

    ``fullmatch`` (not ``$``, which also accepts a trailing newline), and a ticker
    must contain a letter or digit so ``.`` and ``..`` cannot walk the URL path.
    """
    if not isinstance(value, str) or not _TICKER_RE.fullmatch(value):
        return False
    return any(ch.isalnum() for ch in value)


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


def _traded_price(market: dict[str, Any], base: str) -> float | None:
    """A dollar price that someone actually quoted or traded.

    Kalshi sends ``0.0000`` for a last trade or previous price that never
    existed (a market with no prints yet). Zero there is a gap, not a price, so
    it is dropped before it can become a fabricated 0 or a derived 100% NO.
    """
    value = _dollar_price(market, base)
    return value if value is not None and value > 0 else None


def _first(market: dict[str, Any], *keys: str) -> float | None:
    """First finite numeric value among ``keys`` (the *_fp fixed-point fields come first)."""
    for key in keys:
        value = _f(market.get(key))
        if value is not None:
            return value
    return None


def _mid(bid: float | None, ask: float | None) -> float | None:
    """Mid only when both sides quote. A zero bid means no bid, so no mid is computed."""
    if bid is None or ask is None or bid <= 0 or ask <= 0:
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
    last = _traded_price(raw, "last_price")
    # 24h change of the YES quote, only when the venue publishes the prior price.
    # A missing prior price is a gap (None), never zero.
    prev_yes = _traded_price(raw, "previous_price")

    yes_mid = _mid(yes_bid, yes_ask)
    if yes_mid is not None:
        yes_price, yes_basis = yes_mid, "mid"
    elif last is not None:
        yes_price, yes_basis = last, "last_trade"
    else:
        yes_price, yes_basis = None, None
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
        # Contracts traded: the live API sends volume_fp; legacy volume is the fallback.
        "volume": _first(raw, "volume_fp", "volume"),
        "volume_24h": _first(raw, "volume_24h_fp", "volume_24h"),
        "liquidity": _f(raw.get("liquidity_dollars")),
        "open_interest": _first(raw, "open_interest_fp", "open_interest"),
        "end_date": raw.get("close_time") or raw.get("expiration_time"),
        "created": raw.get("created_time") or raw.get("open_time"),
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


def _levels(raw: Any, *, cents: bool) -> list[tuple[float, float]]:
    """[[price, size], ...] to (price in [0, 1], size). Malformed or empty levels are dropped."""
    out: list[tuple[float, float]] = []
    if not isinstance(raw, list):
        return out
    for level in raw:
        if not isinstance(level, (list, tuple)) or len(level) < 2:
            continue
        price = _f(level[0])
        size = _f(level[1])
        # A $0.00 or $1.00 level cannot rest on a binary contract: it is a gap, not a
        # price (a 0 NO bid would otherwise become a fabricated 100c YES ask).
        if price is None or size is None or size <= 0:
            continue
        if cents:
            price = price / 100.0
        if not 0.0 < price < 1.0:
            continue
        out.append((price, size))
    return out


def parse_orderbook(payload: Any) -> dict[str, Any]:
    """Kalshi orderbook to a two-sided YES ladder.

    Kalshi publishes resting bids only: YES bids and NO bids. A YES ask is the
    complement of a NO bid (ask = 1 - no_bid), so both sides come from the same
    ladder. Levels are dollars in [0, 1]; sizes are contracts. A missing side is
    null, never a synthetic level.
    """
    book: Any = payload.get("orderbook_fp") if isinstance(payload, dict) else None
    cents = False
    if not isinstance(book, dict):
        book = payload.get("orderbook") if isinstance(payload, dict) else None
        cents = True
    if not isinstance(book, dict):
        book = {}
    yes_bids_raw = book.get("yes_dollars") if not cents else book.get("yes")
    no_bids_raw = book.get("no_dollars") if not cents else book.get("no")
    yes_bids = sorted(_levels(yes_bids_raw, cents=cents), key=lambda x: -x[0])
    no_bids = sorted(_levels(no_bids_raw, cents=cents), key=lambda x: -x[0])
    yes_asks = sorted(((round(1.0 - p, 6), s) for p, s in no_bids), key=lambda x: x[0])

    best_bid = yes_bids[0][0] if yes_bids else None
    best_ask = yes_asks[0][0] if yes_asks else None
    mid = round((best_bid + best_ask) / 2.0, 6) if best_bid is not None and best_ask is not None else None
    spread = round(best_ask - best_bid, 6) if best_bid is not None and best_ask is not None else None

    def _ladder(levels: list[tuple[float, float]]) -> list[dict[str, float]]:
        total = 0.0
        out: list[dict[str, float]] = []
        for price, size in levels:
            total += size
            out.append({"price": price, "size": size, "total": round(total, 6)})
        return out

    return {
        "bids": _ladder(yes_bids),
        "asks": _ladder(yes_asks),
        "best_bid": best_bid,
        "best_ask": best_ask,
        "mid": mid,
        "spread": spread,
        # The orderbook endpoint does not publish the price tick; it stays a gap.
        "tick": None,
        "unit": "contracts",
        "source": "kalshi_trade_api",
    }


def parse_trades(payload: Any) -> list[dict[str, Any]]:
    """Recent Kalshi prints. Price is the YES-side dollar price; a missing one is null."""
    if not isinstance(payload, dict):
        return []
    rows = payload.get("trades")
    if not isinstance(rows, list):
        return []
    out: list[dict[str, Any]] = []
    for t in rows:
        if not isinstance(t, dict):
            continue
        # A print at 0 or 1 dollar cannot happen on a binary contract; a zero is a
        # missing quote on the wire, so it is a gap (same rule as traded prices).
        yes_price = _f(t.get("yes_price_dollars"))
        no_price = _f(t.get("no_price_dollars"))
        yes_price = yes_price if yes_price is not None and yes_price > 0 else None
        no_price = no_price if no_price is not None and no_price > 0 else None
        if yes_price is None and no_price is not None:
            yes_price = round(1.0 - no_price, 6)
        taker = str(t.get("taker_side") or "").lower()
        out.append({
            "time": t.get("created_time"),
            "ticker": t.get("ticker"),
            "trade_id": t.get("trade_id"),
            "price": yes_price,
            "no_price": no_price,
            "size": _first(t, "count_fp", "count"),
            "taker_side": taker if taker in ("yes", "no") else None,
            "is_block_trade": bool(t.get("is_block_trade")),
            "source": "kalshi_trade_api",
        })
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


async def fetch_orderbook(client: httpx.AsyncClient, ticker: str) -> dict[str, Any]:
    """Public bid ladder for one market ticker."""
    if not valid_ticker(ticker):
        raise ValueError(f"invalid Kalshi ticker {ticker!r}")
    r = await client.get(f"{KALSHI_BASE}/markets/{ticker}/orderbook")
    r.raise_for_status()
    return parse_orderbook(r.json())


async def fetch_trades(client: httpx.AsyncClient, ticker: str, *, limit: int = 100) -> list[dict[str, Any]]:
    """Recent public prints for one market ticker, newest first as Kalshi returns them."""
    if not valid_ticker(ticker):
        raise ValueError(f"invalid Kalshi ticker {ticker!r}")
    r = await client.get(f"{KALSHI_BASE}/markets/trades",
                         params={"ticker": ticker, "limit": max(1, min(int(limit), 1000))})
    r.raise_for_status()
    return parse_trades(r.json())


__all__ = [
    "KALSHI_BASE", "STATUS_QUERY", "fetch_markets", "fetch_orderbook", "fetch_trades",
    "normalize_market", "parse_markets", "parse_orderbook", "parse_trades", "valid_ticker",
]
