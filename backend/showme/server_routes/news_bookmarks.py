"""News bookmarks: save and remove stories from the local reading list.

A bookmark is a saved-article row tagged ``bookmark`` in the same SQLite store READ uses
(``ReadingListStore``). Nothing is invented: the title and link come from the story the
user bookmarks, and only http(s) links are accepted. Removing a bookmark deletes the row.
"""

from __future__ import annotations

import asyncio
from typing import Any
from urllib.parse import urlparse

from fastapi import APIRouter, FastAPI, HTTPException, Path as PathParam
from pydantic import BaseModel, ConfigDict, Field

from . import AppDeps

BOOKMARK_TAG = "bookmark"
_ARTICLE_ID = r"^[a-f0-9]{16}$"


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


def register(app: FastAPI, deps: AppDeps) -> None:  # noqa: ARG001 - deps unused; kept for the route contract
    router = APIRouter()

    @router.get("/api/news/bookmarks")
    async def list_bookmarks() -> dict[str, Any]:
        from showme.engine.services.reading_list_store import ReadingListStore

        try:
            rows = await asyncio.to_thread(lambda: ReadingListStore().list(limit=200))
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=500, detail=str(exc)) from exc
        items = [_as_item(a) for a in rows if BOOKMARK_TAG in (a.tags or [])]
        return {"items": items, "count": len(items)}

    @router.post("/api/news/bookmarks")
    async def add_bookmark(body: BookmarkBody) -> dict[str, Any]:
        from showme.engine.services.reading_list_store import ReadingListStore, SavedArticle

        if not _is_web_url(body.url):
            raise HTTPException(status_code=400, detail="bookmark url must be http or https")
        article = SavedArticle(
            article_id="",
            url=body.url.strip(),
            title=body.title,
            source=body.source,
            published_utc=body.published_utc,
            tags=[BOOKMARK_TAG],
            status="unread",
        )
        try:
            saved = await asyncio.to_thread(lambda: ReadingListStore().save(article))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=500, detail=str(exc)) from exc
        return {"ok": True, "item": _as_item(saved)}

    @router.delete("/api/news/bookmarks/{article_id}")
    async def remove_bookmark(
        article_id: str = PathParam(..., pattern=_ARTICLE_ID),
    ) -> dict[str, Any]:
        from showme.engine.services.reading_list_store import ReadingListStore

        try:
            deleted = await asyncio.to_thread(lambda: ReadingListStore().delete(article_id))
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=500, detail=str(exc)) from exc
        return {"article_id": article_id, "deleted": bool(deleted)}

    app.include_router(router)
