"""Awareness v2 news fields through showme: mapping, TOP, BRIEF, INSTANT and story sources.

The base rows come from a real Awareness v2 capture (``tests/fixtures/awareness_v2/news_rows.json``).
That capture leaves ``substance``, ``summary_source``, ``display_summary*``, ``relevance``,
``origin_publisher`` and ``resolved_from`` unpopulated, so the cases that need them derive
variants from the real rows by setting the documented v2 values. Nothing is invented beyond that.
"""

from __future__ import annotations

import asyncio
import copy
import json
from pathlib import Path
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionDeps
from showme.engine.data_sources.awareness import AwarenessResponse, AwarenessUnavailable
from showme.engine.data_sources.awareness.mapping import news_row
from showme.engine.functions.news import brief as brief_mod
from showme.engine.functions.news.awareness_news import prefer_substantive
from showme.engine.functions.news.brief import BRIEFFunction
from showme.engine.functions.news.top import TOPFunction
from showme.instant_line import instant_events

FIXTURE = Path(__file__).parent / "fixtures" / "awareness_v2" / "news_rows.json"
PROVIDERS = [{"provider": "news.gnews", "status": "ok", "last_ok_at": None, "last_error": None, "items_last_ok": 1}]


def _real_rows() -> list[dict[str, Any]]:
    return copy.deepcopy(json.loads(FIXTURE.read_text(encoding="utf-8"))["news_rows"])


class FakeAw:
    """Awareness client double: ``routes`` maps a client path to a payload, a callable, or an exception."""

    def __init__(self, routes: dict[str, Any]) -> None:
        self.routes = routes
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def get(self, path: str, params: dict[str, Any] | None = None) -> AwarenessResponse:
        self.calls.append((path, dict(params or {})))
        if path not in self.routes:
            raise AwarenessUnavailable("news item not found", status_code=404)
        value = self.routes[path]
        if isinstance(value, Exception):
            raise value
        if callable(value):
            value = value(params or {})
        return AwarenessResponse(
            data=value,
            meta={"providers": PROVIDERS, "notes": [], "generated_at": "2026-11-28T23:50:28+00:00"},
        )

    async def healthz(self) -> None:
        return None


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


def _top(client: FakeAw) -> TOPFunction:
    fn = TOPFunction(deps=FunctionDeps())
    fn._awareness = client  # test seam
    return fn


def _ids(rows: list[dict[str, Any]]) -> list[str]:
    return [str(row["id"]) for row in rows]


# --- mapping ---------------------------------------------------------------------------------


def test_real_capture_maps_with_v2_fields_unpopulated() -> None:
    raw = _real_rows()[0]
    row = news_row(raw)
    assert row["publisher"] == "Fortune" and row["url"] == raw["url"]
    # The capture has substance null, so the feed summary is kept as Awareness sent it.
    assert row["substance"] is None
    assert row["summary"] == raw["summary"]
    # An empty relevance object means Awareness gave no verdict: None, not an empty claim.
    assert row["relevance"] is None
    assert row["display_summary"] is None
    assert row["display_summary_publisher"] is None
    assert row["display_summary_url"] is None
    assert row["origin_publisher"] is None and row["resolved_from"] is None


def test_headline_only_row_never_carries_summary_or_excerpt() -> None:
    raw = _real_rows()[0]
    raw.update(
        substance="headline",
        display_summary="Attributed body",
        display_summary_publisher="Fortune",
        display_summary_url="https://fortune.com/a",
    )
    row = news_row(raw)
    assert row["substance"] == "headline"
    assert row["summary"] is None and row["excerpt"] is None
    assert row["display_summary"] is None
    assert row["display_summary_publisher"] is None and row["display_summary_url"] is None


@pytest.mark.parametrize("missing", ["display_summary_publisher", "display_summary_url"])
def test_display_summary_without_attribution_is_dropped(missing: str) -> None:
    raw = _real_rows()[0]
    raw.update(
        substance="summary",
        display_summary="Attributed body",
        display_summary_publisher="Fortune",
        display_summary_url="https://fortune.com/a",
    )
    raw[missing] = None
    row = news_row(raw)
    assert row["display_summary"] is None
    assert row["display_summary_publisher"] is None and row["display_summary_url"] is None


def test_display_summary_passes_with_publisher_and_url() -> None:
    raw = _real_rows()[0]
    raw.update(
        substance="full",
        display_summary="Attributed body",
        display_summary_publisher="Fortune",
        display_summary_url="https://fortune.com/a",
        summary_source="lead",
    )
    row = news_row(raw)
    assert row["substance"] == "full"
    assert row["display_summary"] == "Attributed body"
    assert row["display_summary_publisher"] == "Fortune"
    assert row["display_summary_url"] == "https://fortune.com/a"
    assert row["summary_source"] == "lead"


@pytest.mark.parametrize("source", ["lead", "corroborating"])
def test_borrowed_summary_is_never_shown_unattributed(source: str) -> None:
    raw = _real_rows()[0]
    raw.update(
        substance="summary",
        summary="Another outlet's body text",
        excerpt="Another outlet's excerpt",
        summary_source=source,
    )
    row = news_row(raw)
    assert row["summary_source"] == source
    assert row["summary"] is None and row["excerpt"] is None
    assert row["display_summary"] is None
    assert row["display_summary_publisher"] is None and row["display_summary_url"] is None


@pytest.mark.parametrize("source", ["feed", "meta"])
def test_own_feed_or_meta_summary_is_kept(source: str) -> None:
    raw = _real_rows()[0]
    raw.update(substance="summary", summary="Own body text", summary_source=source)
    row = news_row(raw)
    assert row["summary"] == "Own body text"


def test_instant_event_hides_borrowed_summary() -> None:
    rows = _real_rows()
    rows[0].update(substance="summary", summary="Borrowed body", summary_source="corroborating")
    client = FakeAw({"/news": rows})
    out = _run(instant_events(limit=10, client=client))
    first = {event["id"]: event for event in out["events"]}[rows[0]["id"]]
    assert first["summary"] is None
    assert first["summary_source"] == "corroborating"


def test_relevance_keeps_documented_keys_and_provenance_passes_through() -> None:
    raw = _real_rows()[1]
    raw.update(
        relevance={
            "class": "market",
            "market": True,
            "promo": False,
            "offtopic": False,
            "probs": {"market": 0.91},
            "model": "relevance-v2",
            "internal_debug": "dropped",
        },
        origin_publisher="Dunya",
        resolved_from="google_news",
    )
    row = news_row(raw)
    assert row["relevance"] == {
        "class": "market",
        "market": True,
        "promo": False,
        "offtopic": False,
        "probs": {"market": 0.91},
        "model": "relevance-v2",
    }
    assert row["origin_publisher"] == "Dunya"
    assert row["resolved_from"] == "google_news"


# --- ordering --------------------------------------------------------------------------------


def test_prefer_substantive_orders_full_summary_unknown_headline_and_keeps_all() -> None:
    rows = [
        {"id": "h", "substance": "headline"},
        {"id": "u"},
        {"id": "s1", "substance": "summary"},
        {"id": "f", "substance": "full"},
        {"id": "s2", "substance": "summary"},
    ]
    ordered = prefer_substantive(rows)
    assert _ids(ordered) == ["f", "s1", "s2", "u", "h"]
    assert len(ordered) == len(rows)


def test_top_lists_headline_only_rows_last_and_never_drops_them() -> None:
    rows = _real_rows()
    rows[0]["substance"] = "headline"
    rows[1]["substance"] = "full"
    rows[2]["substance"] = "summary"
    client = FakeAw({"/news": rows})
    result = _run(_top(client).execute(limit=10))
    assert result.data["status"] == "ok" and result.data["count"] == 3
    out = result.data["rows"]
    assert _ids(out) == [rows[1]["id"], rows[2]["id"], rows[0]["id"]]
    assert out[-1]["substance"] == "headline" and out[-1]["summary"] is None


# --- story sources ---------------------------------------------------------------------------


def _story_source(item_id: str, **overrides: Any) -> dict[str, Any]:
    source = {
        "item_id": item_id,
        "publisher_id": "fortune",
        "publisher_name": "Fortune",
        "tier": 3,
        "url": "https://fortune.com/2026/11/28/iran-economy/",
        "published_at": "2026-11-28T21:43:10Z",
        "substance": "full",
        "quality_label": "premium",
    }
    source.update(overrides)
    return source


def test_top_story_detail_passes_story_sources_through() -> None:
    lead = _real_rows()[0]
    sources = [_story_source(lead["id"]), _story_source("other", publisher_name="Reuters", publisher_id="reuters", tier=1, substance="summary")]
    story = {
        "id": "story-1",
        "title": lead["title"],
        "corroboration": 2,
        "publishers": [{"id": "fortune", "name": "Fortune", "tier": 3}],
        "items": [],
        "sources": sources,
        "first_seen_at": None,
        "last_updated_at": None,
    }
    client = FakeAw({f"/news/{lead['id']}": {**lead, "story": story}})
    result = _run(_top(client).execute(story_id=lead["id"]))
    assert result.data["status"] == "ok"
    assert result.data["story"]["sources"] == sources


def test_story_hash_fallback_uses_stories_row_sources_when_detail_has_none() -> None:
    lead = _real_rows()[0]
    sources = [_story_source(lead["id"])]
    story_without_sources = {"id": "story-hash", "title": lead["title"], "corroboration": 1,
                             "publishers": [], "items": [], "first_seen_at": None, "last_updated_at": None}
    client = FakeAw(
        {
            "/stories": [{"id": "story-hash", "lead_item_id": lead["id"], "sources": sources}],
            f"/news/{lead['id']}": {**lead, "story": story_without_sources},
        }
    )
    result = _run(_top(client).execute(story_id="story-hash"))
    assert result.data["status"] == "ok"
    assert result.data["story"]["id"] == "story-hash"
    assert result.data["story"]["sources"] == sources


# --- BRIEF -----------------------------------------------------------------------------------


def test_brief_top_stories_section_prefers_substantive_rows(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(brief_mod, "_portfolio_and_watchlist_symbols", lambda: ([], [], []))
    rows = _real_rows()
    rows[0]["substance"] = "headline"
    rows[1]["substance"] = "summary"
    rows[1].update(
        display_summary="Attributed body",
        display_summary_publisher="Dunya",
        display_summary_url=rows[1]["url"],
    )
    rows[2]["substance"] = "full"
    client = FakeAw({"/news": rows})
    fn = BRIEFFunction(deps=FunctionDeps())
    fn._awareness = client
    result = _run(fn.execute(sections="top_stories", limit=10))
    articles = result.data["articles"]
    assert _ids(articles) == [rows[2]["id"], rows[1]["id"], rows[0]["id"]]
    assert all(a["section"] == "top_stories" for a in articles)
    headline = articles[-1]
    assert headline["substance"] == "headline" and headline.get("summary") is None
    summary_row = articles[1]
    assert summary_row["display_summary"] == "Attributed body"
    assert summary_row["display_summary_publisher"] == "Dunya"
    assert summary_row["display_summary_url"] == rows[1]["url"]


# --- INSTANT ---------------------------------------------------------------------------------


def test_instant_events_expose_v2_fields_and_hide_headline_summary() -> None:
    rows = _real_rows()
    rows[0].update(
        substance="full",
        summary_source="meta",
        display_summary="Attributed body",
        display_summary_publisher="Fortune",
        display_summary_url=rows[0]["url"],
        relevance={"class": "market", "market": True, "promo": False, "offtopic": False, "model": "m"},
        origin_publisher="Fortune",
        resolved_from="direct",
    )
    rows[1]["substance"] = "headline"
    rows[1]["summary"] = "should not show"
    client = FakeAw({"/news": rows})
    out = _run(instant_events(limit=10, client=client))
    by_id = {event["id"]: event for event in out["events"]}
    first = by_id[rows[0]["id"]]
    assert first["substance"] == "full"
    assert first["summary_source"] == "meta"
    assert first["display_summary"] == "Attributed body"
    assert first["display_summary_publisher"] == "Fortune"
    assert first["display_summary_url"] == rows[0]["url"]
    assert first["relevance"]["class"] == "market"
    assert first["origin_publisher"] == "Fortune" and first["resolved_from"] == "direct"
    headline = by_id[rows[1]["id"]]
    assert headline["substance"] == "headline"
    assert headline["summary"] is None and headline["display_summary"] is None
