"""News sources: the RSS source registry, the feed probe and the items of enabled sources.

* ``GET    /api/news/sources``               built-in (DEF) and user (USR) feeds with enabled state and last test
* ``POST   /api/news/sources/probe``         probe one URL without saving it
* ``POST   /api/news/sources``               add a user feed; it must probe ok first (422 names the reason)
* ``PATCH  /api/news/sources/{id}``          rename, enable or disable; a user feed's URL is probed before it changes
* ``DELETE /api/news/sources/{id}``          remove a user feed (built-in feeds cannot be removed)
* ``POST   /api/news/sources/{id}/test``     probe a registered feed and store the result on its row
* ``GET    /api/news/sources/items``         newest items from enabled feeds, tagged with their provenance

Feeds are fetched and parsed by the existing RSS adapter (``RSSAdapter.probe_url``). A feed is ok only
when its answer is well-formed RSS, Atom or RDF with at least one item. Probe results are cached for five
minutes per URL. The items view is the terminal's own list of enabled sources; Awareness stories are not
merged with it.
"""

from __future__ import annotations

import asyncio
import time
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlparse

from fastapi import APIRouter, FastAPI, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field

from showme.engine.data_sources.news.rss_adapter import RSSAdapter
from showme.engine.services.feed_url_guard import assert_public_feed_url
from showme.engine.services.news_sources_store import (
    BUILTIN,
    MAX_URL_LEN,
    NewsSourceStore,
    source_id_for,
)

from . import AppDeps

ITEMS_TTL_S = 300.0
ITEMS_DEFAULT = 60
ITEMS_MAX = 200
PROBE_CONCURRENCY = 6
SUMMARY_CHARS = 300

_adapter_instance: RSSAdapter | None = None
_items_cache: dict[str, tuple[float, dict[str, Any]]] = {}


def _store() -> NewsSourceStore:
    return NewsSourceStore()


def _adapter() -> RSSAdapter:
    global _adapter_instance
    if _adapter_instance is None:
        _adapter_instance = RSSAdapter()
    return _adapter_instance


def set_adapter_for_tests(adapter: RSSAdapter | None) -> None:
    global _adapter_instance
    _adapter_instance = adapter
    _items_cache.clear()


class UrlBody(BaseModel):
    """Body for adding or probing a feed."""

    model_config = ConfigDict(extra="ignore")

    url: str = Field(..., min_length=8, max_length=MAX_URL_LEN)
    name: str | None = Field(default=None, max_length=120)


class PatchBody(BaseModel):
    """Body for editing a feed. Every field is optional."""

    model_config = ConfigDict(extra="ignore")

    name: str | None = Field(default=None, max_length=120)
    enabled: bool | None = None
    url: str | None = Field(default=None, min_length=8, max_length=MAX_URL_LEN)


def _clean_url(url: str) -> str | None:
    candidate = url.strip()
    parsed = urlparse(candidate)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return None
    return candidate


def _public_probe(probe: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in probe.items() if k != "entries"}


def _http_link(value: Any) -> str | None:
    """A feed item link only when it is a plain http(s) URL; anything else (javascript:, data:) is dropped."""
    text = str(value or "").strip()
    parsed = urlparse(text)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return None
    return text


def _summary(text: Any) -> str | None:
    value = str(text or "").strip()
    return value[:SUMMARY_CHARS] if value else None


async def _probe(url: str, *, use_cache: bool = False) -> dict[str, Any]:
    now = time.monotonic()
    if use_cache:
        hit = _items_cache.get(url)
        if hit and now - hit[0] < ITEMS_TTL_S:
            return {**hit[1], "cached": True}
    # Every probe, redirect hops included, first checks that the host is a public address (SSRF guard).
    probe = await _adapter().probe_url(url, guard=assert_public_feed_url)
    _items_cache[url] = (now, probe)
    return {**probe, "cached": False}


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def register(app: FastAPI, deps: AppDeps) -> None:  # noqa: ARG001 - deps unused; kept for the route contract
    router = APIRouter()

    @router.get("/api/news/sources")
    async def list_sources() -> dict[str, Any]:
        rows = await asyncio.to_thread(lambda: _store().list())
        return {
            "items": rows,
            "counts": {
                "builtin": sum(1 for r in rows if r["kind"] == BUILTIN),
                "user": sum(1 for r in rows if r["kind"] != BUILTIN),
                "enabled": sum(1 for r in rows if r["enabled"]),
            },
            "as_of": _now_iso(),
        }

    @router.post("/api/news/sources/probe")
    async def probe_source(body: UrlBody) -> dict[str, Any]:
        url = _clean_url(body.url)
        if url is None:
            raise HTTPException(status_code=400, detail="feed url must be http or https")
        probe = await _probe(url)
        existing = await asyncio.to_thread(lambda: _store().get_by_url(url))
        return {"probe": _public_probe(probe), "registered_id": existing["source_id"] if existing else None}

    @router.post("/api/news/sources")
    async def add_source(body: UrlBody) -> dict[str, Any]:
        url = _clean_url(body.url)
        if url is None:
            raise HTTPException(status_code=400, detail="feed url must be http or https")
        existing = await asyncio.to_thread(lambda: _store().get_by_url(url))
        if existing is not None:
            raise HTTPException(status_code=409, detail=f"already registered as {existing['name']}")
        probe = await _probe(url)
        if not probe.get("ok"):
            raise HTTPException(status_code=422, detail=f"feed not added: {probe.get('error') or 'probe failed'}")

        def _save() -> dict[str, Any]:
            store = _store()
            try:
                row = store.add_user(url, body.name)
            except Exception as exc:  # noqa: BLE001 - duplicate raced in between the check and the insert
                raise HTTPException(status_code=409, detail="already registered") from exc
            recorded = store.record_test(row["source_id"], probe)
            return recorded or row

        item = await asyncio.to_thread(_save)
        return {"item": item, "probe": _public_probe(probe)}

    @router.patch("/api/news/sources/{source_id}")
    async def edit_source(source_id: str, body: PatchBody) -> dict[str, Any]:
        current = await asyncio.to_thread(lambda: _store().get(source_id))
        if current is None:
            raise HTTPException(status_code=404, detail="source not found")
        new_url: str | None = None
        probe: dict[str, Any] | None = None
        if body.url is not None and body.url.strip() != current["url"]:
            if current["kind"] == BUILTIN:
                raise HTTPException(status_code=400, detail="built-in feed URLs are fixed; disable the feed instead")
            new_url = _clean_url(body.url)
            if new_url is None:
                raise HTTPException(status_code=400, detail="feed url must be http or https")
            clash = await asyncio.to_thread(lambda: _store().get_by_url(new_url))
            if clash is not None and clash["source_id"] != source_id:
                raise HTTPException(status_code=409, detail=f"already registered as {clash['name']}")
            probe = await _probe(new_url)
            if not probe.get("ok"):
                raise HTTPException(status_code=422, detail=f"url not saved: {probe.get('error') or 'probe failed'}")

        def _save() -> dict[str, Any] | None:
            store = _store()
            try:
                row = store.update(source_id, name=body.name, enabled=body.enabled, url=new_url)
            except Exception as exc:  # noqa: BLE001 - UNIQUE clash raced in after the check
                raise HTTPException(status_code=409, detail="already registered") from exc
            if row is not None and probe is not None:
                row = store.record_test(row["source_id"], probe) or row
            return row

        item = await asyncio.to_thread(_save)
        if item is None:
            raise HTTPException(status_code=404, detail="source not found")
        return {"item": item, "probe": _public_probe(probe) if probe else None}

    @router.delete("/api/news/sources/{source_id}")
    async def delete_source(source_id: str) -> dict[str, Any]:
        current = await asyncio.to_thread(lambda: _store().get(source_id))
        if current is None:
            raise HTTPException(status_code=404, detail="source not found")
        if current["kind"] == BUILTIN:
            raise HTTPException(status_code=400, detail="built-in feeds cannot be removed; disable the feed instead")
        deleted = await asyncio.to_thread(lambda: _store().delete_user(source_id))
        _items_cache.pop(current["url"], None)
        return {"deleted": bool(deleted), "source_id": source_id}

    @router.post("/api/news/sources/{source_id}/test")
    async def test_source(source_id: str) -> dict[str, Any]:
        current = await asyncio.to_thread(lambda: _store().get(source_id))
        if current is None:
            raise HTTPException(status_code=404, detail="source not found")
        probe = await _probe(current["url"])
        item = await asyncio.to_thread(lambda: _store().record_test(source_id, probe))
        return {"item": item, "probe": _public_probe(probe)}

    @router.get("/api/news/sources/items")
    async def source_items(limit: int = Query(default=ITEMS_DEFAULT, ge=1, le=ITEMS_MAX)) -> dict[str, Any]:
        rows = await asyncio.to_thread(lambda: _store().list())
        enabled = [r for r in rows if r["enabled"]]
        semaphore = asyncio.Semaphore(PROBE_CONCURRENCY)

        async def fetch(row: dict[str, Any]) -> dict[str, Any]:
            async with semaphore:
                probe = await _probe(row["url"], use_cache=True)
            if not probe.get("cached"):
                await asyncio.to_thread(lambda: _store().record_test(row["source_id"], probe))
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
                "fetched_utc": None if probe.get("cached") else _now_iso(),
                "cached": bool(probe.get("cached")),
            })
            if not probe.get("ok"):
                continue
            for entry in probe.get("entries") or []:
                items.append({
                    "title": str(entry.get("title") or "").strip() or None,
                    "link": _http_link(entry.get("link")),
                    "summary": _summary(entry.get("summary")),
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
            "as_of": _now_iso(),
            "note": "Items from enabled feeds. Awareness stories in NI and TOP are not merged with these.",
        }

    app.include_router(router)


__all__ = ["register", "set_adapter_for_tests", "source_id_for"]
