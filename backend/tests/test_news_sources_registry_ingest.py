"""The source registry drives the RSS adapter: enable toggles change what is fetched, user feeds ride the same
ingest path with their provenance block, and the world-wire gate screens built-in copy only.

No network: ``_fetch_feed`` is replaced with an in-memory fake, and the registry lives in a temporary file.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import httpx
import pytest

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.data_sources.news.rss_adapter import RSSAdapter, SourcePlan
from showme.engine.services import feed_url_guard
from showme.engine.services.news_sources_store import (
    NewsSourceStore,
    builtin_feed_urls,
    enabled_source_plan,
    source_id_for,
)
from showme.engine.services.function_factory import FunctionFactory

USER_URL = "https://desk.example/local.xml"
USER_NAME = "Local Desk"
BUILTIN_MARKET = builtin_feed_urls()[0]
BUILTIN_OTHER = builtin_feed_urls()[1]


def _entry(title: str, url: str, published: str) -> dict[str, Any]:
    return {
        "title": title,
        "link": f"{url}#{title[:6]}",
        "summary": "",
        "published_at": published,
        "feed": url,
        "feed_url": url,
    }


class FakeFeeds:
    """Stands in for ``RSSAdapter._fetch_feed``; records every URL the adapter asked for."""

    def __init__(self, by_url: dict[str, list[dict[str, Any]]]) -> None:
        self.by_url = by_url
        self.requested: list[str] = []

    async def __call__(self, url: str, timeout: float | None = None, **_kw: Any) -> list[dict[str, Any]]:  # noqa: ARG002
        self.requested.append(url)
        return [dict(e) for e in self.by_url.get(url, [])]


def _store(tmp_path: Path) -> Path:
    return tmp_path / "news_sources.sqlite"


def _adapter(tmp_path: Path, fake: FakeFeeds) -> RSSAdapter:
    path = _store(tmp_path)
    adapter = RSSAdapter(registry=lambda: enabled_source_plan(path))
    adapter._fetch_feed = fake  # type: ignore[method-assign]
    return adapter


def _market_request(limit: int = 50) -> DataRequest:
    return DataRequest(kind=DataKind.NEWS, extra={"feed_group": "market"}, limit=limit)


def _run(adapter: RSSAdapter, request: DataRequest) -> list[dict[str, Any]]:
    return asyncio.run(adapter.fetch(request))


def test_registry_plan_lists_disabled_builtins_and_enabled_user_feeds_only(tmp_path: Path) -> None:
    store = NewsSourceStore(_store(tmp_path))
    store.update(source_id_for(BUILTIN_MARKET), enabled=False)
    store.add_user(USER_URL, USER_NAME)
    plan = enabled_source_plan(_store(tmp_path))
    assert plan.disabled_builtin == frozenset({BUILTIN_MARKET})
    assert set(plan.user_feeds) == {USER_URL}
    assert plan.user_feeds[USER_URL] == {
        "kind": "user",
        "label": "USR",
        "source_id": source_id_for(USER_URL),
        "source_name": USER_NAME,
        "url": USER_URL,
    }


def test_toggling_a_feed_changes_the_next_plan_without_a_restart(tmp_path: Path) -> None:
    store = NewsSourceStore(_store(tmp_path))
    store.add_user(USER_URL, USER_NAME)
    assert USER_URL in enabled_source_plan(_store(tmp_path)).user_feeds
    store.update(source_id_for(USER_URL), enabled=False)
    assert USER_URL not in enabled_source_plan(_store(tmp_path)).user_feeds


def test_disabled_builtin_feed_is_never_requested(tmp_path: Path) -> None:
    NewsSourceStore(_store(tmp_path)).update(source_id_for(BUILTIN_MARKET), enabled=False)
    fake = FakeFeeds({})
    _run(_adapter(tmp_path, fake), _market_request())
    assert BUILTIN_MARKET not in fake.requested
    assert BUILTIN_OTHER in fake.requested


def test_enabled_user_feed_is_fetched_and_its_articles_carry_provenance(tmp_path: Path) -> None:
    NewsSourceStore(_store(tmp_path)).add_user(USER_URL, USER_NAME)
    fake = FakeFeeds({USER_URL: [_entry("Quiet bakery opens on Elm Street", USER_URL, "2026-11-28T10:00:00+00:00")]})
    rows = _run(_adapter(tmp_path, fake), _market_request())
    assert USER_URL in fake.requested
    user_rows = [r for r in rows if r.get("feed_url") == USER_URL]
    assert len(user_rows) == 1
    assert user_rows[0]["provenance"]["kind"] == "user"
    assert user_rows[0]["provenance"]["label"] == "USR"
    assert user_rows[0]["provenance"]["source_name"] == USER_NAME


def test_disabled_user_feed_is_not_fetched(tmp_path: Path) -> None:
    store = NewsSourceStore(_store(tmp_path))
    store.add_user(USER_URL, USER_NAME)
    store.update(source_id_for(USER_URL), enabled=False)
    fake = FakeFeeds({USER_URL: [_entry("Bakery", USER_URL, "2026-11-28T10:00:00+00:00")]})
    rows = _run(_adapter(tmp_path, fake), _market_request())
    assert USER_URL not in fake.requested
    assert rows == []


def test_world_wire_gate_screens_builtin_copy_but_keeps_the_users_feed(tmp_path: Path) -> None:
    NewsSourceStore(_store(tmp_path)).add_user(USER_URL, USER_NAME)
    fake = FakeFeeds({
        BUILTIN_MARKET: [_entry("A guide to drinking wine in Paris", BUILTIN_MARKET, "2026-11-28T11:00:00+00:00")],
        USER_URL: [_entry("A guide to drinking wine in Lyon", USER_URL, "2026-11-28T09:00:00+00:00")],
    })
    rows = _run(_adapter(tmp_path, fake), _market_request())
    titles = [r["title"] for r in rows]
    assert "A guide to drinking wine in Lyon" in titles
    assert "A guide to drinking wine in Paris" not in titles


def test_builtin_only_request_without_user_feeds_is_unchanged(tmp_path: Path) -> None:
    fake = FakeFeeds({
        BUILTIN_MARKET: [_entry("Federal Reserve rate decision moves bond yields", BUILTIN_MARKET, "2026-11-28T11:00:00+00:00")],
    })
    rows = _run(_adapter(tmp_path, fake), _market_request())
    assert [r["title"] for r in rows] == ["Federal Reserve rate decision moves bond yields"]
    assert all("provenance" not in r for r in rows)


def test_adapter_without_a_registry_keeps_its_configured_feeds() -> None:
    adapter = RSSAdapter()
    request = _market_request()
    assert adapter._feeds_for(request) == adapter._builtin_feeds_for(request)


def test_unreadable_registry_falls_back_to_the_builtin_lists() -> None:
    def broken() -> SourcePlan:
        raise RuntimeError("registry file is locked")

    adapter = RSSAdapter(registry=broken)
    request = _market_request()
    assert adapter._feeds_for(request) == adapter._builtin_feeds_for(request)
    assert adapter._registry_plan() is None


def test_all_feeds_switched_off_returns_no_articles_without_error(tmp_path: Path) -> None:
    store = NewsSourceStore(_store(tmp_path))
    for url in builtin_feed_urls():
        store.update(source_id_for(url), enabled=False)
    fake = FakeFeeds({})
    rows = _run(_adapter(tmp_path, fake), _market_request())
    assert rows == []
    assert fake.requested == []


def test_collect_feeds_accepts_an_empty_list() -> None:
    adapter = RSSAdapter()
    assert asyncio.run(adapter._collect_feeds([], timeout_for={})) == []


@pytest.mark.parametrize("group", ["market", "crypto", ""])
def test_user_feed_is_included_in_every_feed_group(tmp_path: Path, group: str) -> None:
    NewsSourceStore(_store(tmp_path)).add_user(USER_URL, USER_NAME)
    fake = FakeFeeds({USER_URL: [_entry("Local council votes on parking", USER_URL, "2026-11-28T10:00:00+00:00")]})
    rows = _run(_adapter(tmp_path, fake), DataRequest(kind=DataKind.NEWS, extra={"feed_group": group}, limit=20))
    assert any(r.get("feed_url") == USER_URL for r in rows)


def test_production_rss_adapter_is_wired_to_the_source_registry() -> None:
    rss = FunctionFactory().adapter("rss")
    assert isinstance(rss, RSSAdapter)
    plan = rss._registry_plan()
    assert isinstance(plan, SourcePlan)


_PRIVATE_HOST = "10.0.0.5"
_PUBLIC_HOST = "desk.example"
_HOST_ADDRESSES = {_PUBLIC_HOST: ["93.184.216.34"], _PRIVATE_HOST: [_PRIVATE_HOST]}
_USER_RSS = (
    '<?xml version="1.0"?><rss version="2.0"><channel><title>Local Desk</title>'
    "<item><title>Desk story</title><link>https://desk.example/1</link>"
    "<pubDate>Sat, 28 Nov 2026 10:00:00 GMT</pubDate></item></channel></rss>"
)


async def _resolve(host: str, port: int) -> list[str]:  # noqa: ARG001 - the fake resolver ignores the port
    return list(_HOST_ADDRESSES.get(host, ["198.51.100.7"]))


def _guarded_adapter(monkeypatch: pytest.MonkeyPatch, handler: Any) -> RSSAdapter:
    """A real adapter whose HTTP goes to an in-memory transport; the SSRF guard resolves from a table."""
    monkeypatch.setattr(feed_url_guard, "resolve_host", _resolve)
    adapter = RSSAdapter()
    # follow_redirects=True as in production, so a redirect is only stopped by the guard, not by the client.
    adapter._client = httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=True)
    return adapter


def test_user_feed_that_redirects_into_a_private_host_is_never_requested(monkeypatch: pytest.MonkeyPatch) -> None:
    """Ingest runs the same SSRF guard as the probe: a public user feed cannot redirect the fetch to a LAN host."""
    requested: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requested.append(str(request.url))
        if request.url.host == _PUBLIC_HOST:
            return httpx.Response(302, headers={"location": f"http://{_PRIVATE_HOST}/admin.xml"})
        return httpx.Response(200, text=_USER_RSS, headers={"content-type": "application/rss+xml"})

    adapter = _guarded_adapter(monkeypatch, handler)
    url = f"https://{_PUBLIC_HOST}/feed.xml"
    assert asyncio.run(adapter._fetch_feed(url, 2.0, guarded=True)) == []
    assert requested == [url], "the private redirect target must not be requested"


def test_user_feed_on_a_public_host_is_fetched_through_the_guard(monkeypatch: pytest.MonkeyPatch) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=_USER_RSS, headers={"content-type": "application/rss+xml"})

    adapter = _guarded_adapter(monkeypatch, handler)
    items = asyncio.run(adapter._fetch_feed(f"https://{_PUBLIC_HOST}/feed.xml", 2.0, guarded=True))
    assert [i["title"] for i in items] == ["Desk story"]


def test_user_feed_private_literal_url_is_refused_before_any_request(monkeypatch: pytest.MonkeyPatch) -> None:
    requested: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requested.append(str(request.url))
        return httpx.Response(200, text=_USER_RSS)

    adapter = _guarded_adapter(monkeypatch, handler)
    assert asyncio.run(adapter._fetch_feed(f"http://{_PRIVATE_HOST}/feed.xml", 2.0, guarded=True)) == []
    assert requested == []
