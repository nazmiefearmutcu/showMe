"""POLY full-universe browse: exact total, sort over every listed market, cadence and honest states.

Every network call is an httpx MockTransport. No test touches the network.
"""

from __future__ import annotations

import asyncio
from typing import Any

import httpx
import pytest

from showme.engine.core.base_function import FunctionDeps
from showme.engine.data_sources.alt import polymarket_universe as pu
from showme.engine.functions.misc import poly as poly_mod
from showme.providers import _http


def _market(i: int, *, closed: bool = False) -> dict[str, Any]:
    return {
        "id": str(i),
        "slug": f"m-{i}",
        "question": f"Q {i}?",
        "closed": closed,
        "active": not closed,
        "endDate": "2099-01-01T00:00:00Z",
        "startDate": "2026-01-01T00:00:00Z",
        "liquidity": str(float(i)),
        "volume": str(1000 + i),
        "outcomes": '["Yes", "No"]',
        "outcomePrices": '["0.6", "0.4"]',
    }


class Feed:
    """Gamma /markets stand-in: honours offset, limit and the closed flag; can be made to fail."""

    def __init__(self, markets: list[dict[str, Any]]) -> None:
        self.markets = markets
        self.fail = False
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.fail:
            return httpx.Response(503, json={"error": "down"})
        if not request.url.path.rstrip("/").endswith("/markets"):
            return httpx.Response(404, json={})
        params = request.url.params
        offset = int(params.get("offset", "0"))
        limit = int(params.get("limit", "100"))
        rows = list(self.markets)
        if "closed" in params:
            wanted = params["closed"] == "true"
            rows = [r for r in rows if bool(r.get("closed")) is wanted]
        return httpx.Response(200, json=rows[offset:offset + limit])


@pytest.fixture
def install(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(pu, "PAGE_GAP_S", 0.0)

    def _install(feed: Feed) -> Feed:
        client = httpx.AsyncClient(transport=httpx.MockTransport(feed))

        async def _get_client():
            return client

        monkeypatch.setattr(_http, "get_client", _get_client)
        return feed

    return _install


def _browse(**params: Any):
    kwargs: dict[str, Any] = {"status": "open", "limit": 20, "min_liquidity_usd": 0, **params}
    return poly_mod.POLYFunction(FunctionDeps()).execute(**kwargs)


async def _page_source(rows: list[dict[str, Any]]):
    async def page(offset: int) -> list[dict[str, Any]]:
        return rows[offset:offset + pu.PAGE_SIZE]

    return page


# ── the pass itself ───────────────────────────────────────────────────────────

async def test_scan_reads_every_window_and_marks_the_feed_complete() -> None:
    rows = [_market(i) for i in range(250)]
    got, complete, pages = await pu.scan_universe(await _page_source(rows), gap_s=0)
    assert len(got) == 250
    assert complete is True
    # 100 + 100 + 50, then the empty window that proves the feed ended.
    assert pages == 4


async def test_a_short_window_mid_feed_does_not_end_the_pass() -> None:
    # Windows of 60 rows: a short window is not the end of the feed. Only the
    # empty window after the last row may mark the universe complete.
    rows = [_market(i) for i in range(250)]

    async def page(offset: int) -> list[dict[str, Any]]:
        return rows[offset:offset + 60]

    got, complete, pages = await pu.scan_universe(page, gap_s=0)
    assert len(got) == 250
    assert complete is True
    assert pages == 6


async def test_a_deduplicated_short_window_does_not_truncate_the_universe() -> None:
    # A window whose rows were all seen before comes back short; the scan must keep going.
    rows = [_market(i) for i in range(150)]

    async def page(offset: int) -> list[dict[str, Any]]:
        if offset == 0:
            return rows[:100]
        if offset == 100:
            return rows[:20]  # repeat of earlier rows, deduplicated to nothing new
        return rows[100:150] if offset == 120 else []

    got, complete, _ = await pu.scan_universe(page, gap_s=0)
    assert complete is True
    assert len(got) == 150
    assert [r["id"] for r in got] == [str(i) for i in range(150)]


async def test_scan_counts_a_repeated_market_once() -> None:
    rows = [_market(1), _market(1), _market(2)]
    got, complete, _ = await pu.scan_universe(await _page_source(rows), gap_s=0)
    assert [r["id"] for r in got] == ["1", "2"]
    assert complete is True


async def test_scan_stops_at_the_page_cap_and_is_not_complete() -> None:
    rows = [_market(i) for i in range(250)]
    got, complete, pages = await pu.scan_universe(
        await _page_source(rows), max_pages=2, gap_s=0,
    )
    assert len(got) == 200
    assert complete is False
    assert pages == 2


# ── the browse path ───────────────────────────────────────────────────────────

async def test_total_is_a_lower_bound_until_the_pass_completes_then_exact(install, monkeypatch) -> None:
    monkeypatch.setattr(poly_mod, "SCAN_CAP", 40)
    install(Feed([_market(i) for i in range(250)]))

    first = await _browse()
    assert first.data["universe"]["state"] == "scanning"
    assert first.data["total"] == 40
    assert first.data["total_is_lower_bound"] is True
    assert any("Full-universe scan in progress" in w for w in first.warnings)

    await pu.wait_for_passes()
    second = await _browse()
    assert second.data["universe"]["state"] == "ready"
    assert second.data["universe"]["complete"] is True
    assert second.data["universe"]["as_of"]
    assert second.data["total"] == 250
    assert second.data["total_is_lower_bound"] is False
    assert second.data["scan_cap"] == pu.MAX_PAGES * pu.PAGE_SIZE


async def test_sort_covers_markets_beyond_the_scan_window(install, monkeypatch) -> None:
    monkeypatch.setattr(poly_mod, "SCAN_CAP", 40)
    install(Feed([_market(i) for i in range(250)]))

    await _browse(sort="liquidity")
    await pu.wait_for_passes()
    ranked = await _browse(sort="liquidity")
    # Liquidity equals the market index, so the true top market is index 249.
    assert ranked.data["markets"][0]["question"] == "Q 249?"


async def test_a_fresh_snapshot_is_not_refetched_on_every_poll(install) -> None:
    feed = install(Feed([_market(i) for i in range(30)]))
    await _browse()
    await pu.wait_for_passes()
    before = len(feed.requests)
    await _browse()
    await _browse()
    assert len(feed.requests) == before


async def test_capped_universe_stays_a_labelled_lower_bound(install, monkeypatch) -> None:
    monkeypatch.setattr(pu, "MAX_PAGES", 2)
    install(Feed([_market(i) for i in range(250)]))
    await _browse()
    await pu.wait_for_passes()
    capped = await _browse()
    assert capped.data["universe"]["complete"] is False
    assert capped.data["total"] == 200
    assert capped.data["total_is_lower_bound"] is True
    assert any("Full-universe scan capped at 200" in w for w in capped.warnings)


async def test_failed_refresh_keeps_the_last_good_snapshot_and_says_stale(install, monkeypatch) -> None:
    monkeypatch.setattr(pu, "UNIVERSE_TTL_S", 0.0)  # every poll finds the snapshot due
    feed = install(Feed([_market(i) for i in range(250)]))
    await _browse()
    await pu.wait_for_passes()
    feed.fail = True
    await _browse()  # schedules the refresh, which fails
    await pu.wait_for_passes()
    stale = await _browse()
    assert stale.data["universe"]["state"] == "stale"
    assert stale.data["universe"]["error"]
    assert stale.data["total"] == 250
    assert stale.data["universe"]["complete"] is True
    assert any("Full-universe refresh failed" in w for w in stale.warnings)


async def test_topic_search_does_not_start_a_universe_pass(install) -> None:
    install(Feed([_market(i) for i in range(5)]))
    try:
        await _browse(query="bitcoin")
    except Exception:  # noqa: BLE001 - the mock has no public-search route; only the pass matters here
        pass
    assert pu._entries == {}


async def test_a_tag_filter_gets_its_own_full_pass(install) -> None:
    feed = install(Feed([_market(i) for i in range(30)]))
    await _browse()
    await pu.wait_for_passes()
    tagged = await _browse(tag_id=2)
    # The untagged snapshot must not answer a tagged browse: that pass is separate.
    assert tagged.data["universe"]["state"] == "scanning"
    await pu.wait_for_passes()
    tagged = await _browse(tag_id=2)
    assert tagged.data["universe"]["state"] == "ready"
    assert any(r.url.params.get("tag_id") == "2" for r in feed.requests)


async def test_passes_for_different_tags_never_run_at_the_same_time() -> None:
    # Each tag key is its own pass; the keyless Gamma budget is shared, so only one runs at a time.
    running = 0
    peak = 0

    async def page(offset: int) -> list[dict[str, Any]]:
        nonlocal running, peak
        running += 1
        peak = max(peak, running)
        await asyncio.sleep(0)  # let the other pass try to start
        running -= 1
        return [_market(i) for i in range(3)] if offset == 0 else []

    for tag in (1, 2, 3):
        pu.request_universe(True, False, page, tag_id=tag, ttl_s=900.0)
    await pu.wait_for_passes()
    assert peak == 1
    assert all(e.snapshot is not None and e.snapshot.complete for e in pu._entries.values())
