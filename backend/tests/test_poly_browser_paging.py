"""POLY market browser: paging, sort, tag filter, events mode, end-date window, tags.

Every network call is replaced by an httpx MockTransport. No test touches the network.
"""

from __future__ import annotations

import asyncio
from typing import Any

import httpx
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.data_sources.alt import polymarket_adapter as pa
from showme.engine.functions.misc import poly as poly_mod
from showme.engine.functions.misc import poly_detail as polyd_mod
from showme.providers import _http


def _market(i: int, *, liquidity: float | None = 20_000.0, end: str = "2099-01-01T00:00:00Z",
            start: str = "2026-01-01T00:00:00Z", volume: float | None = None,
            yes: str = "0.6") -> dict[str, Any]:
    no = f"{1 - float(yes):.2f}"
    return {
        "id": str(i),
        "slug": f"market-{i}",
        "question": f"Question {i}?",
        "closed": False,
        "active": True,
        "endDate": end,
        "startDate": start,
        "liquidity": None if liquidity is None else str(liquidity),
        "volume": str(volume if volume is not None else 100_000 - i),
        "outcomes": '["Yes", "No"]',
        "outcomePrices": f'["{yes}", "{no}"]',
    }


class Gamma:
    """Records every request and answers /markets, /events and /tags like Gamma does."""

    def __init__(self, markets=None, events=None, tags=None, fail_paths=(), search_events=None):
        self.markets = markets or []
        self.events = events or []
        self.tags = tags if tags is not None else []
        self.search_events = search_events or []
        self.fail_paths = set(fail_paths)
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = request.url.path.rstrip("/")
        if any(path.endswith(p) for p in self.fail_paths):
            return httpx.Response(503, json={"error": "down"})
        params = request.url.params
        if path.endswith("/public-search"):
            return httpx.Response(200, json={"events": self.search_events})
        offset = int(params.get("offset", "0"))
        limit = int(params.get("limit", "100"))
        if path.endswith("/tags"):
            return httpx.Response(200, json=self.tags[:limit])
        if path.endswith("/events"):
            rows = list(self.events)
            if "closed" in params:
                wanted = params["closed"] == "true"
                rows = [r for r in rows if bool(r.get("closed")) is wanted]
            return httpx.Response(200, json=rows[offset:offset + limit])
        if path.endswith("/markets"):
            rows = list(self.markets)
            if "closed" in params:
                wanted = params["closed"] == "true"
                rows = [r for r in rows if bool(r.get("closed")) is wanted]
            return httpx.Response(200, json=rows[offset:offset + limit])
        return httpx.Response(404, json={})


@pytest.fixture
def gamma_client(monkeypatch: pytest.MonkeyPatch):
    """Route the keyless path (no adapter injected) through a mock client."""
    poly_mod._tag_cache.update({"at": 0.0, "rows": None})
    holder: dict[str, Any] = {}

    def install(gamma: Gamma) -> Gamma:
        client = httpx.AsyncClient(transport=httpx.MockTransport(gamma))

        async def _get_client():
            return client

        monkeypatch.setattr(_http, "get_client", _get_client)
        holder["gamma"] = gamma
        return gamma

    yield install
    poly_mod._tag_cache.update({"at": 0.0, "rows": None})


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


def _poly(**params: Any):
    kwargs: dict[str, Any] = {"min_liquidity_usd": 0, **params}
    return _run(poly_mod.POLYFunction(FunctionDeps()).execute(**kwargs))


# ── registration ─────────────────────────────────────────────────────────────

def test_poly_and_polyd_are_registered_for_dispatch() -> None:
    assert FunctionRegistry.get("POLY") is not None
    assert FunctionRegistry.get("POLYD") is not None


# ── paging ────────────────────────────────────────────────────────────────────

def test_offset_pages_the_sorted_window_without_overlap(gamma_client) -> None:
    gamma = gamma_client(Gamma(markets=[_market(i) for i in range(45)]))
    first = _poly(status="open", limit=20, offset=0)
    second = _poly(status="open", limit=20, offset=20)
    third = _poly(status="open", limit=20, offset=40)
    slugs = [m["slug"] for page in (first, second, third) for m in page.data["markets"]]
    assert len(slugs) == len(set(slugs)) == 45
    assert first.data["total"] == 45
    assert first.data["has_more"] is True
    assert third.data["has_more"] is False
    assert len(third.data["markets"]) == 5
    assert first.data["offset"] == 0 and second.data["offset"] == 20
    assert gamma.requests, "the keyless path must call Gamma"


def test_total_counts_the_whole_filtered_window_not_only_the_page(gamma_client) -> None:
    gamma_client(Gamma(markets=[_market(i) for i in range(30)]))
    result = _poly(status="open", limit=10)
    assert len(result.data["markets"]) == 10
    assert result.data["total"] == 30
    assert result.data["market_count"] == 30
    assert result.data["total_is_lower_bound"] is False


def test_saturated_scan_marks_total_as_a_lower_bound(gamma_client, monkeypatch) -> None:
    monkeypatch.setattr(poly_mod, "SCAN_CAP", 40)
    gamma_client(Gamma(markets=[_market(i) for i in range(200)]))
    result = _poly(status="open", limit=20)
    assert result.data["scan_cap"] == 40
    assert result.data["total_is_lower_bound"] is True
    assert result.data["total"] == 40
    assert any("Scan capped" in w for w in result.warnings)


def test_limit_is_clamped_to_the_page_maximum(gamma_client) -> None:
    gamma_client(Gamma(markets=[_market(i) for i in range(5)]))
    result = _poly(status="open", limit=5000)
    assert result.data["limit"] == 100


# ── sort ──────────────────────────────────────────────────────────────────────

def test_date_sort_orders_newest_start_first_and_gaps_last(gamma_client) -> None:
    markets = [
        _market(1, start="2026-03-01T00:00:00Z"),
        _market(2, start="2026-06-01T00:00:00Z"),
        {**_market(3), "startDate": None, "createdAt": None},
    ]
    gamma = gamma_client(Gamma(markets=markets))
    result = _poly(status="open", sort="date", limit=10)
    assert [m["slug"] for m in result.data["markets"]] == ["market-2", "market-1", "market-3"]
    assert any(r.url.params.get("order") == "startDate" for r in gamma.requests)


def test_closes_sort_orders_soonest_end_first(gamma_client) -> None:
    markets = [
        _market(1, end="2099-06-01T00:00:00Z"),
        _market(2, end="2099-02-01T00:00:00Z"),
    ]
    gamma = gamma_client(Gamma(markets=markets))
    result = _poly(status="open", sort="closes", limit=10)
    assert [m["slug"] for m in result.data["markets"]] == ["market-2", "market-1"]
    closes_requests = [r for r in gamma.requests if r.url.params.get("order") == "endDate"]
    assert closes_requests and all(r.url.params["ascending"] == "true" for r in closes_requests)


def test_invalid_sort_falls_back_to_volume(gamma_client) -> None:
    gamma_client(Gamma(markets=[_market(i) for i in range(3)]))
    assert _poly(status="open", sort="bogus").data["sort"] == "volume"


# ── tag filter and tag catalogue ─────────────────────────────────────────────

def test_tag_id_is_sent_to_gamma_markets(gamma_client) -> None:
    gamma = gamma_client(Gamma(markets=[_market(1)]))
    _poly(status="open", tag_id=2)
    market_calls = [r for r in gamma.requests if r.url.path.endswith("/markets")]
    assert market_calls and all(r.url.params.get("tag_id") == "2" for r in market_calls)


def test_include_tags_returns_the_catalogue_as_chips(gamma_client) -> None:
    tags = [{"id": 1, "label": "Sports", "slug": "sports"}, {"id": 2, "label": "Politics", "slug": "politics"},
            {"id": 3, "label": None, "slug": "unlabelled"}]
    gamma = gamma_client(Gamma(markets=[_market(1)], tags=tags))
    result = _poly(status="open", include_tags=True)
    assert [t["label"] for t in result.data["tags"]] == ["Sports", "Politics"]
    assert any(r.url.path.endswith("/tags") and r.url.params["order"] == "id" for r in gamma.requests)


def test_tag_catalogue_is_cached_for_an_hour(gamma_client) -> None:
    gamma = gamma_client(Gamma(markets=[_market(1)], tags=[{"id": 1, "label": "Sports"}]))
    _poly(status="open", include_tags=True)
    _poly(status="open", include_tags=True)
    tag_calls = [r for r in gamma.requests if r.url.path.endswith("/tags")]
    assert len(tag_calls) == 1


def test_tag_failure_is_a_disclosed_warning_not_an_outage(gamma_client) -> None:
    gamma_client(Gamma(markets=[_market(1)], fail_paths=("/tags",)))
    result = _poly(status="open", include_tags=True)
    assert result.data["status"] == "ok"
    assert result.data["tags"] == []
    assert any("tag catalogue unavailable" in w for w in result.warnings)


def test_adapter_fetch_passes_offset_and_order_to_gamma() -> None:
    gamma = Gamma(markets=[_market(i) for i in range(250)])

    async def run():
        client = httpx.AsyncClient(transport=httpx.MockTransport(gamma))
        return await pa.fetch_markets(client, None, limit=50, offset=100, order="liquidity", ascending=True)

    rows = _run(run())
    assert [r["slug"] for r in rows][:2] == ["market-100", "market-101"]
    first = gamma.requests[0]
    assert first.url.params["order"] == "liquidity"
    assert first.url.params["ascending"] == "true"


# ── end-date window and liquidity disclosure ─────────────────────────────────

def test_end_before_keeps_markets_ending_on_or_before_the_day(gamma_client) -> None:
    markets = [
        _market(1, end="2099-01-10T12:00:00Z"),
        _market(2, end="2099-02-01T00:00:00Z"),
        {**_market(3), "endDate": None},
    ]
    gamma_client(Gamma(markets=markets))
    result = _poly(status="open", end_before="2099-01-10")
    assert [m["slug"] for m in result.data["markets"]] == ["market-1"]
    assert result.data["end_window_removed"] == 2
    assert result.data["end_before"] == "2099-01-10"


def test_bad_end_before_is_ignored_with_a_warning(gamma_client) -> None:
    gamma_client(Gamma(markets=[_market(1)]))
    result = _poly(status="open", end_before="next tuesday")
    assert result.data["end_before"] is None
    assert any("end_before must be YYYY-MM-DD" in w for w in result.warnings)


def test_markets_without_published_liquidity_are_kept_and_counted(gamma_client) -> None:
    markets = [_market(1, liquidity=50_000), _market(2, liquidity=None), _market(3, liquidity=100)]
    gamma_client(Gamma(markets=markets))
    result = _poly(status="open", min_liquidity_usd=10_000)
    assert {m["slug"] for m in result.data["markets"]} == {"market-1", "market-2"}
    assert result.data["liquidity_floor_removed"] == 1
    assert result.data["liquidity_unknown"] == 1
    assert any("publish no liquidity figure" in w for w in result.warnings)


# ── events mode ───────────────────────────────────────────────────────────────

def _event(slug: str, subs: list[dict[str, Any]], *, closed: bool = False, liquidity: float = 90_000.0) -> dict[str, Any]:
    return {"id": slug, "slug": slug, "title": f"Event {slug}", "active": not closed, "closed": closed,
            "endDate": "2099-03-01T00:00:00Z", "startDate": "2026-01-01T00:00:00Z",
            "volume": "250000", "liquidity": str(liquidity),
            "tags": [{"id": "1", "label": "Politics"}], "markets": subs}


def test_events_mode_lists_events_with_labelled_sub_market_outcomes(gamma_client) -> None:
    subs = [
        {"question": "Will A win?", "groupItemTitle": "A", "slug": "a", "closed": False,
         "active": True, "outcomes": '["Yes", "No"]', "outcomePrices": '["0.7", "0.3"]', "volume": "1"},
        {"question": "Will B win?", "groupItemTitle": "B", "slug": "b", "closed": False,
         "active": True, "outcomes": '["Yes", "No"]', "outcomePrices": '["0.2", "0.8"]', "volume": "1"},
    ]
    gamma = gamma_client(Gamma(events=[_event("race", subs)]))
    result = _poly(status="open", mode="events")
    assert any(r.url.path.endswith("/events") for r in gamma.requests)
    market = result.data["markets"][0]
    assert market["kind"] == "event"
    assert market["sub_market_count"] == 2
    assert market["best_outcome"] == "A"
    outcomes = {(r["outcome"], r["price"]) for r in result.data["rows"]}
    assert ("A", 0.7) in outcomes and ("B", 0.2) in outcomes
    assert all(r["market_id"] == "race" for r in result.data["rows"])


def test_events_mode_binary_event_keeps_yes_and_no(gamma_client) -> None:
    subs = [{"question": "Will it rain?", "slug": "rain", "closed": False, "active": True,
             "outcomes": '["Yes", "No"]', "outcomePrices": '["0.4", "0.6"]', "volume": "1"}]
    gamma_client(Gamma(events=[_event("rain", subs)]))
    rows = _poly(status="open", mode="events").data["rows"]
    assert {(r["outcome"], round(r["price"], 2)) for r in rows} == {("Yes", 0.4), ("No", 0.6)}


def test_events_mode_resolved_is_disclosed_as_closed_events(gamma_client) -> None:
    subs = [{"question": "Closed?", "slug": "c", "closed": True, "active": False,
             "outcomes": '["Yes", "No"]', "outcomePrices": '["1", "0"]', "volume": "1"}]
    gamma_client(Gamma(events=[_event("done", subs, closed=True)]))
    result = _poly(status="resolved", mode="events")
    assert any("Events have no UMA resolution field" in w for w in result.warnings)


def test_events_mode_outage_returns_provider_unavailable(gamma_client) -> None:
    gamma_client(Gamma(events=[], fail_paths=("/events",)))
    result = _poly(status="open", mode="events")
    assert result.data["status"] == "provider_unavailable"
    assert result.data["markets"] == []


# ── status honesty is unchanged ──────────────────────────────────────────────

def test_status_open_still_drops_past_end_dates(gamma_client) -> None:
    markets = [_market(1), _market(2, end="2001-01-01T00:00:00Z")]
    gamma_client(Gamma(markets=markets))
    result = _poly(status="open")
    assert [m["slug"] for m in result.data["markets"]] == ["market-1"]


def test_market_rows_carry_a_polymarket_url(gamma_client) -> None:
    gamma_client(Gamma(markets=[_market(7)]))
    result = _poly(status="open")
    assert result.data["markets"][0]["url"] == "https://polymarket.com/market/market-7"


# ── POLYD and the registry wiring stay honest for Polymarket ──────────────────

def test_polyd_module_still_exposes_the_polymarket_sections() -> None:
    assert "book" in polyd_mod.SECTIONS and "trades" in polyd_mod.SECTIONS


def test_grouped_event_lists_only_leading_outcomes_and_counts_the_rest(gamma_client) -> None:
    subs = [{"question": f"Will {c} win?", "groupItemTitle": c, "slug": f"s-{c}", "closed": False,
             "active": True, "outcomes": '["Yes", "No"]', "outcomePrices": f'["{p}", "{round(1 - p, 2)}"]',
             "volume": "1"}
            for c, p in (("A", 0.10), ("B", 0.50), ("C", 0.05), ("D", 0.30), ("E", 0.02))]
    gamma_client(Gamma(events=[_event("big", subs)]))
    result = _poly(status="open", mode="events")
    market = result.data["markets"][0]
    assert market["sub_market_count"] == 5
    assert len(market["sub_markets"]) == 3
    rows = [r for r in result.data["rows"] if r["market_id"] == "big"]
    assert [r["outcome"] for r in rows] == ["B", "D", "A"]
    assert all(r["sub_market_count"] == 5 for r in rows)


def test_top_odds_discloses_that_it_ranks_the_scan_window(gamma_client) -> None:
    gamma_client(Gamma(markets=[_market(1)]))
    result = _poly(status="open", sort="prob")
    assert any("Top odds ranks" in w for w in result.warnings)


# ── review fixes: floor disclosure, tag disclosure, finite numbers, alignment ──

def test_floor_count_is_exact_because_gamma_is_not_asked_to_pre_filter(gamma_client) -> None:
    # Gamma's liquidity_num_min would drop the row before the handler can count it,
    # so liquidity_floor_removed read 0 while rows were hidden. The floor is local now.
    markets = [_market(1, liquidity=50_000), _market(2, liquidity=None), _market(3, liquidity=100)]
    gamma = gamma_client(Gamma(markets=markets))
    result = _poly(status="open", min_liquidity_usd=10_000)
    assert all(r.url.params.get("liquidity_num_min", "0") == "0" for r in gamma.requests)
    assert result.data["liquidity_floor_removed"] == 1
    assert result.data["total"] == 2


def test_unknown_liquidity_is_disclosed_even_without_a_floor(gamma_client) -> None:
    gamma_client(Gamma(markets=[_market(1, liquidity=None), _market(2, liquidity=500)]))
    result = _poly(status="open", min_liquidity_usd=0)
    assert result.data["liquidity_unknown"] == 1
    assert any("does not include them" in w for w in result.warnings)


def test_tag_is_disclosed_as_ignored_for_a_topic_search(gamma_client) -> None:
    gamma_client(Gamma(search_events=[{"id": "e1", "markets": [_market(1)]}]))
    result = _poly(status="all", query="fed", tag_id=2)
    assert any("tag filter is not applied" in w for w in result.warnings)
    assert any("most relevant public-search matches" in w for w in result.warnings)


def test_topic_search_without_a_tag_names_its_relevance_limit(gamma_client) -> None:
    gamma_client(Gamma(search_events=[{"id": "e1", "markets": [_market(1)]}]))
    result = _poly(status="all", query="fed")
    assert not any("tag filter" in w for w in result.warnings)
    assert any("most relevant public-search matches" in w for w in result.warnings)


def test_nan_and_junk_numbers_never_reach_the_payload(gamma_client) -> None:
    gamma_client(Gamma(markets=[_market(1)]))
    result = _poly(status="open", min_liquidity_usd="nan", timeout="abc")
    assert result.data["min_liquidity_usd"] == 0
    assert poly_mod._to_float("nan") is None
    assert poly_mod._to_float("inf") is None
    assert poly_mod._to_float("-inf") is None
    assert poly_mod._to_float("0.25") == 0.25
    # Strict JSON: NaN or Infinity anywhere would make this raise.
    import json
    json.dumps(result.data, allow_nan=False)


def test_outcome_prices_stay_aligned_when_one_price_is_missing() -> None:
    shaped = poly_mod._shape_market({
        "slug": "aligned", "question": "Aligned?",
        "outcomes": '["Yes", "No"]', "outcomePrices": '["", "0.4"]',
    })
    rows = poly_mod._expand_outcome_rows([shaped])
    # The missing Yes price must not shift 0.4 onto Yes.
    assert [(r["outcome"], r["price"]) for r in rows] == [("No", 0.4)]
