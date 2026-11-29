"""corpact: the story drawer reads the single-story route GET /stories/{story_id}, with the older lookups as fallback.

Offline: an Awareness route double is injected through TOP's ``_awareness`` seam.
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from typing import Any

_BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from showme.engine.core.base_function import FunctionDeps  # noqa: E402
from showme.engine.data_sources.awareness import AwarenessResponse, AwarenessUnavailable  # noqa: E402
from showme.engine.functions.news.top import TOPFunction  # noqa: E402

PROVIDERS = [{"provider": "awareness.news", "status": "ok", "last_ok_at": None, "last_error": None}]


def _item(item_id: str, **overrides: Any) -> dict[str, Any]:
    row = {
        "id": item_id,
        "title": f"Headline {item_id}",
        "url": f"https://news.example/{item_id}",
        "publisher_name": "Wire",
        "publisher_id": "wire",
        "publisher_tier": 2,
        "published_at": "2026-11-29T10:00:00Z",
        "substance": "summary",
        "quality_label": "standard",
        "summary": None,
    }
    row.update(overrides)
    return row


class Route:
    """Route double: a payload per client path; an unknown path answers 404 like Awareness does."""

    def __init__(self, routes: dict[str, Any]) -> None:
        self.routes = routes
        self.paths: list[str] = []

    async def get(self, path: str, params: dict[str, Any] | None = None) -> AwarenessResponse:
        self.paths.append(path)
        if path not in self.routes:
            raise AwarenessUnavailable("not found", status_code=404)
        value = self.routes[path]
        if isinstance(value, Exception):
            raise value
        return AwarenessResponse(data=value, meta={"providers": PROVIDERS, "notes": [], "generated_at": None})


def _run(coro):
    return asyncio.run(coro)


def _top(client: Route) -> TOPFunction:
    fn = TOPFunction(FunctionDeps())
    fn._awareness = client
    return fn


def _single_story() -> dict[str, Any]:
    return {
        "id": "story-1",
        "title": "Headline a1",
        "corroboration": 2,
        "publishers": [{"id": "wire", "name": "Wire", "tier": 2}],
        "lead_item_id": "a1",
        "item_ids": ["a1", "a2"],
        "first_seen_at": "2026-11-29T09:00:00Z",
        "last_updated_at": "2026-11-29T10:05:00Z",
        "latest_published_at": "2026-11-29T10:00:00Z",
        "sources": [{"item_id": "a1", "publisher": "Wire", "tier": 2, "url": "https://news.example/a1",
                     "published_at": "2026-11-29T10:00:00Z", "substance": "summary", "quality_label": "standard"}],
        "lead": _item("a1"),
        "items": [_item("a1"), _item("a2", title="Headline a2", published_at="2026-11-29T09:30:00Z")],
    }


def test_single_story_route_is_the_first_and_only_lookup_when_it_answers():
    client = Route({"/stories/story-1": _single_story()})
    result = _run(_top(client).execute(story_id="story-1"))
    assert client.paths[0] == "/stories/story-1"
    assert "/stories" not in client.paths, "the list scan is only a fallback"
    story = result.data["story"]
    assert result.data["status"] == "ok"
    assert story["id"] == "story-1"
    assert story["corroboration"] == 2
    assert story["latest_published_at"] == "2026-11-29T10:00:00Z"
    assert story["publishers"][0]["name"] == "Wire"
    assert story["sources"][0]["item_id"] == "a1"


def test_single_story_items_and_lead_are_mapped_like_news_rows():
    client = Route({"/stories/story-1": _single_story()})
    story = _run(_top(client).execute(story_id="story-1")).data["story"]
    assert [row["id"] for row in story["items"]] == ["a1", "a2"], "members keep Awareness's newest-first order"
    first = story["items"][0]
    assert first["title"] == "Headline a1"
    assert first["url"] == "https://news.example/a1"
    assert story["lead"] is not None and story["lead"]["id"] == "a1"


def test_missing_lead_is_none_not_invented():
    payload = {**_single_story(), "lead": None}
    client = Route({"/stories/story-1": payload})
    story = _run(_top(client).execute(story_id="story-1")).data["story"]
    assert story["lead"] is None


def test_unknown_story_id_404_falls_back_to_the_stories_list_scan():
    listing = [{"id": "story-hash", "lead_item_id": "a1", "lead": _item("a1"),
                "sources": [{"provider": "wire", "url": "https://news.example/a1"}]}]
    client = Route({
        "/stories": listing,
        "/news/a1": {**_item("a1"), "story": {"id": "story-hash", "title": "T", "corroboration": 1,
                                              "publishers": [], "items": [], "first_seen_at": None,
                                              "last_updated_at": None}},
    })
    result = _run(_top(client).execute(story_id="story-hash"))
    assert client.paths[0] == "/stories/story-hash"
    assert "/stories" in client.paths, "a 404 from the single-story route falls back to the list scan"
    assert result.data["story"]["id"] == "story-hash"


def test_a_failing_single_story_route_also_falls_back():
    client = Route({
        "/stories/story-1": AwarenessUnavailable("connection refused"),
        "/news/a1": {**_item("a1"), "story": {"id": "story-1", "title": "T", "corroboration": 1,
                                              "publishers": [], "items": [], "first_seen_at": None,
                                              "last_updated_at": None}},
    })
    result = _run(_top(client).execute(story_id="a1"))
    assert client.paths[:2] == ["/stories/a1", "/news/a1"]
    assert result.data["status"] == "ok"
    assert result.data["story"]["id"] == "story-1"


def test_unknown_story_everywhere_is_empty_not_an_error():
    client = Route({"/stories": []})
    result = _run(_top(client).execute(story_id="nope"))
    assert result.data["status"] == "empty"
    assert result.data["story"] is None
