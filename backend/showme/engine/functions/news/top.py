"""TOP — Top News (sourced story leads from the Awareness news service).

Reads ``GET /v1/markets/news?story=true`` so every row is one collapsed story at
quality >= standard, with publisher tier, quality reasons, importance and
FinBERT sentiment already computed by awareness. No RSS, GDELT or model path.
"""

from __future__ import annotations

import asyncio
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.awareness import AwarenessClient, AwarenessUnavailable
from showme.engine.services.news_source_items import await_feed_block, start_feed_block
from showme.engine.services.news_sources_store import NewsSourceStore
from showme.engine.functions.news.awareness_news import (
    bounded_float,
    bounded_int,
    choice,
    client_for,
    csv_list,
    fetch_news,
    filters_echo,
    news_freshness,
    ok_result,
    prefer_substantive,
    reported_total,
    search_input_error,
    story_detail,
    text_param,
    unavailable_result,
    apply_velocity,
    wire_snapshot,
)


@FunctionRegistry.register
class TOPFunction(BaseFunction):
    code = "TOP"
    name = "Top News"
    asset_classes = ()  # global
    category = "news"
    description = (
        "Top sourced news stories from the Awareness service: one row per story at quality "
        "standard or better, ranked by awareness importance, with publisher tier and sentiment."
    )

    _awareness: AwarenessClient | None = None  # test seam; None uses the process client

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        client = client_for(self._awareness)
        story_id = text_param(params.get("story_id"))
        feed_task = None
        try:
            if story_id:
                story, responses = await story_detail(client, story_id)
                data: dict[str, Any] = {
                    "status": "ok" if story else "empty",
                    "story": story,
                    "rows": [],
                    "count": 0,
                    "next_cursor": None,
                    "filters": {"story_id": story_id},
                    "hidden_note": None if story else "story not found in the Awareness service",
                }
                freshness = await news_freshness(client)
                return ok_result(self.code, instrument, data, responses, freshness=freshness)

            hours = _hours(params)
            limit = bounded_int(params.get("limit"), 50, 1, 200)
            min_quality, floor_warnings = _quality_floor(params.get("min_quality"))
            topics = csv_list(params.get("topics"), lower=True)
            asset_classes = csv_list(params.get("asset_classes"), lower=True)
            countries = csv_list(params.get("countries"), upper=True)
            # ``query`` is the legacy name of ``q``; routed profile defaults no longer inject it.
            query = text_param(params.get("q")) or text_param(params.get("query"))
            if len(query) > 200:
                return search_input_error(self.code, instrument)
            # ``_epoch`` is the Welcome feed's cache-buster: it changes the request key, never the data.
            _ = params.get("_epoch")
            view = choice(params.get("view"), ("stories", "wire"), "stories")
            # Velocity and cross-story signals need a second (wire) call; callers that
            # only want the headlines (BRIEF's macro section) pass signals=false.
            want_signals = str(params.get("signals", "true")).strip().lower() not in ("false", "0", "no", "off")
            # The enabled-feed block runs beside the awareness call and is started only for the stories view.
            feed_task = start_feed_block(NewsSourceStore) if view == "stories" else None
            wire = await wire_snapshot(client) if want_signals else {"items": None, "reason": "signals not requested"}
            # The quality-gate aside is fetched alongside the news call; its failure never fails TOP.
            gate_call = quality_gate(client, hours)
            news_call = fetch_news(
                client,
                {
                    "hours": hours,
                    "limit": limit,
                    "min_quality": min_quality,
                    "topics": topics,
                    "asset_classes": asset_classes,
                    "countries": countries,
                    "q": query,
                },
                story=view == "stories",
            )
            # The gate is started first, so the news request stays the last one the client sends.
            gate, (response, rows) = await asyncio.gather(gate_call, news_call)
        except AwarenessUnavailable as exc:
            return unavailable_result(self.code, instrument, exc.reason)

        # Rows with full text or a summary lead; headline-only rows follow (kept, never dropped).
        rows = prefer_substantive(rows)
        data = {
            "status": "ok" if rows else "empty",
            "rows": rows,
            "count": len(rows),
            "next_cursor": response.meta.get("next_cursor"),
            "total": reported_total(response.meta),
            "filters": filters_echo(
                hours=hours,
                limit=limit,
                min_quality=min_quality,
                topics=topics,
                asset_classes=asset_classes,
                countries=countries,
                q=query,
            ),
            "hidden_note": None,
            "gate": gate,
            # Enabled RSS feeds beside the ranked stories: not ranked, and narrowed only by the search text.
            "source_rows": _narrow_feed_block(await await_feed_block(feed_task), query) if feed_task is not None else None,
        }
        if not rows:
            data["next_actions"] = ["Widen the hours window or remove the topic, asset class or country filters."]
        extra_responses, signals_block = apply_velocity(rows, wire)
        data["view"] = view
        data["signals"] = signals_block.pop("signals")
        data["signals_meta"] = signals_block
        freshness = await news_freshness(client)
        return ok_result(
            self.code, instrument, data, [response, *extra_responses],
            extra_warnings=floor_warnings, freshness=freshness,
        )


def _narrow_feed_block(block: dict[str, Any], query: str) -> dict[str, Any]:
    """The feed block narrowed by the search text (case-insensitive, title or summary); other filters do not apply."""
    needle = query.strip().lower()
    if not needle or not block.get("rows"):
        return block
    rows = [
        r for r in block["rows"]
        if needle in str(r.get("title") or "").lower() or needle in str(r.get("summary") or "").lower()
    ]
    if not rows:
        # Items exist but none matches: say so, rather than an "ok" block with no rows under its note.
        return {
            **block,
            "status": "no_match",
            "rows": [],
            "count": 0,
            "note": f"No enabled-feed item matches “{query.strip()}”.",
        }
    return {**block, "rows": rows, "count": len(rows)}


# TOP never shows low-quality news: the floor is premium or standard only.
TOP_QUALITY_FLOORS = ("premium", "standard")


def _quality_floor(value: Any) -> tuple[str, list[str]]:
    """``min_quality`` for TOP. Anything outside premium/standard (``low`` included) is clamped to standard and reported."""
    requested = str(value or "").strip().lower()
    if not requested:
        return "standard", []
    if requested in TOP_QUALITY_FLOORS:
        return requested, []
    return "standard", [
        f"min_quality '{requested}' is not offered on TOP; showing standard and above "
        "(TOP never shows low-quality news)."
    ]


async def quality_gate(client: AwarenessClient, hours: int) -> dict[str, Any]:
    """``data.gate`` for TOP: the Awareness quality-gate counts for the window, or why they are unavailable.

    Available: ``{"available": true, window_hours, total, by_label, reasons}``. Any failure (Awareness down, a
    malformed answer) gives ``{"available": false, "reason": ...}``; it never fails the news answer.
    """
    try:
        resp = await client.get("/quality/gate", {"hours": hours})
    except AwarenessUnavailable as exc:
        return {"available": False, "reason": exc.reason}
    except Exception as exc:  # noqa: BLE001 - the gate is an aside on the board; the news answer still stands
        return {"available": False, "reason": str(exc) or type(exc).__name__}
    if not isinstance(resp.data, dict):
        return {"available": False, "reason": "the quality gate answered without an object"}
    return {"available": True, **resp.data}


def _hours(params: dict[str, Any]) -> int:
    """``hours`` (1-168, default 24); the legacy ``max_age_days`` maps to days x 24."""
    if params.get("hours") not in (None, ""):
        return bounded_int(params.get("hours"), 24, 1, 168)
    if params.get("max_age_days") not in (None, ""):
        return bounded_int(bounded_float(params.get("max_age_days"), 1.0, 0.0, 7.0) * 24, 24, 1, 168)
    if params.get("days") not in (None, ""):
        return bounded_int(bounded_float(params.get("days"), 1.0, 0.0, 7.0) * 24, 24, 1, 168)
    return 24
