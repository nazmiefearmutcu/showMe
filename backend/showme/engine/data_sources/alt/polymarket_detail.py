"""Polymarket market-detail data: CLOB book / price history and Data API feeds.

All endpoints are public and keyless:
    Gamma   https://gamma-api.polymarket.com/markets/slug/{slug}
    CLOB    https://clob.polymarket.com/book, /prices-history
    Data    https://data-api.polymarket.com/trades, /v2/holders, /v1/leaderboard

Parsers are pure functions: they accept the decoded JSON and return normalised
rows. Any field the provider does not send becomes None (a gap), never a zero,
and malformed levels or points are dropped rather than repaired.
"""

from __future__ import annotations

import json
import time
from datetime import datetime, timezone
from typing import Any

import httpx

GAMMA_BASE = "https://gamma-api.polymarket.com"
CLOB_BASE = "https://clob.polymarket.com"
DATA_BASE = "https://data-api.polymarket.com"
# The v1 Data API is retired (it answers "Data API v1 has been retired"). Holders
# now live under /v2 and take ``condition`` instead of ``market``.
DATA_V2_BASE = "https://data-api.polymarket.com/v2"

# UI interval -> (CLOB interval, fidelity in minutes). Fidelity keeps roughly
# 60-400 points per window so the chart stays readable.
HISTORY_INTERVALS: dict[str, tuple[str, int]] = {
    "1h": ("1h", 1),
    "6h": ("6h", 5),
    "1d": ("1d", 15),
    "1w": ("1w", 60),
    "1m": ("1m", 240),
    "max": ("max", 1440),
}
LEADERBOARD_PERIODS = {"day", "week", "month", "all"}
LEADERBOARD_SORTS = {"pnl": "PNL", "vol": "VOL"}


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


def _as_list(value: Any) -> list[Any]:
    if isinstance(value, list):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except ValueError:
            return []
        return parsed if isinstance(parsed, list) else []
    return []


def iso_from_epoch(value: Any) -> str | None:
    """Epoch seconds or milliseconds to ISO-8601 UTC, or None."""
    num = _f(value)
    if num is None or num <= 0:
        return None
    if num > 1e11:  # milliseconds
        num = num / 1000.0
    try:
        return datetime.fromtimestamp(num, tz=timezone.utc).isoformat()
    except (OverflowError, OSError, ValueError):
        return None


def token_ids(market: dict[str, Any]) -> list[str]:
    """CLOB token ids in outcome order (index 0 is the first outcome)."""
    return [str(t) for t in _as_list(market.get("clobTokenIds")) if t not in (None, "")]


def outcome_labels(market: dict[str, Any]) -> list[str]:
    return [str(o) for o in _as_list(market.get("outcomes"))]


def _empty_book() -> dict[str, Any]:
    return {
        "bids": [], "asks": [], "best_bid": None, "best_ask": None, "mid": None,
        "spread": None, "microprice": None, "imbalance_top10": None,
        "tick_size": None, "last_trade_price": None, "as_of": None,
    }


def parse_book(payload: Any) -> dict[str, Any]:
    """Normalise a CLOB /book response into sorted levels and top-of-book stats."""
    if not isinstance(payload, dict):
        return _empty_book()

    def levels(key: str) -> list[dict[str, float]]:
        out: list[dict[str, float]] = []
        for lvl in payload.get(key) or []:
            if not isinstance(lvl, dict):
                continue
            price, size = _f(lvl.get("price")), _f(lvl.get("size"))
            if price is None or size is None or size <= 0 or not 0 <= price <= 1:
                continue
            out.append({"price": price, "size": size})
        return out

    bids = sorted(levels("bids"), key=lambda x: x["price"], reverse=True)
    asks = sorted(levels("asks"), key=lambda x: x["price"])
    best_bid = bids[0]["price"] if bids else None
    best_ask = asks[0]["price"] if asks else None
    bid_size = bids[0]["size"] if bids else None
    ask_size = asks[0]["size"] if asks else None
    mid = spread = microprice = None
    if best_bid is not None and best_ask is not None:
        mid = round((best_bid + best_ask) / 2.0, 6)
        spread = round(best_ask - best_bid, 6)
        if bid_size and ask_size:
            microprice = round((best_ask * bid_size + best_bid * ask_size) / (bid_size + ask_size), 6)
    bid_depth = sum(x["size"] for x in bids[:10])
    ask_depth = sum(x["size"] for x in asks[:10])
    total = bid_depth + ask_depth
    imbalance = round((bid_depth - ask_depth) / total, 4) if total > 0 else None
    return {
        "bids": bids,
        "asks": asks,
        "best_bid": best_bid,
        "best_ask": best_ask,
        "mid": mid,
        "spread": spread,
        "microprice": microprice,
        "imbalance_top10": imbalance,
        "tick_size": _f(payload.get("tick_size")),
        "last_trade_price": _f(payload.get("last_trade_price")),
        "as_of": iso_from_epoch(payload.get("timestamp")),
    }


def parse_history(payload: Any) -> list[dict[str, float | None]]:
    """CLOB /prices-history to [{t: epoch ms, v: price in [0, 1]}] sorted by time."""
    rows = payload.get("history") if isinstance(payload, dict) else payload
    points: list[dict[str, float | None]] = []
    for item in rows or []:
        if not isinstance(item, dict):
            continue
        ts, price = _f(item.get("t")), _f(item.get("p"))
        if ts is None or price is None or not 0 <= price <= 1:
            continue
        points.append({"t": ts * 1000.0 if ts < 1e11 else ts, "v": price})
    points.sort(key=lambda p: p["t"])
    return points


def _trader(item: dict[str, Any]) -> str | None:
    name = item.get("pseudonym") or item.get("name")
    if name:
        return str(name)
    wallet = item.get("proxyWallet") or item.get("proxy_wallet")
    if wallet:
        w = str(wallet)
        return f"{w[:6]}...{w[-4:]}" if len(w) > 12 else w
    return None


def parse_trades(payload: Any) -> list[dict[str, Any]]:
    """Data API /trades to normalised prints, newest first."""
    out: list[dict[str, Any]] = []
    for item in payload if isinstance(payload, list) else []:
        if not isinstance(item, dict):
            continue
        price, size = _f(item.get("price")), _f(item.get("size"))
        if price is None or size is None:
            continue
        side_raw = str(item.get("side") or "").upper()
        side = "buy" if side_raw == "BUY" else "sell" if side_raw == "SELL" else None
        ts = _f(item.get("timestamp"))
        out.append({
            "t": ts * 1000.0 if ts is not None and ts < 1e11 else ts,
            "price": price,
            "size": size,
            "side": side,
            "outcome": item.get("outcome"),
            "trader": _trader(item),
            "id": item.get("transactionHash"),
            "source": "Data API",
        })
    out.sort(key=lambda r: r["t"] or 0, reverse=True)
    return out


def parse_holders(payload: Any) -> dict[str, list[dict[str, Any]]]:
    """Data API holders to {"<outcome_index>": [holder rows, largest first]}.

    v2 wraps one block per token under ``data``; the legacy v1 shape was a bare
    list. Each block carries its holders. Rows with no positive amount are
    dropped. Per-outcome lists stay separate so the UI can show a YES and NO
    split. ``include_pnl=true`` adds PnL fields; a missing one is a gap (None).
    """
    if isinstance(payload, dict):
        blocks = payload.get("data") if isinstance(payload.get("data"), list) else []
    else:
        blocks = payload if isinstance(payload, list) else []
    result: dict[str, list[dict[str, Any]]] = {}
    for block_pos, block in enumerate(blocks):
        if not isinstance(block, dict):
            continue
        # A row without its own outcome index takes the block's, then the block's
        # position. Defaulting every such row to outcome 0 would file NO holders
        # under YES and corrupt the split.
        block_idx = _f(block.get("outcome_index", block.get("outcomeIndex")))
        fallback_idx = block_idx if block_idx is not None else float(block_pos)
        for holder in block.get("holders") or []:
            if not isinstance(holder, dict):
                continue
            amount = _f(holder.get("amount"))
            if amount is None or amount <= 0:
                continue
            idx = _f(holder.get("outcome_index", holder.get("outcomeIndex")))
            outcome_index = int(idx if idx is not None else fallback_idx)
            result.setdefault(str(outcome_index), []).append({
                "trader": _trader(holder) or "anonymous",
                "amount": amount,
                "avg_price": _f(holder.get("avg_price", holder.get("avgPrice"))),
                "pnl": _f(holder.get("total_pnl")),
                "realized_pnl": _f(holder.get("realized_pnl")),
                "unrealized_pnl": _f(holder.get("unrealized_pnl")),
                "outcome_index": outcome_index,
            })
    for rows in result.values():
        rows.sort(key=lambda r: r["amount"], reverse=True)
    return result


def concentration(amounts: list[float]) -> dict[str, float | None]:
    """Top-10 share (percent) and Herfindahl index (0 to 10000) of the sizes."""
    positive = [a for a in amounts if a > 0]
    total = sum(positive)
    if total <= 0:
        return {"top10_share_pct": None, "hhi": None}
    shares = sorted((a / total for a in positive), reverse=True)
    top10 = sum(shares[:10]) * 100.0
    hhi = sum((s * 100.0) ** 2 for s in shares)
    return {"top10_share_pct": round(top10, 2), "hhi": round(hhi, 1)}


def parse_leaderboard(payload: Any) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for item in payload if isinstance(payload, list) else []:
        if not isinstance(item, dict):
            continue
        rank = _f(item.get("rank"))
        vol = _f(item.get("vol"))
        if vol is None:
            vol = _f(item.get("volume"))
        trades = item.get("numTrades")
        if trades is None:
            trades = item.get("trades")
        rows.append({
            "rank": int(rank) if rank is not None else len(rows) + 1,
            "trader": _trader({**item, "pseudonym": item.get("userName") or item.get("pseudonym")}) or "anonymous",
            "wallet": item.get("proxyWallet"),
            "pnl": _f(item.get("pnl")),
            "volume": vol,
            "trades": _f(trades),
        })
    return rows


async def fetch_json(client: httpx.AsyncClient, url: str, params: dict[str, Any]) -> Any:
    r = await client.get(url, params=params)
    r.raise_for_status()
    return r.json()


async def fetch_market(client: httpx.AsyncClient, slug: str) -> dict[str, Any]:
    payload = await fetch_json(client, f"{GAMMA_BASE}/markets/slug/{slug}", {})
    return payload if isinstance(payload, dict) else {}


async def fetch_book(client: httpx.AsyncClient, token_id: str) -> dict[str, Any]:
    return parse_book(await fetch_json(client, f"{CLOB_BASE}/book", {"token_id": token_id}))


async def fetch_history(client: httpx.AsyncClient, token_id: str, interval: str) -> list[dict[str, Any]]:
    clob_interval, fidelity = HISTORY_INTERVALS[interval]
    payload = await fetch_json(client, f"{CLOB_BASE}/prices-history", {
        "market": token_id, "interval": clob_interval, "fidelity": fidelity,
    })
    return parse_history(payload)


TRADES_LIMIT = 500


async def fetch_trades(client: httpx.AsyncClient, condition_id: str, limit: int = TRADES_LIMIT) -> list[dict[str, Any]]:
    return parse_trades(await fetch_json(client, f"{DATA_BASE}/trades", {
        "market": condition_id, "limit": limit,
    }))


async def fetch_holders(client: httpx.AsyncClient, condition_id: str, limit: int = 20) -> dict[str, list[dict[str, Any]]]:
    return parse_holders(await fetch_json(client, f"{DATA_V2_BASE}/holders", {
        "condition": condition_id, "limit": limit, "include_pnl": "true",
    }))


async def fetch_leaderboard(client: httpx.AsyncClient, period: str, order: str, limit: int = 25) -> list[dict[str, Any]]:
    return parse_leaderboard(await fetch_json(client, f"{DATA_BASE}/v1/leaderboard", {
        "category": "OVERALL", "timePeriod": period.upper(),
        "orderBy": LEADERBOARD_SORTS[order], "limit": limit,
    }))
def parse_related(event: Any, slug: str) -> list[dict[str, Any]]:
    """Sibling markets of one event (the market itself is excluded)."""
    if not isinstance(event, dict):
        return []
    out: list[dict[str, Any]] = []
    for m in _as_list(event.get("markets")):
        if not isinstance(m, dict) or not m.get("slug") or m.get("slug") == slug:
            continue
        prices = [_f(p) for p in _as_list(m.get("outcomePrices"))]
        yes = prices[0] if prices else None
        out.append({
            "slug": str(m.get("slug")),
            "question": m.get("question"),
            "yes_price": yes,
            "implied_prob": round(yes * 100.0, 4) if yes is not None else None,
            "volume": _f(m.get("volume")),
            "liquidity": _f(m.get("liquidity")),
            "end_date": m.get("endDate"),
            "closed": m.get("closed"),
        })
    return out


_CONTROL = {chr(c) for c in range(0, 32) if chr(c) not in "\n"}


def _plain_text(value: Any, limit: int = 600) -> str | None:
    """Comment body as plain text: control characters dropped, length capped."""
    if not isinstance(value, str):
        return None
    text = "".join(ch for ch in value if ch not in _CONTROL).strip()
    if not text:
        return None
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _author(item: dict[str, Any]) -> str | None:
    profile = item.get("profile") if isinstance(item.get("profile"), dict) else {}
    name = profile.get("pseudonym") or profile.get("name")
    if isinstance(name, str) and name.strip():
        return name.strip()[:40]
    addr = item.get("userAddress")
    if isinstance(addr, str) and len(addr) > 12:
        return f"{addr[:6]}…{addr[-4:]}"
    return None


def parse_comments(payload: Any) -> list[dict[str, Any]]:
    """Normalised event comments. Bodies are plain text; authors are shortened."""
    items = payload if isinstance(payload, list) else (
        payload.get("data") if isinstance(payload, dict) else None
    )
    out: list[dict[str, Any]] = []
    for item in items if isinstance(items, list) else []:
        if not isinstance(item, dict):
            continue
        body = _plain_text(item.get("body"))
        if body is None:
            continue
        out.append({
            "id": str(item.get("id")) if item.get("id") is not None else None,
            "body": body,
            "author": _author(item),
            "created_at": item.get("createdAt"),
            "likes": _f(item.get("reactionCount")),
        })
    return out


async def fetch_event(client: httpx.AsyncClient, event_id: str) -> dict[str, Any]:
    payload = await fetch_json(client, f"{GAMMA_BASE}/events/{event_id}", {})
    return payload if isinstance(payload, dict) else {}


COMMENT_TTL_SECONDS = 60.0
_COMMENT_CACHE_MAX = 256
_comment_cache: dict[str, tuple[float, list[dict[str, Any]]]] = {}


def clear_comment_cache() -> None:
    _comment_cache.clear()


async def fetch_comments(client: httpx.AsyncClient, event_id: str, limit: int = 20) -> list[dict[str, Any]]:
    """Event comments, plain text. One upstream request per event per COMMENT_TTL_SECONDS.

    Repeated panel renders inside the window are served from memory, so the
    public Gamma endpoint is not hit on every render (rate limit by design).
    """
    key = f"{event_id}:{limit}"
    now = time.monotonic()
    hit = _comment_cache.get(key)
    if hit is not None and now - hit[0] < COMMENT_TTL_SECONDS:
        return [dict(row) for row in hit[1]]
    rows = parse_comments(await fetch_json(client, f"{GAMMA_BASE}/comments", {
        "parent_entity_type": "Event", "parent_entity_id": event_id,
        "limit": limit, "order": "createdAt", "ascending": "false",
    }))
    if len(_comment_cache) >= _COMMENT_CACHE_MAX:
        _comment_cache.pop(next(iter(_comment_cache)))
    _comment_cache[key] = (now, rows)
    return [dict(row) for row in rows]


__all__ = [
    "CLOB_BASE", "DATA_BASE", "GAMMA_BASE", "HISTORY_INTERVALS", "LEADERBOARD_PERIODS", "TRADES_LIMIT",
    "LEADERBOARD_SORTS", "concentration", "clear_comment_cache", "fetch_book", "fetch_comments", "fetch_event",
    "fetch_holders", "fetch_history", "fetch_leaderboard", "fetch_market", "fetch_trades",
    "iso_from_epoch", "outcome_labels", "parse_book", "parse_comments", "parse_history",
    "parse_holders", "parse_leaderboard", "parse_related", "parse_trades", "token_ids",
]
