"""Shaping of the Awareness v2 sentiment payloads (market regime, positioning, symbol card).

Endpoints (all under ``/v1/markets``):

* ``/sentiment/regime?crypto=BTC,ETH``: market score 0-100 with its components, and one
  block per crypto asset.
* ``/sentiment/positioning``: CFTC COT, CBOE put/call, FINRA short volume and crypto
  derivatives rows.
* ``/sentiment/symbol/{symbol}``: composite score in [-1, 1] and one section per source
  (news, social, short_volume, positioning, insider, attention), each with ``available``
  and ``reason``.

Honesty contract: nothing here invents a value. A block Awareness did not return, an empty
row list, or a failed call is reported with ``status`` and ``reason``; a missing value is
``None``, never zero. Functions that call these helpers pass the result through.
"""

from __future__ import annotations

from typing import Any
from urllib.parse import quote

from .client import AwarenessClient, AwarenessResponse, AwarenessUnavailable

REGIME_CRYPTO: tuple[str, ...] = ("BTC", "ETH")
REGIME_COMPONENT_KEYS: tuple[str, ...] = (
    "key",
    "label",
    "indicator",
    "provider",
    "direction",
    "value",
    "as_of",
    "percentile_1y",
    "z_252",
    "score",
    "used",
    "reason",
)
POSITIONING_CATEGORIES: dict[str, str] = {
    "cot": "CFTC commitments of traders",
    "put_call": "CBOE put/call ratio",
    "short_volume": "FINRA short volume",
    "crypto_derivatives": "crypto derivatives volatility",
}
SYMBOL_SECTIONS: tuple[str, ...] = ("news", "social", "short_volume", "positioning", "insider", "attention")
_SECTION_META_KEYS = frozenset({"available", "reason", "provider", "as_of", "headlines"})


def number(value: Any) -> float | None:
    """A finite real number, or None (bools and strings are not numbers here)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    as_float = float(value)
    return as_float if as_float == as_float and abs(as_float) != float("inf") else None


def regime_block(block: Any) -> dict[str, Any] | None:
    """One market or crypto regime block, or None when Awareness did not return one."""
    if not isinstance(block, dict):
        return None
    components = [
        {key: component.get(key) for key in REGIME_COMPONENT_KEYS}
        for component in (block.get("components") or [])
        if isinstance(component, dict)
    ]
    return {
        "score": number(block.get("score")),
        "label": block.get("label"),
        "components_used": block.get("components_used"),
        "components_total": block.get("components_total"),
        "method": block.get("method"),
        "components": components,
    }


def regime_section(response: AwarenessResponse | None, error: str | None = None) -> dict[str, Any]:
    """Shape ``/sentiment/regime``. ``error`` is the reason Awareness did not answer."""
    if error is not None or response is None:
        return {
            "status": "provider_unavailable",
            "reason": error or "Awareness regime not available",
            "market": None,
            "crypto": {},
            "notes": [],
            "providers": [],
            "generated_at": None,
        }
    body = response.data if isinstance(response.data, dict) else {}
    market = regime_block(body.get("market"))
    crypto_raw = body.get("crypto") if isinstance(body.get("crypto"), dict) else {}
    crypto: dict[str, dict[str, Any]] = {}
    for symbol, block in crypto_raw.items():
        shaped = regime_block(block)
        if shaped is not None:
            crypto[str(symbol)] = shaped
    if market is None or market["score"] is None:
        status, reason = "empty", "Awareness returned no market regime score"
    else:
        status, reason = "ok", None
    return {
        "status": status,
        "reason": reason,
        "market": market,
        "crypto": crypto,
        "notes": list(response.notes),
        "providers": list(response.providers),
        "generated_at": response.generated_at,
    }


def positioning_section(response: AwarenessResponse | None, error: str | None = None) -> dict[str, Any]:
    """Shape ``/sentiment/positioning``. An empty category is unavailable with a reason, not zero."""
    if error is not None or response is None:
        return {
            "status": "provider_unavailable",
            "reason": error or "Awareness positioning not available",
            "sections": {},
            "notes": [],
            "providers": [],
            "generated_at": None,
        }
    body = response.data if isinstance(response.data, dict) else {}
    sections: dict[str, dict[str, Any]] = {}
    for category, label in POSITIONING_CATEGORIES.items():
        raw = body.get(category)
        rows = [row for row in raw if isinstance(row, dict)] if isinstance(raw, list) else []
        if rows:
            sections[category] = {"label": label, "available": True, "reason": None, "rows": rows}
        else:
            sections[category] = {
                "label": label,
                "available": False,
                "reason": f"Awareness returned no {label} rows",
                "rows": [],
            }
    any_available = any(section["available"] for section in sections.values())
    return {
        "status": "ok" if any_available else "empty",
        "reason": None if any_available else "Awareness returned no positioning rows",
        "sections": sections,
        "notes": list(response.notes),
        "providers": list(response.providers),
        "generated_at": response.generated_at,
    }


def symbol_card(response: AwarenessResponse | None, error: str | None = None) -> dict[str, Any]:
    """Shape ``/sentiment/symbol/{symbol}``: composite plus every section with its reason."""
    if error is not None or response is None:
        return {
            "status": "provider_unavailable",
            "reason": error or "Awareness symbol sentiment not available",
            "as_of": None,
            "variants": [],
            "composite": None,
            "sections": {},
            "available_sections": 0,
            "notes": [],
            "providers": [],
        }
    body = response.data if isinstance(response.data, dict) else {}
    raw_sections = body.get("sections") if isinstance(body.get("sections"), dict) else {}
    names = list(SYMBOL_SECTIONS) + [name for name in raw_sections if name not in SYMBOL_SECTIONS]
    sections: dict[str, dict[str, Any]] = {}
    for name in names:
        raw = raw_sections.get(name)
        if not isinstance(raw, dict):
            sections[name] = {
                "available": False,
                "reason": "Awareness did not return this section",
                "provider": None,
                "as_of": None,
                "data": {},
            }
            continue
        available = raw.get("available") is True
        reason = None if available else (raw.get("reason") or "Awareness reported the section unavailable")
        sections[name] = {
            "available": available,
            "reason": reason,
            "provider": raw.get("provider"),
            "as_of": raw.get("as_of") or raw.get("window_end") or raw.get("latest_at"),
            "data": {key: value for key, value in raw.items() if key not in _SECTION_META_KEYS},
        }
    composite_raw = body.get("composite") if isinstance(body.get("composite"), dict) else {}
    score = number(composite_raw.get("score"))
    composite = {
        "score": score,
        "label": composite_raw.get("label") if score is not None else None,
        "used": list(composite_raw.get("used") or []),
        "method": composite_raw.get("method"),
        "reason": None if score is not None else "no available directional signal for this symbol",
    }
    return {
        "status": "ok" if score is not None else "empty",
        "reason": composite["reason"],
        "as_of": body.get("as_of"),
        "variants": list(body.get("variants") or []),
        "composite": composite,
        "sections": sections,
        "available_sections": sum(1 for section in sections.values() if section["available"]),
        "notes": list(response.notes),
        "providers": list(response.providers),
    }


async def fetch_regime(client: AwarenessClient, crypto: tuple[str, ...] = REGIME_CRYPTO) -> dict[str, Any]:
    try:
        response = await client.get("/sentiment/regime", {"crypto": ",".join(crypto)} if crypto else None)
    except AwarenessUnavailable as exc:
        return regime_section(None, exc.reason)
    return regime_section(response)


async def fetch_positioning(client: AwarenessClient, symbols: str | None = None) -> dict[str, Any]:
    try:
        response = await client.get("/sentiment/positioning", {"symbols": symbols} if symbols else None)
    except AwarenessUnavailable as exc:
        return positioning_section(None, exc.reason)
    return positioning_section(response)


async def fetch_symbol_card(client: AwarenessClient, symbol: str) -> dict[str, Any]:
    try:
        response = await client.get(f"/sentiment/symbol/{quote(symbol, safe='.-')}")
    except AwarenessUnavailable as exc:
        return symbol_card(None, exc.reason)
    return symbol_card(response)
