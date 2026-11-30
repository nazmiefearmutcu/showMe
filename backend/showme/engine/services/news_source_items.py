"""Items of the enabled RSS sources, shared by the source routes and the NI and TOP functions.

The registry (``news_sources_store``) says which built-in and user feeds are enabled; each enabled feed is
probed through the RSS adapter (``RSSAdapter.probe_url`` with the public-address guard) and its entries are
tagged with their provenance block. Probe results are cached per URL for five minutes, so the drawer, the
NI/TOP feed block and repeated refreshes share one network round per feed.

Feed items are not ranked: they carry no Awareness quality, importance or sentiment, and none is invented.
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Callable
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlparse

from showme.engine.data_sources.news.rss_adapter import RSSAdapter
from showme.engine.services.feed_url_guard import assert_public_feed_url
from showme.engine.services.news_sources_store import NewsSourceStore

ITEMS_TTL_S = 300.0
PROBE_CONCURRENCY = 6
SUMMARY_CHARS = 300
# NI and TOP wait at most this long for the feed block; past it the block reports timed_out and the next
# automatic refresh shows the items (the probes keep caching in the background).
SOURCE_ROWS_WAIT_S = 6.0
SOURCE_ROWS_LIMIT = 12

NOT_RANKED_NOTE = (
    "Feed items from your enabled sources, newest first. They are not ranked and carry no Awareness "
    "quality, importance or sentiment."
)

FEED_BLOCK_ENABLED = True
_adapter_instance: RSSAdapter | None = None
_items_cache: dict[str, tuple[float, dict[str, Any]]] = {}


def current_adapter() -> RSSAdapter:
    global _adapter_instance
    if _adapter_instance is None:
        _adapter_instance = RSSAdapter()
    return _adapter_instance


def set_adapter(adapter: RSSAdapter | None) -> None:
    """Swap the adapter (tests) and drop every cached probe."""
    global _adapter_instance
    _adapter_instance = adapter
    _items_cache.clear()


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def http_link(value: Any) -> str | None:
    """A feed item link only when it is a plain http(s) URL; anything else (javascript:, data:) is dropped."""
    text = str(value or "").strip()
    parsed = urlparse(text)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return None
    return text


def summary_text(text: Any) -> str | None:
    value = str(text or "").strip()
    return value[:SUMMARY_CHARS] if value else None


async def probe_cached(
    url: str,
    *,
    adapter: RSSAdapter | None = None,
    use_cache: bool = False,
) -> dict[str, Any]:
    """Probe one feed URL through the adapter, reusing a cached answer while it is fresh."""
    now = time.monotonic()
    if use_cache:
        hit = _items_cache.get(url)
        if hit and now - hit[0] < ITEMS_TTL_S:
            return {**hit[1], "cached": True}
    # Every probe, redirect hops included, first checks that the host is a public address (SSRF guard).
    probe = await (adapter or current_adapter()).probe_url(url, guard=assert_public_feed_url)
    _items_cache[url] = (now, probe)
    return {**probe, "cached": False}


def public_probe(probe: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in probe.items() if k != "entries"}


async def collect_items(
    store: NewsSourceStore,
    limit: int,
    *,
    adapter: RSSAdapter | None = None,
    record_test: bool = True,
) -> dict[str, Any]:
    """Newest items from every enabled registry feed, capped at ``limit``, with one status row per feed."""
    rows = await asyncio.to_thread(lambda: store.list())
    enabled = [r for r in rows if r["enabled"]]
    semaphore = asyncio.Semaphore(PROBE_CONCURRENCY)

    async def fetch(row: dict[str, Any]) -> dict[str, Any]:
        async with semaphore:
            probe = await probe_cached(row["url"], adapter=adapter, use_cache=True)
        if record_test and not probe.get("cached"):
            await asyncio.to_thread(lambda: store.record_test(row["source_id"], public_probe(probe)))
        return {"row": row, "probe": probe}

    results = await asyncio.gather(*(fetch(r) for r in enabled))
    items: list[dict[str, Any]] = []
    status: list[dict[str, Any]] = []
    for result in results:
        row, probe = result["row"], result["probe"]
        status.append({
            "source_id": row["source_id"],
            "name": row["name"],
            "provenance": row["provenance"],
            "ok": bool(probe.get("ok")),
            "error": probe.get("error"),
            "items": probe.get("items") if probe.get("ok") else None,
            "fetched_utc": None if probe.get("cached") else now_iso(),
            "cached": bool(probe.get("cached")),
        })
        if not probe.get("ok"):
            continue
        for entry in probe.get("entries") or []:
            items.append({
                "title": str(entry.get("title") or "").strip() or None,
                "link": http_link(entry.get("link")),
                "summary": summary_text(entry.get("summary")),
                "published_at": entry.get("published_at"),
                "feed": entry.get("feed") or row["name"],
                "provenance": {
                    "kind": row["kind"],
                    "label": row["provenance"],
                    "source_id": row["source_id"],
                    "source_name": row["name"],
                    "url": row["url"],
                },
            })
    items = [i for i in items if i["title"]]
    items.sort(key=lambda i: (i["published_at"] is not None, i["published_at"] or ""), reverse=True)
    return {
        "items": items[:limit],
        "count": min(len(items), limit),
        "sources": status,
        "as_of": now_iso(),
        "note": (
            "Items from enabled feeds. Awareness stories in NI and TOP are not merged with these; "
            "the feed block shows the enabled feeds' items beside them."
        ),
    }


def feed_block_from_listing(listing: dict[str, Any]) -> dict[str, Any]:
    """The NI/TOP feed block built from a collected listing: its status names what is missing."""
    sources = listing.get("sources") or []
    rows = listing.get("items") or []
    if not sources:
        status, note = "none_enabled", "No feed is enabled. Turn one on in the Sources panel to list its items."
    elif not rows:
        status = "empty"
        note = "The enabled feeds returned no items right now. Each feed's status is shown in the Sources panel."
    else:
        status, note = "ok", NOT_RANKED_NOTE
    return {
        "status": status,
        "rows": rows,
        "count": len(rows),
        "sources": sources,
        "as_of": listing.get("as_of") or now_iso(),
        "note": note,
    }


def start_feed_block(
    store_factory: Callable[[], NewsSourceStore],
    limit: int = SOURCE_ROWS_LIMIT,
) -> asyncio.Task:
    """Start the enabled-feed collection in the background so the awareness call is not held up by it.

    The task never raises: a failure becomes an ``error`` block that names the reason. ``FEED_BLOCK_ENABLED``
    is the test seam that keeps unit tests off the registry file and the network.
    """
    if not FEED_BLOCK_ENABLED:
        done: asyncio.Future = asyncio.get_running_loop().create_future()
        done.set_result({"status": "disabled", "rows": [], "count": 0, "sources": [], "as_of": now_iso(), "note": ""})
        return done  # type: ignore[return-value]

    async def run() -> dict[str, Any]:
        try:
            listing = await collect_items(store_factory(), limit)
        except Exception as exc:  # noqa: BLE001 - reported as the block's error text, never raised
            return {
                "status": "error",
                "rows": [],
                "count": 0,
                "sources": [],
                "as_of": now_iso(),
                "note": f"Enabled feeds could not be read: {exc or type(exc).__name__}",
            }
        return feed_block_from_listing(listing)

    return asyncio.ensure_future(run())


async def await_feed_block(task: asyncio.Task, wait_s: float = SOURCE_ROWS_WAIT_S) -> dict[str, Any]:
    """The feed block when ready within ``wait_s``; otherwise a timed_out block. The task keeps running."""
    try:
        return await asyncio.wait_for(asyncio.shield(task), timeout=wait_s)
    except asyncio.TimeoutError:
        return {
            "status": "timed_out",
            "rows": [],
            "count": 0,
            "sources": [],
            "as_of": now_iso(),
            "note": "The enabled feeds are still loading; the next automatic refresh shows their items.",
        }


def forget(url: str) -> None:
    """Drop the cached probe for one URL (a removed feed must not linger in the cache)."""
    _items_cache.pop(url, None)
