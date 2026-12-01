"""Supply history for one CoinGecko asset (keyless public endpoints).

    GET https://api.coingecko.com/api/v3/coins/{id}/market_chart  (price, market cap)
    GET https://api.coingecko.com/api/v3/coins/{id}               (supply snapshot)

CoinGecko does not publish a supply time series on the keyless tier. The
history here is *implied* circulating supply = market cap / price, per
timestamp, and is labelled derived. Burn history is not provided by a free
source wired into showMe, so it is never shown (a gap, not zero).

Parsers are pure. A missing value is None, never 0.
"""

from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any

import httpx

from showme.engine.data_sources.crypto.coingecko_adapter import CoinGeckoAdapter

COINGECKO_BASE = "https://api.coingecko.com/api/v3"
SUPPLY_DAYS = ("30", "90", "365", "max")
_SYMBOL = re.compile(r"^[A-Za-z0-9][A-Za-z0-9\-]{0,39}$")


class SupplyNotFound(LookupError):
    """CoinGecko does not know this asset."""


def valid_symbol(value: str) -> bool:
    return bool(_SYMBOL.match(value or ""))


def coin_id(symbol: str) -> str:
    return CoinGeckoAdapter._to_id(symbol.strip())


def parse_market_chart(payload: Any) -> list[dict[str, Any]]:
    """Points keyed by timestamp: price, market cap and the implied supply."""
    if not isinstance(payload, dict):
        return []
    prices = payload.get("prices") if isinstance(payload.get("prices"), list) else []
    caps = {
        int(p[0]): _num(p[1])
        for p in (payload.get("market_caps") or [])
        if isinstance(p, list) and len(p) >= 2 and _num(p[0]) is not None
    }
    out: list[dict[str, Any]] = []
    for p in prices:
        if not isinstance(p, list) or len(p) < 2:
            continue
        ts = _num(p[0])
        if ts is None:
            continue
        ms = int(ts)
        price = _num(p[1])
        cap = caps.get(ms)
        implied = round(cap / price, 4) if (cap and price and price > 0) else None
        out.append({
            "t": ms,
            "date": datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).date().isoformat(),
            "price_usd": price,
            "market_cap_usd": cap,
            "implied_circulating": implied,
        })
    out.sort(key=lambda r: r["t"])
    return out


def parse_snapshot(payload: Any) -> dict[str, Any]:
    """Supply fields from the coin detail. Missing fields are None."""
    market = payload.get("market_data") if isinstance(payload, dict) else None
    market = market if isinstance(market, dict) else {}
    return {
        "name": payload.get("name") if isinstance(payload, dict) else None,
        "symbol": str(payload.get("symbol") or "").upper() if isinstance(payload, dict) else None,
        "circulating_supply": _num(market.get("circulating_supply")),
        "total_supply": _num(market.get("total_supply")),
        "max_supply": _num(market.get("max_supply")),
    }


async def fetch_market_chart(client: httpx.AsyncClient, cg_id: str, days: str) -> Any:
    r = await client.get(f"{COINGECKO_BASE}/coins/{cg_id}/market_chart",
                         params={"vs_currency": "usd", "days": days})
    if r.status_code == 404:
        raise SupplyNotFound(cg_id)
    r.raise_for_status()
    return r.json()


async def fetch_snapshot(client: httpx.AsyncClient, cg_id: str) -> Any:
    r = await client.get(f"{COINGECKO_BASE}/coins/{cg_id}", params={
        "localization": "false", "tickers": "false", "market_data": "true",
        "community_data": "false", "developer_data": "false", "sparkline": "false",
    })
    if r.status_code == 404:
        raise SupplyNotFound(cg_id)
    r.raise_for_status()
    return r.json()


def _num(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    if out != out or out in (float("inf"), float("-inf")):
        return None
    return out


def as_of_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


__all__ = [
    "SUPPLY_DAYS", "SupplyNotFound", "coin_id", "fetch_market_chart", "fetch_snapshot",
    "parse_market_chart", "parse_snapshot", "valid_symbol",
]
