"""Manifold Markets public API adapter (keyless, play money).

Used by PMHL as the second prediction-market source. Manifold markets are played with play money
(M$), so every row is labelled as such and never presented as a real-money price. Only binary
markets are listed: their ``probability`` is the yes probability between 0 and 1.

Endpoints used (public, no key):
  GET /v0/search-markets   open binary markets, sorted by liquidity
  GET /v0/bets             bets on one market; each bet carries ``probAfter`` and ``createdTime``
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

import httpx

MANIFOLD_BASE = "https://api.manifold.markets/v0"
MANIFOLD_MARKET_URL = "https://manifold.markets"
_MAX_MARKETS = 100
_MAX_BETS = 1000


def _to_float(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number != number or number in (float("inf"), float("-inf")):
        return None
    return number


def _iso_ms(value: Any) -> str | None:
    ms = _to_float(value)
    if ms is None:
        return None
    try:
        return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).isoformat()
    except (OverflowError, OSError, ValueError):
        return None


def shape_market(row: dict[str, Any]) -> dict[str, Any] | None:
    """One Manifold market in the shared prediction-market row shape, or None when it is not a usable binary market."""
    if not isinstance(row, dict) or row.get("outcomeType") != "BINARY":
        return None
    question = str(row.get("question") or "").strip()
    market_id = str(row.get("id") or "").strip()
    if not question or not market_id:
        return None
    probability = _to_float(row.get("probability"))
    if probability is not None and not (0.0 <= probability <= 1.0):
        probability = None
    return {
        "source": "manifold",
        "market_id": market_id,
        "question": question,
        "url": row.get("url") or f"{MANIFOLD_MARKET_URL}/{row.get('creatorUsername') or 'market'}/{row.get('slug') or market_id}",
        "yes_probability": round(probability, 6) if probability is not None else None,
        "volume": _to_float(row.get("volume")),
        "liquidity": _to_float(row.get("totalLiquidity")),
        "end_date": _iso_ms(row.get("closeTime")),
        "resolved": bool(row.get("isResolved")),
        "currency": "M$ (play money)",
    }


async def fetch_open_markets(client: httpx.AsyncClient, *, limit: int = _MAX_MARKETS, timeout: float = 8.0) -> list[dict[str, Any]]:
    """Open binary markets sorted by liquidity. Raises httpx errors so the caller can name the failure."""
    resp = await client.get(
        f"{MANIFOLD_BASE}/search-markets",
        params={
            "term": "",
            "filter": "open",
            "sort": "liquidity",
            "limit": max(1, min(int(limit), _MAX_MARKETS)),
            "contractType": "BINARY",
        },
        timeout=timeout,
    )
    resp.raise_for_status()
    payload = resp.json()
    if not isinstance(payload, list):
        raise ValueError("Manifold answered an unexpected shape")
    out: list[dict[str, Any]] = []
    for row in payload:
        shaped = shape_market(row)
        if shaped is not None:
            out.append(shaped)
    return out


async def fetch_probability_history(
    client: httpx.AsyncClient, market_id: str, *, timeout: float = 8.0
) -> list[dict[str, Any]]:
    """Probability after each bet on one market as ``{t: epoch_ms, p: 0..1}``, oldest first."""
    resp = await client.get(
        f"{MANIFOLD_BASE}/bets",
        params={"contractId": market_id, "limit": _MAX_BETS},
        timeout=timeout,
    )
    resp.raise_for_status()
    payload = resp.json()
    if not isinstance(payload, list):
        raise ValueError("Manifold answered an unexpected shape")
    points: list[dict[str, Any]] = []
    for bet in payload:
        if not isinstance(bet, dict):
            continue
        t = _to_float(bet.get("createdTime"))
        p = _to_float(bet.get("probAfter"))
        if t is None or p is None or not (0.0 <= p <= 1.0):
            continue
        points.append({"t": int(t), "p": round(p, 6)})
    points.sort(key=lambda x: x["t"])
    return points
