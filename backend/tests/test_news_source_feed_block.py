"""NI and TOP carry the enabled-feed block: the registry decides which feeds are read, and the block's rows are
tagged with provenance and never ranked.

Awareness is a MockTransport behind the real AwarenessClient; feeds are a MockTransport behind the real
RSSAdapter. Hostnames resolve to a public address, so nothing touches the network and the SSRF guard passes.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from showme.engine.core.base_function import FunctionDeps
from showme.engine.data_sources.awareness import AwarenessClient
from showme.engine.data_sources.news.rss_adapter import RSSAdapter
from showme.engine.functions.news import ni as ni_module
from showme.engine.functions.news import top as top_module
from showme.engine.functions.news.ni import NIFunction
from showme.engine.functions.news.top import TOPFunction
from showme.engine.services import feed_url_guard, news_source_items
from showme.engine.services.news_source_items import await_feed_block, feed_block_from_listing
from showme.engine.services.news_sources_store import BUILTIN, NewsSourceStore

GOOD_URL = "https://good.example/rss.xml"
GOOD_RSS = (
    '<?xml version="1.0"?><rss version="2.0"><channel><title>Good Wire</title>'
    "<item><title>Oil slips on supply</title><link>https://good.example/1</link>"
    "<pubDate>Sat, 28 Nov 2026 10:00:00 GMT</pubDate></item>"
    "<item><title>Fed holds rates</title><link>https://good.example/2</link>"
    "<pubDate>Sat, 28 Nov 2026 09:00:00 GMT</pubDate></item></channel></rss>"
)
DEAD_URL = "https://dead.example/rss.xml"


async def _public(host: str, port: int) -> list[str]:  # noqa: ARG001 - the fake resolver ignores the port
    return ["93.184.216.34"]


def _aw_item(item_id: str = "a1") -> dict[str, Any]:
    return {
        "id": item_id,
        "title": f"Awareness headline {item_id}",
        "url": f"https://www.cnbc.com/{item_id}",
        "publisher_id": "cnbc",
        "publisher_name": "CNBC",
        "publisher_domain": "cnbc.com",
        "publisher_tier": 2,
        "published_at": "2026-11-08T11:00:00Z",
        "summary": "Summary.",
        "symbols": ["NVDA"],
        "topics": ["earnings"],
        "sentiment": {"label": "positive", "score": 0.7, "confidence": 0.9, "model": "finbert:ProsusAI/finbert"},
        "importance": 61.0,
        "quality_label": "premium",
        "quality_score": 68.0,
        "quality_reasons": ["tier2:+38"],
        "story_id": "s1",
        "story_size": 3,
        "entities": [{"type": "equity", "id": "NVDA", "name": "Nvidia", "confidence": 0.95}],
    }


def _aw_client() -> AwarenessClient:
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/v1/markets/news", request.url.path
        body = {
            "data": [_aw_item("a1")],
            "meta": {
                "generated_at": "2026-11-08T12:00:00Z",
                "count": 1,
                "providers": [{"provider": "news.gnews", "status": "ok", "last_ok_at": None, "last_error": None, "items_last_ok": 5}],
                "filters": {},
                "notes": [],
                "feed_health": {"ok": 3, "degraded": 0, "down": 0, "never": 0},
            },
        }
        return httpx.Response(200, json=body)

    return AwarenessClient("http://aw.test", transport=httpx.MockTransport(handler), autostart=False)


@pytest.fixture()
def feeds(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    path = tmp_path / "news_sources.sqlite"
    monkeypatch.setattr(ni_module, "NewsSourceStore", lambda: NewsSourceStore(path))
    monkeypatch.setattr(top_module, "NewsSourceStore", lambda: NewsSourceStore(path))
    monkeypatch.setattr(news_source_items, "FEED_BLOCK_ENABLED", True)
    monkeypatch.setattr(feed_url_guard, "resolve_host", _public)
    requested: list[str] = []
    by_url = {GOOD_URL: (200, GOOD_RSS), DEAD_URL: (404, "not found")}

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        requested.append(url)
        status, body = by_url.get(url, (404, "not found"))
        return httpx.Response(status, text=body, headers={"content-type": "application/rss+xml"})

    adapter = RSSAdapter()
    adapter._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    news_source_items.set_adapter(adapter)
    yield SimpleNamespace(path=path, requested=requested)
    news_source_items.set_adapter(None)


def _only_user_feed(path: Path, *, user_url: str | None = GOOD_URL) -> NewsSourceStore:
    """Registry with every built-in feed switched off and (optionally) one enabled user feed."""
    store = NewsSourceStore(path)
    for row in store.list():
        if row["kind"] == BUILTIN:
            store.update(row["source_id"], enabled=False)
    if user_url:
        store.add_user(user_url, "Good Desk")
    return store


def _ni(client: AwarenessClient) -> Any:
    fn = NIFunction(deps=FunctionDeps())
    fn._awareness = client  # test seam
    return fn


def _top(client: AwarenessClient) -> Any:
    fn = TOPFunction(deps=FunctionDeps())
    fn._awareness = client  # test seam
    return fn


def test_ni_feed_block_lists_enabled_user_feed_items_with_provenance(feeds) -> None:
    _only_user_feed(feeds.path)
    result = asyncio.run(_ni(_aw_client()).execute(topic="MACRO"))
    block = result.data["source_rows"]
    assert block["status"] == "ok"
    assert [r["title"] for r in block["rows"]] == ["Oil slips on supply", "Fed holds rates"]
    assert all(r["provenance"]["label"] == "USR" and r["provenance"]["source_name"] == "Good Desk" for r in block["rows"])
    assert "Not ranked" in block["note"] or "not ranked" in block["note"]


def test_feed_rows_carry_no_awareness_quality_importance_or_sentiment(feeds) -> None:
    _only_user_feed(feeds.path)
    block = asyncio.run(_top(_aw_client()).execute()).data["source_rows"]
    for row in block["rows"]:
        assert not {"importance", "quality_label", "quality_score", "sentiment", "story_id"} & set(row)


def test_awareness_rows_are_unchanged_by_the_feed_block(feeds) -> None:
    _only_user_feed(feeds.path)
    data = asyncio.run(_top(_aw_client()).execute()).data
    assert [r["title"] for r in data["rows"]] == ["Awareness headline a1"]


def test_disabled_builtin_feeds_are_never_requested_by_the_block(feeds) -> None:
    _only_user_feed(feeds.path)
    asyncio.run(_ni(_aw_client()).execute(topic="MACRO"))
    assert feeds.requested == [GOOD_URL]


def test_no_enabled_feed_says_so_and_lists_nothing(feeds) -> None:
    store = NewsSourceStore(feeds.path)
    for row in store.list():
        store.update(row["source_id"], enabled=False)
    block = asyncio.run(_ni(_aw_client()).execute(topic="MACRO")).data["source_rows"]
    assert block["status"] == "none_enabled"
    assert block["rows"] == []
    assert "No feed is enabled" in block["note"]
    assert feeds.requested == []


def test_enabled_feed_with_no_items_reports_empty_with_its_error(feeds) -> None:
    _only_user_feed(feeds.path, user_url=DEAD_URL)
    block = asyncio.run(_top(_aw_client()).execute()).data["source_rows"]
    assert block["status"] == "empty"
    assert block["rows"] == []
    assert block["sources"][0]["ok"] is False and block["sources"][0]["error"] == "HTTP 404"


def test_top_search_text_narrows_the_feed_block_only(feeds) -> None:
    _only_user_feed(feeds.path)
    block = asyncio.run(_top(_aw_client()).execute(q="oil")).data["source_rows"]
    assert [r["title"] for r in block["rows"]] == ["Oil slips on supply"]


def test_top_search_matching_no_feed_item_reports_no_match_not_an_empty_ok(feeds) -> None:
    _only_user_feed(feeds.path)
    block = asyncio.run(_top(_aw_client()).execute(q="zzz-nothing-matches")).data["source_rows"]
    assert block["status"] == "no_match"
    assert block["rows"] == [] and block["count"] == 0
    assert "zzz-nothing-matches" in block["note"]


def test_top_wire_view_does_not_start_the_feed_block(feeds) -> None:
    _only_user_feed(feeds.path)
    data = asyncio.run(_top(_aw_client()).execute(view="wire")).data
    assert data["source_rows"] is None
    assert feeds.requested == []


def test_block_is_off_by_default_so_tests_and_offline_runs_make_no_feed_request(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(news_source_items, "FEED_BLOCK_ENABLED", False)
    block = asyncio.run(_ni(_aw_client()).execute(topic="MACRO")).data["source_rows"]
    assert block["status"] == "disabled"


def test_a_feed_block_that_runs_past_the_wait_reports_timed_out() -> None:
    async def scenario() -> dict[str, Any]:
        never = asyncio.get_running_loop().create_future()
        task = asyncio.ensure_future(never)
        return await await_feed_block(task, wait_s=0.05)

    block = asyncio.run(scenario())
    assert block["status"] == "timed_out" and block["rows"] == []


def test_listing_without_sources_is_none_enabled_not_empty() -> None:
    block = feed_block_from_listing({"items": [], "sources": [], "as_of": "2026-11-30T00:00:00+00:00"})
    assert block["status"] == "none_enabled"
