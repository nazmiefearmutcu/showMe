"""News signals, per-story velocity, LLM analysis and translation (no network, no real LLM).

Covered: velocity buckets and the no-data case, triangulation, keyword spikes, ranking,
the wire-unavailable path, the analysis JSON parser, the analysis and translation routes
(LLM and provider absent, cached, success), and DeepL response handling over a mock transport.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.engine.agents import llm_router
from showme.engine.functions.news.awareness_news import apply_velocity, wire_snapshot
from showme.engine.functions.news.nalrt import NewsAlertFunction
from showme.engine.functions.news.ni import NIFunction
from showme.engine.functions.news.top import TOPFunction
from showme.engine.core.base_function import FunctionRegistry
from showme.engine.services import news_ai, news_signals
from showme.server_routes import news_ai as news_ai_routes

NOW = datetime(2026, 11, 29, 12, 0, tzinfo=timezone.utc)


def _ts(minutes_ago: float) -> str:
    return (NOW - timedelta(minutes=minutes_ago)).isoformat().replace("+00:00", "Z")


def _wire(story_id: str, minutes_ago: float) -> dict[str, Any]:
    return {"id": f"{story_id}-{minutes_ago}", "story_id": story_id, "published_at": _ts(minutes_ago)}


def _row(row_id: str, title: str, minutes_ago: float, *, story_id: str | None = None, sources: int = 1) -> dict[str, Any]:
    return {
        "id": row_id,
        "story_id": story_id or row_id,
        "title": title,
        "published_at": _ts(minutes_ago),
        "story_size": sources,
    }


# ------------------------------------------------------------- velocity


def test_velocity_counts_recent_and_prior_hour_per_story() -> None:
    items = [_wire("s1", 10), _wire("s1", 30), _wire("s1", 90), _wire("s2", 200)]
    vel = news_signals.story_velocity(items, NOW)
    assert vel["s1"] == {"trend": "rising", "recent": 2, "prior": 1, "window_min": 60}
    assert "s2" not in vel  # outside both windows: no velocity, not a zero


def test_velocity_falling_and_stable() -> None:
    vel = news_signals.story_velocity([_wire("f", 10), _wire("f", 70), _wire("f", 80), _wire("t", 5), _wire("t", 65)], NOW)
    assert vel["f"]["trend"] == "falling"
    assert vel["t"]["trend"] == "stable"


def test_velocity_ignores_items_without_story_or_timestamp() -> None:
    items = [{"story_id": None, "published_at": _ts(5)}, {"story_id": "x", "published_at": "not a date"}]
    assert news_signals.story_velocity(items, NOW) == {}


def test_parse_utc_accepts_z_and_naive_and_rejects_garbage() -> None:
    assert news_signals.parse_utc("2026-11-29T11:00:00Z") == datetime(2026, 11, 29, 11, tzinfo=timezone.utc)
    assert news_signals.parse_utc("2026-11-29T11:00:00") == datetime(2026, 11, 29, 11, tzinfo=timezone.utc)
    assert news_signals.parse_utc("") is None
    assert news_signals.parse_utc(None) is None


# ------------------------------------------------------------- signals


def test_velocity_spike_needs_rising_and_three_recent_items() -> None:
    rows = [_row("a", "Chip export rules tighten", 5, story_id="sa")]
    spike = {"sa": {"trend": "rising", "recent": 4, "prior": 1, "window_min": 60}}
    kinds = [s["kind"] for s in news_signals.detect_signals(rows, spike, NOW)]
    assert "velocity_spike" in kinds
    weak = {"sa": {"trend": "rising", "recent": 2, "prior": 0, "window_min": 60}}
    assert "velocity_spike" not in [s["kind"] for s in news_signals.detect_signals(rows, weak, NOW)]


def test_triangulation_at_three_sources() -> None:
    rows = [_row("a", "Fed holds rates", 30, sources=3), _row("b", "Oil dips", 30, sources=2)]
    sigs = news_signals.detect_signals(rows, {}, NOW)
    tri = [s for s in sigs if s["kind"] == "triangulation"]
    assert len(tri) == 1 and tri[0]["evidence"] == ["a"]
    # No wire evidence for this story, so the count is the collapsed report count and the label says so.
    assert tri[0]["label"] == "Same story in 3 reports (publisher count not known)"


def test_keyword_spike_counts_distinct_stories_and_compares_prior_hour() -> None:
    rows = [
        _row("r1", "Tariff threat hits chipmakers", 5),
        _row("r2", "New tariff deadline announced", 20),
        _row("r3", "Tariff relief widens trade gap", 40),
        _row("p1", "Tariff review last year", 90),
    ]
    sigs = [s for s in news_signals.detect_signals(rows, {}, NOW) if s["kind"] == "keyword_spike"]
    assert len(sigs) == 1
    assert sigs[0]["title"] == "tariff"
    assert sorted(sigs[0]["evidence"]) == ["r1", "r2", "r3"]
    assert sigs[0]["label"] == "'tariff' in 3 stories in the last hour (was 1)"


def test_keyword_spike_not_raised_when_prior_hour_is_as_busy() -> None:
    rows = [
        _row("r1", "Copper rally resumes", 5),
        _row("r2", "Copper stocks climb", 10),
        _row("r3", "Copper output rises", 15),
        _row("p1", "Copper miners report", 70),
        _row("p2", "Copper prices steady", 80),
        _row("p3", "Copper demand firm", 100),
    ]
    sigs = [s for s in news_signals.detect_signals(rows, {}, NOW) if s["kind"] == "keyword_spike"]
    assert sigs == []


def test_signals_are_ranked_and_capped() -> None:
    rows = [_row(f"r{i}", f"Headline number {i}", 5, sources=3) for i in range(12)]
    sigs = news_signals.detect_signals(rows, {}, NOW)
    assert len(sigs) == news_signals.MAX_SIGNALS
    severities = [s["severity"] for s in sigs]
    assert severities == sorted(severities, reverse=True)


def test_apply_velocity_without_wire_marks_rows_unknown() -> None:
    rows = [_row("a", "Gold climbs", 5, story_id="sa", sources=3)]
    responses, block = apply_velocity(rows, {"responses": [], "items": None, "reason": "awareness down"}, NOW)
    assert responses == []
    assert rows[0]["velocity"] is None
    assert block["velocity_available"] is False and block["velocity_reason"] == "awareness down"
    assert any(s["kind"] == "triangulation" for s in block["signals"])


def test_apply_velocity_with_wire_attaches_per_story() -> None:
    rows = [_row("a", "Gold climbs", 5, story_id="sa"), _row("b", "Silver flat", 5, story_id="sb")]
    snapshot = {"responses": [], "items": [_wire("sa", 5), _wire("sa", 10), _wire("sa", 15)], "reason": None}
    _, block = apply_velocity(rows, snapshot, NOW)
    assert rows[0]["velocity"]["trend"] == "rising"
    assert rows[1]["velocity"] is None
    assert block["velocity_available"] is True and block["wire_items"] == 3


def test_top_and_ni_register_in_the_function_registry() -> None:
    assert FunctionRegistry.get("TOP") is not None
    assert FunctionRegistry.get("NI") is not None
    assert FunctionRegistry.get("NALRT") is not None


def test_wire_snapshot_is_a_coroutine_for_the_pane_handlers() -> None:
    # The request behaviour (wire first, pane request last) is covered in test_awareness_news_functions.
    import inspect

    assert inspect.iscoroutinefunction(wire_snapshot)
    assert TOPFunction is not None and NIFunction is not None and NewsAlertFunction is not None


# ------------------------------------------------------------- analysis parser


def test_parse_analysis_reads_the_first_json_object_and_validates_fields() -> None:
    text = (
        'Here you go {"summary": "Fed holds rates.", "key_points": ["No cut", "Dots higher"], '
        '"risk_signals": ["inflation"], "topics": ["central_bank"], '
        '"sentiment": {"label": "NEUTRAL", "confidence": 1.7}, "urgency": "HIGH", '
        '"outlook": "Markets reprice cuts.", "keywords": ["fed"]}'
    )
    out = news_ai.parse_analysis(text)
    assert out is not None
    assert out["summary"] == "Fed holds rates."
    assert out["sentiment"] == {"label": "neutral", "confidence": 1.0}
    assert out["urgency"] == "high"
    assert out["key_points"] == ["No cut", "Dots higher"]


def test_parse_analysis_rejects_non_json_and_empty_objects() -> None:
    assert news_ai.parse_analysis("no json here") is None
    assert news_ai.parse_analysis('{"sentiment": {"label": "positive"}}') is None
    assert news_ai.parse_analysis("{broken json") is None


def test_parse_analysis_drops_unknown_labels_instead_of_guessing() -> None:
    out = news_ai.parse_analysis('{"summary": "x", "sentiment": {"label": "bullish"}, "urgency": "flash"}')
    assert out is not None
    assert out["sentiment"]["label"] is None
    assert out["urgency"] is None


# ------------------------------------------------------------- routes


@pytest.fixture()
def cache_file(tmp_path, monkeypatch):
    path = tmp_path / "news_ai.sqlite"
    monkeypatch.setattr(news_ai, "cache_path", lambda: path)
    return path


@pytest.fixture()
def client(cache_file, monkeypatch) -> TestClient:
    monkeypatch.delenv("SHOWME_TRANSLATE_PROVIDER", raising=False)
    monkeypatch.delenv("SHOWME_DEEPL_KEY", raising=False)
    monkeypatch.delenv("DEEPL_API_KEY", raising=False)
    app = FastAPI()
    news_ai_routes.register(app, None)
    return TestClient(app)


ANALYZE = {"story_id": "story-1", "title": "Fed holds rates", "summary": "The Fed kept rates unchanged.", "language": "en"}


def _fake_complete(text: str = "", error: str | None = None, model: str = "claude-haiku"):
    async def fake(self, req):  # noqa: ARG001
        return llm_router.LLMResult(text=text, model=model if not error else "none", error=error)

    return fake


def test_analyze_without_llm_says_it_needs_a_provider(client, monkeypatch) -> None:
    monkeypatch.setattr(llm_router.LLMRouter, "complete", _fake_complete(error="no LLM provider configured"))
    res = client.post("/api/news/analyze", json=ANALYZE).json()
    assert res["status"] == "llm_required"
    assert "needs an LLM provider" in res["reason"]
    assert "analysis" not in res


def test_analyze_success_is_cached_by_story_and_names_the_model(client, monkeypatch) -> None:
    calls = {"n": 0}
    text = '{"summary": "Fed held rates.", "key_points": ["Unchanged"], "sentiment": {"label": "neutral", "confidence": 0.6}, "urgency": "medium"}'

    async def counting(self, req):  # noqa: ARG001
        calls["n"] += 1
        return llm_router.LLMResult(text=text, model="claude-haiku")

    monkeypatch.setattr(llm_router.LLMRouter, "complete", counting)
    first = client.post("/api/news/analyze", json=ANALYZE).json()
    assert first["status"] == "ok" and first["cached"] is False
    assert first["model"] == "claude-haiku" and first["model_generated"] is True
    assert "headline and the feed summary" in first["fetch_note"]
    second = client.post("/api/news/analyze", json=ANALYZE).json()
    assert second["cached"] is True and second["analysis"]["summary"] == "Fed held rates."
    assert calls["n"] == 1


def test_analyze_unparseable_model_output_is_an_error_not_a_fake(client, monkeypatch) -> None:
    monkeypatch.setattr(llm_router.LLMRouter, "complete", _fake_complete(text="I cannot do that"))
    res = client.post("/api/news/analyze", json=ANALYZE).json()
    assert res["status"] == "error"
    assert "analysis" not in res


def test_translate_without_provider_says_provider_required(client) -> None:
    res = client.post(
        "/api/news/translate",
        json={"story_id": "s9", "title": "Wirtschaft wächst", "language": "de"},
    ).json()
    assert res["status"] == "provider_required"
    assert "Translation needs a provider" in res["reason"]


def test_translate_english_story_is_already_en(client) -> None:
    res = client.post("/api/news/translate", json={"story_id": "s1", "title": "Hi", "language": "en"}).json()
    assert res["status"] == "already_en"


def test_translate_success_uses_provider_and_caches(client, monkeypatch) -> None:
    monkeypatch.setenv("SHOWME_TRANSLATE_PROVIDER", "deepl")
    monkeypatch.setenv("SHOWME_DEEPL_KEY", "test-key:fx")
    calls = {"n": 0}

    async def fake_deepl(texts, key, target="EN", *, transport=None):  # noqa: ARG001
        calls["n"] += 1
        return "de", [f"EN {t}" for t in texts]

    monkeypatch.setattr(news_ai, "deepl_translate", fake_deepl)
    body = {"story_id": "s2", "title": "Wirtschaft", "summary": "Kurz", "language": "de"}
    first = client.post("/api/news/translate", json=body).json()
    assert first["status"] == "ok"
    assert first["detected_language"] == "de" and first["provider"] == "deepl"
    assert first["translated"] == {"title": "EN Wirtschaft", "summary": "EN Kurz"}
    second = client.post("/api/news/translate", json=body).json()
    assert second["cached"] is True and calls["n"] == 1


def test_translate_provider_error_is_reported_with_reason(client, monkeypatch) -> None:
    monkeypatch.setenv("SHOWME_TRANSLATE_PROVIDER", "deepl")
    monkeypatch.setenv("SHOWME_DEEPL_KEY", "k")

    async def failing(texts, key, target="EN", *, transport=None):  # noqa: ARG001
        raise RuntimeError("DeepL returned HTTP 456")

    monkeypatch.setattr(news_ai, "deepl_translate", failing)
    res = client.post("/api/news/translate", json={"story_id": "s3", "title": "Texte", "language": "fr"}).json()
    assert res["status"] == "error" and "456" in res["reason"]


def test_deepl_endpoint_uses_free_host_for_fx_keys() -> None:
    assert news_ai.deepl_endpoint("abc:fx") == news_ai.DEEPL_FREE_URL
    assert news_ai.deepl_endpoint("abc") == news_ai.DEEPL_PRO_URL


def test_deepl_translate_parses_response_over_mock_transport() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(
            200,
            json={"translations": [{"detected_source_language": "DE", "text": "Economy grows"}]},
        )

    detected, out = asyncio.run(news_ai.deepl_translate(
        ["Wirtschaft wächst"], "key:fx", "EN", transport=httpx.MockTransport(handler)
    ))
    assert detected == "de" and out == ["Economy grows"]
    assert seen[0].headers["Authorization"] == "DeepL-Auth-Key key:fx"


def test_deepl_translate_http_error_raises_with_status() -> None:
    def handler(request: httpx.Request) -> httpx.Response:  # noqa: ARG001
        return httpx.Response(403, json={"message": "forbidden"})

    with pytest.raises(RuntimeError, match="HTTP 403"):
        asyncio.run(news_ai.deepl_translate(["x"], "k", "EN", transport=httpx.MockTransport(handler)))


# ------------------------------------------------- wire cap and prior-hour coverage


def test_capped_wire_that_stops_short_of_prior_hour_marks_velocity_unavailable() -> None:
    # 200 items all newer than 30 minutes: the cap cut the prior hour away, so counts are partial.
    items = [_wire("s1", 1 + i * 0.1) for i in range(200)]
    rows = [_row("r1", "Fed holds rates", 5, story_id="s1")]
    _, block = apply_velocity(rows, {"responses": [], "items": items, "reason": None}, now=NOW)
    assert block["velocity_available"] is False
    assert "limit" in block["velocity_reason"]
    assert rows[0]["velocity"] is None


def test_capped_wire_reaching_the_prior_hour_keeps_velocity() -> None:
    # 200 items spanning past 120 minutes: every item of the prior hour is present.
    items = [_wire("s1", 1 + i * 0.7) for i in range(200)]
    rows = [_row("r1", "Fed holds rates", 5, story_id="s1")]
    _, block = apply_velocity(rows, {"responses": [], "items": items, "reason": None}, now=NOW)
    assert block["velocity_available"] is True
    assert rows[0]["velocity"] is not None


def test_short_wire_list_is_complete_without_a_coverage_check() -> None:
    assert news_signals.wire_covers_prior_hour([_wire("s1", 1)] * 3, NOW, 200) is True
    assert news_signals.wire_covers_prior_hour([_wire("s1", 1)] * 200, NOW, 200) is False
    capped_exact = [_wire("s1", 120.0)] + [_wire("s1", 1)] * 199
    assert news_signals.wire_covers_prior_hour(capped_exact, NOW, 200) is True


def test_translate_detected_english_is_already_en_and_key_never_echoed(client, monkeypatch) -> None:
    monkeypatch.setenv("SHOWME_TRANSLATE_PROVIDER", "deepl")
    monkeypatch.setenv("SHOWME_DEEPL_KEY", "secret-test-key:fx")

    async def detects_english(texts, key, target="EN", *, transport=None):  # noqa: ARG001
        return "en", list(texts)

    monkeypatch.setattr(news_ai, "deepl_translate", detects_english)
    res = client.post("/api/news/translate", json={"story_id": "s4", "title": "Markets rise"}).json()
    assert res["status"] == "already_en"
    assert res["provider"] == "deepl" and res["cached"] is False
    other = client.post(
        "/api/news/translate", json={"story_id": "s5", "title": "Texte", "language": "fr"}
    )
    assert "secret-test-key" not in other.text


def test_analyze_changed_headline_is_a_cache_miss(client, monkeypatch) -> None:
    calls = {"n": 0}
    text = '{"summary": "Fed held rates.", "key_points": ["Unchanged"]}'

    async def counting(self, req):  # noqa: ARG001
        calls["n"] += 1
        return llm_router.LLMResult(text=text, model="claude-haiku")

    monkeypatch.setattr(llm_router.LLMRouter, "complete", counting)
    first = client.post("/api/news/analyze", json=ANALYZE).json()
    assert first["cached"] is False
    edited = dict(ANALYZE, title=ANALYZE["title"] + " (updated)")
    second = client.post("/api/news/analyze", json=edited).json()
    assert second["cached"] is False
    assert calls["n"] == 2


# ------------------------------------------- paged wire (cursor) and route/notifier wiring


def _wire_now(story_id: str, minutes_ago: float, prefix: str = "w") -> dict[str, Any]:
    """Wire item stamped relative to the real clock, which fetch_wire reads itself."""
    stamp = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
    return {
        "id": f"{prefix}-{story_id}-{minutes_ago}",
        "story_id": story_id,
        "published_at": stamp.isoformat().replace("+00:00", "Z"),
    }


class _PagedWireClient:
    """Fake awareness client: ``pages`` maps the cursor sent (None for the first page) to a page."""

    def __init__(self, pages: dict[str | None, tuple[list[dict[str, Any]], str | None]]) -> None:
        self.pages = pages
        self.calls: list[dict[str, Any]] = []

    async def get(self, path: str, params: dict[str, Any] | None = None):  # noqa: ARG002
        from showme.engine.data_sources.awareness.client import AwarenessResponse

        query = dict(params or {})
        self.calls.append(query)
        items, next_cursor = self.pages[query.get("cursor")]
        return AwarenessResponse(data=items, meta={"next_cursor": next_cursor})


def test_fetch_wire_follows_cursor_until_prior_hour_is_covered() -> None:
    from showme.engine.functions.news.awareness_news import fetch_wire

    first = [_wire_now("s1", 1 + i * 0.5, "a") for i in range(200)]  # 1 to 100.5 minutes old
    second = [_wire_now("s1", 101 + i * 0.5, "b") for i in range(50)]  # reaches 125.5 minutes
    client = _PagedWireClient({None: (first, "c1"), "c1": (second, None)})
    responses, items = asyncio.run(fetch_wire(client))
    assert len(responses) == 2 and len(items) == 250
    assert client.calls[1]["cursor"] == "c1"
    rows = [_row("r1", "Fed holds rates", 5, story_id="s1")]
    _, block = apply_velocity(rows, {"responses": responses, "items": items, "reason": None})
    assert block["velocity_available"] is True
    assert rows[0]["velocity"] is not None


def test_fetch_wire_stops_when_provider_ignores_the_cursor() -> None:
    from showme.engine.functions.news.awareness_news import fetch_wire

    same = [_wire_now("s1", 1 + i * 0.5, "a") for i in range(200)]
    client = _PagedWireClient({None: (same, "c1"), "c1": (same, "c1")})
    responses, items = asyncio.run(fetch_wire(client))
    assert len(client.calls) == 2  # the second page added nothing new, so the walk stops
    assert len(items) == 200
    rows = [_row("r1", "Fed holds rates", 5, story_id="s1")]
    _, block = apply_velocity(rows, {"responses": responses, "items": items, "reason": None})
    assert block["velocity_available"] is False
    assert "limit" in block["velocity_reason"]


def test_fetch_wire_page_budget_is_bounded() -> None:
    from showme.engine.functions.news import awareness_news

    # Every page is full, fresh and still short of the prior hour, so only the page budget stops the walk.
    cursors: list[str | None] = [None, *[f"c{i}" for i in range(1, awareness_news.WIRE_MAX_PAGES + 2)]]
    pages: dict[str | None, tuple[list[dict[str, Any]], str | None]] = {}
    for idx, cur in enumerate(cursors):
        nxt = cursors[idx + 1] if idx + 1 < len(cursors) else None
        page = [_wire_now("s1", 1 + idx * 0.5 + j * 0.001, f"p{idx}-{j}") for j in range(awareness_news.WIRE_LIMIT)]
        pages[cur] = (page, nxt)
    client = _PagedWireClient(pages)
    asyncio.run(awareness_news.fetch_wire(client))
    assert len(client.calls) == awareness_news.WIRE_MAX_PAGES


def test_short_pages_with_a_cursor_are_not_taken_as_the_end_of_the_wire() -> None:
    # The provider pages below WIRE_LIMIT and still offers a cursor; the second page then repeats
    # the first, so the walk ends with the prior hour missing. Velocity must say so, not claim it.
    first = [_wire_now("s1", 1 + i * 0.5, "a") for i in range(100)]  # 1 to 50.5 minutes old
    second = [_wire_now("s1", 51 + i * 0.5, "b") for i in range(100)]  # 51 to 100.5 minutes old
    client = _PagedWireClient({None: (first, "c1"), "c1": (second, "c1")})
    snapshot = asyncio.run(wire_snapshot(client))
    assert snapshot["exhausted"] is False
    rows = [_row("r1", "Fed holds rates", 5, story_id="s1")]
    _, block = apply_velocity(rows, snapshot)
    assert block["velocity_available"] is False
    assert rows[0]["velocity"] is None


def test_a_short_wire_the_provider_ended_is_complete_and_keeps_velocity() -> None:
    # One short page with no cursor is the whole wire: the empty prior hour is real, not missing.
    page = [_wire_now("s1", 1 + i * 0.5, "a") for i in range(30)]
    client = _PagedWireClient({None: (page, None)})
    snapshot = asyncio.run(wire_snapshot(client))
    assert snapshot["exhausted"] is True
    rows = [_row("r1", "Fed holds rates", 5, story_id="s1")]
    _, block = apply_velocity(rows, snapshot)
    assert block["velocity_available"] is True
    assert rows[0]["velocity"] is not None


def test_analyze_router_exception_is_a_status_not_a_server_error(client, monkeypatch) -> None:
    async def boom(self, req):  # noqa: ARG001
        raise RuntimeError("provider exploded with a key sk-secret")

    monkeypatch.setattr(llm_router.LLMRouter, "complete", boom)
    response = client.post("/api/news/analyze", json=ANALYZE)
    assert response.status_code == 200
    res = response.json()
    assert res["status"] == "error"
    assert "RuntimeError" in res["reason"]
    assert "sk-secret" not in res["reason"]
    assert "analysis" not in res


def test_outbound_notifiers_only_when_their_environment_is_set(monkeypatch) -> None:
    from showme.engine.services import notifiers

    for var in ("SLACK_WEBHOOK_URL", "DISCORD_WEBHOOK_URL", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "PAGERDUTY_ROUTING_KEY"):
        monkeypatch.delenv(var, raising=False)
    assert notifiers.all_configured_notifiers() == []
    monkeypatch.setenv("SLACK_WEBHOOK_URL", "https://hooks.example.invalid/x")
    assert notifiers.slack_notifier in notifiers.all_configured_notifiers()
