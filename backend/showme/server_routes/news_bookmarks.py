"""News bookmarks: save and remove stories on the local reading list.

A bookmark is a saved-article row tagged ``bookmark`` in the same SQLite store READ uses
(``ReadingListStore``). Nothing is invented: the title and link come from the story the
user bookmarks, and only http(s) links are accepted.

Shared rows are protected. Bookmarking a story that is already on the reading list keeps
its read status, its other tags and its read time. Removing a bookmark only deletes the row
when nothing else is attached to it (no other tags, unread, never read); otherwise the
bookmark tag is removed and the saved article stays. A row without the bookmark tag is never
deleted by this route.
"""

from __future__ import annotations

import asyncio
from typing import Any
from urllib.parse import urlparse

from fastapi import APIRouter, FastAPI, HTTPException, Path as PathParam
from pydantic import BaseModel, ConfigDict, Field

from showme.engine.services.reading_list_store import (
    ReadingListStore,
    SavedArticle,
    _make_article_id,
)

from . import AppDeps

BOOKMARK_TAG = "bookmark"
_ARTICLE_ID = r"^[a-f0-9]{16}$"
_LIST_LIMIT = 200


class BookmarkBody(BaseModel):
    """Validated body for POST /api/news/bookmarks."""

    model_config = ConfigDict(extra="ignore")

    url: str = Field(..., min_length=8, max_length=2048)
    title: str = Field(..., min_length=1, max_length=500)
    source: str | None = Field(default=None, max_length=200)
    published_utc: str | None = Field(default=None, max_length=64)


def _is_web_url(url: str) -> bool:
    parsed = urlparse(url.strip())
    return parsed.scheme in ("http", "https") and bool(parsed.netloc)


def _as_item(article: Any) -> dict[str, Any]:
    return {
        "article_id": article.article_id,
        "url": article.url,
        "title": article.title,
        "source": article.source,
        "published_utc": article.published_utc,
        "saved_utc": article.saved_utc,
    }


def _is_bookmark(article: SavedArticle) -> bool:
    return BOOKMARK_TAG in (article.tags or [])


def register(app: FastAPI, deps: AppDeps) -> None:  # noqa: ARG001 - deps unused; kept for the route contract
    router = APIRouter()

    @router.get("/api/news/bookmarks")
    async def list_bookmarks() -> dict[str, Any]:
        # Filter inside the store so bookmarks are not cut off by newer non-bookmark rows.
        try:
            rows = await asyncio.to_thread(
                lambda: ReadingListStore().list(tags=[BOOKMARK_TAG], limit=_LIST_LIMIT)
            )
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=500, detail=str(exc)) from exc
        items = [_as_item(a) for a in rows if _is_bookmark(a)]
        return {"items": items, "count": len(items)}

    @router.post("/api/news/bookmarks")
    async def add_bookmark(body: BookmarkBody) -> dict[str, Any]:
        if not _is_web_url(body.url):
            raise HTTPException(status_code=400, detail="bookmark url must be http or https")
        url = body.url.strip()
        title = body.title.strip()
        if not title:
            raise HTTPException(status_code=422, detail="bookmark title is required")
        aid = _make_article_id(url, title)

        def _save() -> SavedArticle:
            store = ReadingListStore()
            existing = store.get(aid)
            if existing is None:
                return store.save(
                    SavedArticle(
                        article_id=aid,
                        url=url,
                        title=title,
                        source=body.source,
                        published_utc=body.published_utc,
                        tags=[BOOKMARK_TAG],
                        status="unread",
                    )
                )
            # Already on the reading list: keep its status, read time and other tags.
            tags = list(existing.tags or [])
            if BOOKMARK_TAG not in tags:
                tags.append(BOOKMARK_TAG)
            return store.save(
                SavedArticle(
                    article_id=existing.article_id,
                    url=existing.url,
                    title=existing.title,
                    source=existing.source,
                    matched_symbol=existing.matched_symbol,
                    published_utc=existing.published_utc,
                    tags=tags,
                    status=existing.status,
                    saved_utc=existing.saved_utc,
                    read_utc=existing.read_utc,
                )
            )

        try:
            saved = await asyncio.to_thread(_save)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=500, detail=str(exc)) from exc
        return {"ok": True, "item": _as_item(saved)}

    @router.delete("/api/news/bookmarks/{article_id}")
    async def remove_bookmark(
        article_id: str = PathParam(..., pattern=_ARTICLE_ID),
    ) -> dict[str, Any]:
        def _remove() -> tuple[bool, bool]:
            store = ReadingListStore()
            existing = store.get(article_id)
            if existing is None or not _is_bookmark(existing):
                return False, False
            others = [t for t in existing.tags if t != BOOKMARK_TAG]
            if not others and existing.status == "unread" and not existing.read_utc:
                return bool(store.delete(article_id)), True
            store.save(
                SavedArticle(
                    article_id=existing.article_id,
                    url=existing.url,
                    title=existing.title,
                    source=existing.source,
                    matched_symbol=existing.matched_symbol,
                    published_utc=existing.published_utc,
                    tags=others,
                    status=existing.status,
                    saved_utc=existing.saved_utc,
                    read_utc=existing.read_utc,
                )
            )
            return False, True

        try:
            deleted, found = await asyncio.to_thread(_remove)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=500, detail=str(exc)) from exc
        if found and not deleted:
            # The bookmark is gone but the saved article stays (it has other state).
            return {"article_id": article_id, "deleted": False, "kept_saved_article": True}
        return {"article_id": article_id, "deleted": bool(deleted)}

    app.include_router(router)
