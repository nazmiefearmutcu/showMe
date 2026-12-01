"""Realtime quote snapshot + symbol-resolution routes."""
from __future__ import annotations

import asyncio
import re
from typing import Any

from fastapi import APIRouter, FastAPI, Path as PathParam, Query

from . import AppDeps


def _build_quote_envelope(
    *,
    ok: bool,
    data: dict[str, Any] | None,
    error: str | None,
    synthetic: bool = False,
) -> dict[str, Any]:
    """S07 — wrap a quote result with truthful UI/debug metadata.

    Keeps the legacy ``{ok, data, error}`` keys intact so existing callers
    continue to work; adds the observability fields the UI needs to render
    live / stale / offline state instead of guessing.
    """
    if ok and isinstance(data, dict):
        source_kind = data.get("source")
        return {
            "ok": True,
            "data": data,
            "cache_hit": False,
            "data_state": "ok",
            "transport_state": "snapshot",
            "freshness_ms": 0.0,
            "source_kind": source_kind,
            "degraded": False,
            "synthetic": bool(synthetic),
        }
    return {
        "ok": False,
        "error": error or "quote unavailable",
        "data": None,
        "cache_hit": False,
        "data_state": "unavailable",
        "transport_state": "offline",
        "freshness_ms": None,
        "source_kind": None,
        "degraded": True,
        "synthetic": bool(synthetic),
    }


# A bare US-style ticker: one to five letters and nothing else. Only these
# are called unknown when the listed-company directory has no entry — a
# symbol with a suffix (THYAO.IS, VOD.L), digits, ``=`` or ``^`` belongs to a
# market the directory does not cover.
_PLAIN_TICKER = re.compile(r"[A-Z]{1,5}")
# Text that reads as a company name: letters and spaces, longer than a ticker.
_NAME_LIKE = re.compile(r"[A-Za-z][A-Za-z &'-]{5,}")


def _crypto_matches(text: str, limit: int) -> list[dict[str, Any]]:
    """Coins on the static table whose symbol or name starts with ``text``."""
    from showme.crypto_aliases import CRYPTO_DISPLAY_NAMES, canonical_crypto_pair

    needle = re.sub(r"[^a-z0-9]", "", text.lower())
    if not needle:
        return []
    exact: list[dict[str, Any]] = []
    partial: list[dict[str, Any]] = []
    for base, name in CRYPTO_DISPLAY_NAMES.items():
        base_key = base.lower()
        name_key = re.sub(r"[^a-z0-9]", "", str(name).lower())
        row = {
            "symbol": canonical_crypto_pair(base),
            "name": str(name),
            "exchange": "Crypto",
            "asset_class": "CRYPTO",
        }
        if needle in (base_key, name_key):
            exact.append(row)
        elif base_key.startswith(needle) or name_key.startswith(needle):
            partial.append(row)
    return (exact + partial)[:limit]


def register(app: FastAPI, deps: AppDeps) -> None:
    from showme.server import _canonical_route_symbol, default_asset_class_name
    from showme.symbol_directory import get_directory

    router = APIRouter()

    @router.get("/api/quote/{symbol}")
    async def quote_snapshot(
        symbol: str = PathParam(..., max_length=32, pattern=r"^[A-Za-z0-9._:=\-^]+$"),
    ) -> dict[str, Any]:
        """Fast last-price endpoint used by WATCH and quote streams.

        Per PERF-05 P1: a 5–15 s TTL is applied so concurrent panes
        requesting the same symbol within the window share one upstream
        provider call instead of fanning out N times.

        S07: response now carries truthful metadata —
        ``cache_hit``, ``data_state`` (ok|stale|unavailable),
        ``transport_state`` (snapshot|offline), ``freshness_ms``,
        ``source_kind``, ``degraded`` — so the UI can distinguish a live
        snapshot from a cached or failed one without guessing.
        """
        from showme.quotes import (
            QuoteFetchError,
            fetch_quote_snapshot,
            quote_cache_freshness_ms,
            quote_cache_get,
            quote_cache_set,
        )

        cached = quote_cache_get(symbol)
        if cached is not None:
            # Shallow-copy so cache stays clean — task: "Cached responses
            # must show cache_hit:true without mutating cached data
            # unexpectedly."
            response = dict(cached)
            response["cache_hit"] = True
            response["freshness_ms"] = quote_cache_freshness_ms(symbol)
            return response

        try:
            data = await asyncio.wait_for(fetch_quote_snapshot(symbol), timeout=5)
            payload = _build_quote_envelope(ok=True, data=data, error=None)
            quote_cache_set(symbol, payload)
        except (QuoteFetchError, TimeoutError, asyncio.TimeoutError) as exc:
            payload = _build_quote_envelope(ok=False, data=None, error=str(exc))
            # HNT-16: do NOT cache the error envelope. A single transient
            # network failure used to pin the symbol as "unavailable" for
            # the full positive TTL (5s crypto / 15s equity) — every retry
            # inside the window returned the cached failure with
            # ``cache_hit: true`` without ever touching the provider.
        return payload

    @router.get("/api/symbol/resolve")
    async def resolve_symbol(symbol: str, asset_class: str | None = None) -> dict[str, Any]:
        """Canonical symbol for what the user typed.

        ``known`` says whether a plain US-style ticker is in the listed-
        company directory: ``True`` / ``False``, or ``None`` when the
        symbol is outside the directory's scope (crypto, FX, futures,
        indices, venue-suffixed tickers) or the directory is unavailable.
        A company NAME typed in place of a ticker (``apple``) resolves to
        its ticker on an exact match. ``False`` is advice, not a verdict:
        the directory covers US listings only.
        """
        raw = str(symbol or "").strip()
        directory = get_directory()
        # Load the company directory first (off the loop): the canonical
        # resolver consults it, when loaded, before coin-name discovery.
        usable = bool(raw) and await asyncio.to_thread(directory.ensure_loaded)
        # HNT-09: alias resolution may hit the network — keep it off the loop.
        canonical = await asyncio.to_thread(_canonical_route_symbol, symbol, asset_class)
        inferred = default_asset_class_name(canonical, asset_class)
        known: bool | None = None
        name: str | None = None
        suggestions: list[dict[str, Any]] = []
        in_scope = inferred in {"EQUITY", "ETF"} and not asset_class
        if in_scope and raw:
            if usable:
                entry = directory.lookup(canonical)
                if entry is None:
                    # Not a listed ticker: is it a company name?
                    entry = directory.resolve_name(raw)
                    if entry is not None:
                        canonical = entry.ticker
                if entry is not None:
                    known, name = True, entry.name
                elif _PLAIN_TICKER.fullmatch(canonical) or _NAME_LIKE.fullmatch(raw):
                    known = False
                    suggestions = [e.as_dict() for e in directory.search(raw, 5)]
        return {
            "input": symbol,
            "symbol": canonical,
            "asset_class": inferred,
            "changed": canonical != raw.upper(),
            "known": known,
            "name": name,
            "suggestions": suggestions,
            "directory": directory.status,
        }

    @router.get("/api/symbol/search")
    async def search_symbols(
        q: str = Query("", max_length=64),
        limit: int = Query(8, ge=1, le=25),
        asset_class: str | None = Query(None, max_length=16),
    ) -> dict[str, Any]:
        """Type-ahead for the symbol box: listed companies and known coins.

        Matches a ticker prefix or the start of a company-name word. An
        exact coin (``btc``, ``bitcoin``) is listed first; other coin
        matches follow the companies. ``directory`` reports whether the
        company list could be loaded — an empty result with
        ``unavailable`` means "could not look", not "no such company".

        ``asset_class`` narrows the search to ``EQUITY`` or ``CRYPTO`` (the
        live company directory and coin table). ``FX``, ``ETF`` and ``INDEX``
        search a reviewed catalog (``scope: "catalog"``); a text with no
        catalog row answers ``scope: "not_listed"``. Catalog rows carry no
        prices.
        """
        text = q.strip()
        directory = get_directory()
        wanted = (asset_class or "").strip().upper() or None
        if not text:
            return {"query": q, "results": [], "directory": directory.status}
        if wanted in ("FX", "ETF", "INDEX"):
            # No live directory exists for these classes: answer from the
            # reviewed catalog and say so, or from nothing when no row matches.
            from showme.symbol_catalog import catalog_matches

            rows = catalog_matches(wanted, text, limit)
            return {
                "query": q,
                "results": rows,
                "directory": directory.status,
                "asset_class": wanted,
                "scope": "catalog" if rows else "not_listed",
                "source": "curated catalog (no live directory)",
            }
        if wanted not in (None, "EQUITY", "CRYPTO"):
            return {
                "query": q,
                "results": [],
                "directory": directory.status,
                "asset_class": wanted,
                "scope": "not_listed",
            }
        await asyncio.to_thread(directory.ensure_loaded)
        companies = (
            [] if wanted == "CRYPTO" else [e.as_dict() for e in directory.search(text, limit)]
        )
        coins = [] if wanted == "EQUITY" else _crypto_matches(text, 3)
        needle = re.sub(r"[^a-z0-9]", "", text.lower())
        lead = [
            c
            for c in coins
            if needle
            in (
                c["symbol"].lower().removesuffix("usdt"),
                re.sub(r"[^a-z0-9]", "", c["name"].lower()),
            )
        ]
        # Up to two partial coin matches keep a slot of their own, so a full
        # page of companies ("bit…") cannot push Bitcoin off the list.
        rest = [c for c in coins if c not in lead][:2]
        room = max(0, limit - len(lead) - len(rest))
        results: list[dict[str, Any]] = []
        seen: set[str] = set()
        for row in [*lead, *companies[:room], *rest]:
            if row["symbol"] in seen:
                continue
            seen.add(row["symbol"])
            results.append(row)
        return {
            "query": q,
            "results": results[:limit],
            "directory": directory.status,
            "asset_class": wanted,
            "scope": "listed",
        }

    app.include_router(router)
