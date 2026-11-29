"""Prediction markets linked to headlines (PMHL).

Two keyless public sources feed one pool of open binary markets:

* Polymarket (real money): the same Gamma markets POLY reads. Rows are shaped by POLY's own
  ``_shape_market``, so the numbers match the POLY pane exactly.
* Manifold (play money): open binary markets from the public Manifold API.

Headlines are matched to market questions on shared distinctive words. A headline and a market
match only when at least ``MIN_SHARED_TERMS`` content words are shared, so one common word never
links a market to a story. Each match names the words it matched on.

Probability history: Polymarket's public price history (CLOB) and Manifold's bet history. A market
whose history is not returned carries ``history: null`` with the reason; it is never filled in.
Output is market-implied odds, not a forecast of record.
"""

from __future__ import annotations

import asyncio
import json
import re
import time
from datetime import datetime, timezone
from typing import Any

import httpx

from showme.engine.data_sources.alt import manifold_adapter
from showme.engine.functions.misc import poly

POLYMARKET_CLOB_HISTORY_URL = "https://clob.polymarket.com/prices-history"
POLYMARKET_MARKET_URL = "https://polymarket.com/event"
POOL_TTL_S = 300.0
HISTORY_TTL_S = 600.0
MIN_SHARED_TERMS = 2
MAX_HEADLINES = 50
MAX_HEADLINE_CHARS = 300
MAX_MATCHES = 8
HISTORY_POINTS = 120
HISTORY_CONCURRENCY = 4
HISTORY_TIMEOUT_S = 8.0

POLY_CURRENCY = "USD (real money)"
MANIFOLD_CURRENCY = "M$ (play money)"

_STOP = frozenset(
    """
    a an and are as at be been but by can could did do does for from has have how in into is it its
    just may more most new no not of on or out over says say said than that the their them then there
    these they this to was we were what when which who will with would after before about against
    amid among between down during off up under until while also get gets got has had here news
    report reports week year years day days today first last next top set sets amid
    """.split()
)
_WORD = re.compile(r"[a-z][a-z0-9']{2,}")

_pool_cache: dict[str, Any] = {"at": 0.0, "markets": None, "sources": None}
_history_cache: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}


def reset_cache() -> None:
    _pool_cache.update({"at": 0.0, "markets": None, "sources": None})
    _history_cache.clear()


def tokens(text: str) -> set[str]:
    """Distinctive lowercase words of a headline or question (stop words and short words removed)."""
    out: set[str] = set()
    for raw in _WORD.findall(str(text or "").lower()):
        word = raw.strip("'")
        if len(word) >= 3 and word not in _STOP:
            out.add(word)
    return out


def clean_headlines(value: Any) -> list[str]:
    """Trimmed, non-empty headlines, capped in count and length. Non-strings are dropped."""
    if not isinstance(value, (list, tuple)):
        return []
    out: list[str] = []
    for item in value:
        if not isinstance(item, str):
            continue
        text = item.strip()[:MAX_HEADLINE_CHARS]
        if text:
            out.append(text)
        if len(out) >= MAX_HEADLINES:
            break
    return out


def match_headlines(
    markets: list[dict[str, Any]],
    headlines: list[str],
    *,
    min_shared: int = MIN_SHARED_TERMS,
    limit: int = MAX_MATCHES,
) -> list[dict[str, Any]]:
    """Link markets to headlines. Each market keeps its best headline; ranked by shared words, then volume."""
    head_tokens = [tokens(h) for h in headlines]
    matches: list[dict[str, Any]] = []
    for market in markets:
        q_tokens = tokens(market.get("question") or "")
        if not q_tokens:
            continue
        best_idx = -1
        best_shared: set[str] = set()
        for idx, h_tokens in enumerate(head_tokens):
            shared = q_tokens & h_tokens
            if len(shared) > len(best_shared):
                best_idx, best_shared = idx, shared
        if best_idx < 0 or len(best_shared) < min_shared:
            continue
        matches.append({
            **market,
            "matched_terms": sorted(best_shared)[:6],
            "match_score": len(best_shared),
            "headline_index": best_idx,
            "headline": headlines[best_idx],
        })
    matches.sort(key=lambda m: (-m["match_score"], -(m.get("volume") or 0.0), m["question"]))
    return matches[:limit]


def _parse_list(value: Any) -> list[Any]:
    if isinstance(value, list):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except ValueError:
            return []
        return parsed if isinstance(parsed, list) else []
    return []


def shape_polymarket(raw: dict[str, Any]) -> dict[str, Any] | None:
    """A Polymarket Gamma row in the shared shape, reusing POLY's shaping. None for closed or past markets."""
    if not isinstance(raw, dict):
        return None
    shaped = poly._shape_market(raw)
    question = str(raw.get("question") or "").strip()
    if not question or raw.get("closed") is True or raw.get("active") is False:
        return None
    if poly._is_past(shaped.get("end_date")):
        return None
    yes = shaped.get("yes_price")
    if yes is None:
        return None
    token_ids = _parse_list(raw.get("clobTokenIds"))
    slug = shaped.get("slug")
    return {
        "source": "polymarket",
        "market_id": str(raw.get("id") or slug or question),
        "question": question,
        "url": f"{POLYMARKET_MARKET_URL}/{slug}" if slug else None,
        "yes_probability": yes,
        "volume": shaped.get("volume"),
        "liquidity": shaped.get("liquidity"),
        "end_date": shaped.get("end_date"),
        "resolved": bool(shaped.get("resolved")),
        "currency": POLY_CURRENCY,
        "history_token": str(token_ids[0]) if token_ids else None,
    }


async def _polymarket_rows() -> list[dict[str, Any]]:
    """Raw open Polymarket markets from the keyless Gamma feed (POLY's own fetch)."""
    return await poly._fetch_gamma_markets(None, limit=100, active=True, closed=False)


async def _manifold_rows(client: httpx.AsyncClient) -> list[dict[str, Any]]:
    return await manifold_adapter.fetch_open_markets(client)


async def load_pool(client: httpx.AsyncClient | None = None) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Open binary markets from both sources and one status row per source. Cached for POOL_TTL_S."""
    now = time.monotonic()
    if _pool_cache["markets"] is not None and now - _pool_cache["at"] < POOL_TTL_S:
        return list(_pool_cache["markets"]), list(_pool_cache["sources"])

    markets: list[dict[str, Any]] = []
    sources: list[dict[str, Any]] = []
    try:
        raw_rows = await asyncio.wait_for(_polymarket_rows(), timeout=10.0)
        shaped = [s for s in (shape_polymarket(r) for r in raw_rows) if s is not None]
        markets.extend(shaped)
        sources.append({"id": "polymarket", "status": "ok", "count": len(shaped), "reason": None})
    except Exception as exc:  # noqa: BLE001 - a named source failure, never a silent empty list
        sources.append({"id": "polymarket", "status": "error", "count": None,
                        "reason": str(exc) or type(exc).__name__})

    owns = client is None
    http = client or httpx.AsyncClient(timeout=httpx.Timeout(10.0, connect=6.0))
    try:
        try:
            rows = await asyncio.wait_for(_manifold_rows(http), timeout=10.0)
            markets.extend(rows)
            sources.append({"id": "manifold", "status": "ok", "count": len(rows), "reason": None})
        except Exception as exc:  # noqa: BLE001
            sources.append({"id": "manifold", "status": "error", "count": None,
                            "reason": str(exc) or type(exc).__name__})
    finally:
        if owns:
            await http.aclose()

    if any(s["status"] == "ok" for s in sources):
        _pool_cache.update({"at": now, "markets": list(markets), "sources": list(sources)})
    return markets, sources


def _downsample(points: list[dict[str, Any]], limit: int = HISTORY_POINTS) -> list[dict[str, Any]]:
    if len(points) <= limit:
        return points
    step = len(points) / float(limit)
    picked = [points[min(len(points) - 1, int(i * step))] for i in range(limit)]
    if picked[-1] is not points[-1]:
        picked[-1] = points[-1]
    return picked


def _iso_from_ms(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000.0, tz=timezone.utc).isoformat()


async def _polymarket_history(client: httpx.AsyncClient, token: str) -> list[dict[str, Any]]:
    resp = await client.get(
        POLYMARKET_CLOB_HISTORY_URL,
        params={"market": token, "interval": "1w", "fidelity": 60},
        timeout=HISTORY_TIMEOUT_S,
    )
    resp.raise_for_status()
    payload = resp.json()
    rows = payload.get("history") if isinstance(payload, dict) else None
    if not isinstance(rows, list):
        raise ValueError("Polymarket history answered an unexpected shape")
    points: list[dict[str, Any]] = []
    for item in rows:
        if not isinstance(item, dict):
            continue
        try:
            t = int(float(item["t"])) * 1000
            p = float(item["p"])
        except (KeyError, TypeError, ValueError):
            continue
        if 0.0 <= p <= 1.0:
            points.append({"t": t, "p": round(p, 6)})
    points.sort(key=lambda x: x["t"])
    return points


async def history_for(market: dict[str, Any], client: httpx.AsyncClient) -> dict[str, Any]:
    """Probability history for one market, or null with the reason. Cached for HISTORY_TTL_S."""
    key = (market["source"], str(market["market_id"]))
    now = time.monotonic()
    hit = _history_cache.get(key)
    if hit and now - hit[0] < HISTORY_TTL_S:
        return hit[1]

    fetched_at = datetime.now(timezone.utc).isoformat()
    try:
        if market["source"] == "polymarket":
            token = market.get("history_token")
            if not token:
                value = {"points": [], "fetched_at": None, "reason": "Polymarket did not return a price token for this market."}
                _history_cache[key] = (now, value)
                return value
            raw = await asyncio.wait_for(_polymarket_history(client, token), timeout=HISTORY_TIMEOUT_S + 2)
            label = "Polymarket price history (CLOB)"
        else:
            raw = await asyncio.wait_for(
                manifold_adapter.fetch_probability_history(client, str(market["market_id"]), timeout=HISTORY_TIMEOUT_S),
                timeout=HISTORY_TIMEOUT_S + 2,
            )
            label = "Manifold bet history"
    except Exception as exc:  # noqa: BLE001 - history is optional; the reason is shown
        value = {"points": [], "fetched_at": fetched_at, "source_label": None,
                 "reason": f"history unavailable: {str(exc) or type(exc).__name__}"}
        return value

    if not raw:
        value = {"points": [], "fetched_at": fetched_at, "source_label": label,
                 "reason": "no history returned for this market yet"}
    else:
        points = [{"t": _iso_from_ms(p["t"]), "p": p["p"]} for p in _downsample(raw)]
        value = {"points": points, "fetched_at": fetched_at, "source_label": label, "reason": None}
    _history_cache[key] = (now, value)
    return value


async def linked_markets(
    headlines: list[str],
    *,
    client: httpx.AsyncClient | None = None,
    with_history: bool = True,
) -> dict[str, Any]:
    """Pool, match and (optionally) attach history. Never raises; source failures are named in ``sources``."""
    markets, sources = await load_pool(client)
    if not markets:
        if any(s["status"] == "ok" for s in sources):
            # A source answered with no open binary markets: that is an empty result, not an outage.
            return {"status": "empty", "markets": [], "sources": sources, "reason": None}
        failures = "; ".join(f"{s['id']}: {s['reason']}" for s in sources if s["reason"])
        return {"status": "provider_unavailable", "markets": [], "sources": sources,
                "reason": f"Neither Polymarket nor Manifold answered: {failures}" if failures
                else "Neither Polymarket nor Manifold answered."}
    matches = match_headlines(markets, headlines)
    if with_history and matches:
        owns = client is None
        http = client or httpx.AsyncClient(timeout=httpx.Timeout(10.0, connect=6.0))
        try:
            sem = asyncio.Semaphore(HISTORY_CONCURRENCY)

            async def attach(m: dict[str, Any]) -> dict[str, Any]:
                async with sem:
                    return {**m, "history": await history_for(m, http)}

            matches = list(await asyncio.gather(*(attach(m) for m in matches)))
        finally:
            if owns:
                await http.aclose()
    for m in matches:
        m.pop("history_token", None)
    return {"status": "ok" if matches else "empty", "markets": matches, "sources": sources, "reason": None}
