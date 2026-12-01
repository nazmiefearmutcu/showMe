"""Shared Awareness plumbing for the showme news functions (TOP, NI, CN, NALRT, NSE).

Every news row comes from ``mapping.news_row`` applied to an awareness ``/news``
envelope. Nothing here falls back to RSS, GDELT or a model: when awareness cannot
answer, the caller returns ``provider_unavailable`` carrying the client's reason.
Stale providers keep their data but mark the response ``cached_snapshot`` with
``live: False`` and surface the provider notes.
"""

from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any, Iterable
from urllib.parse import quote

from showme.engine.core.base_function import FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.awareness import (
    AwarenessClient,
    AwarenessResponse,
    AwarenessUnavailable,
    get_awareness_client,
)
from showme.engine.data_sources.awareness.freshness import NEWS, apply_freshness, dataset_freshness
from showme.engine.data_sources.awareness.mapping import news_row
from showme.engine.services.news_signals import (
    METHODOLOGY,
    VELOCITY_WINDOW_MIN,
    detect_signals,
    parse_utc,
    story_publishers,
    story_velocity,
    wire_covers_prior_hour,
)

NEWS_SOURCE = "awareness:news"
NO_LIVE_SOURCE = "no_live_source"
UNAVAILABLE_ACTIONS = ["Start awareness-markets (SHOWME_AWARENESS_HOME) and retry."]
STALE_STATES = frozenset({"down", "degraded", "never"})
PROVIDER = "awareness"


def client_for(injected: AwarenessClient | None) -> AwarenessClient:
    """The injected test client, or the process-wide awareness client."""
    return injected if injected is not None else get_awareness_client()


def reported_total(meta: dict[str, Any] | None) -> int | None:
    """The match total the awareness envelope reports, or None when it reports none.

    Only a real non-negative integer counts. A missing, boolean, fractional or negative value is
    None, so the feed footer falls back to the loaded count and never shows a guessed total.
    """
    value = (meta or {}).get("total")
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return None
    return value


def bounded_int(value: Any, default: int, lo: int, hi: int) -> int:
    """Parse a GET string or number as an int inside [lo, hi]; bad input means default.

    Non-finite numbers (``inf``, ``1e309``) are bad input too: ``int(inf)`` raises
    OverflowError, which is not a ValueError, so they are rejected before the conversion.
    """
    try:
        number = float(value)
    except (TypeError, ValueError):
        return max(lo, min(default, hi))
    if not math.isfinite(number):
        return max(lo, min(default, hi))
    return max(lo, min(int(number), hi))


def bounded_float(value: Any, default: float, lo: float, hi: float) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        parsed = default
    if not math.isfinite(parsed):
        parsed = default
    return max(lo, min(parsed, hi))


def csv_list(value: Any, *, upper: bool = False, lower: bool = False) -> list[str]:
    """``"a, b"`` / ``["a", "b"]`` -> cleaned list; empty values are dropped."""
    if value is None:
        return []
    raw = value if isinstance(value, (list, tuple, set)) else str(value).split(",")
    out: list[str] = []
    for item in raw:
        text = str(item).strip()
        if not text:
            continue
        if upper:
            text = text.upper()
        elif lower:
            text = text.lower()
        if text not in out:
            out.append(text)
    return out


def choice(value: Any, allowed: Iterable[str], default: str) -> str:
    text = str(value or "").strip().lower()
    return text if text in set(allowed) else default


def text_param(value: Any) -> str:
    return str(value or "").strip()


def _summary(responses: Iterable[AwarenessResponse]) -> dict[str, Any]:
    providers: dict[str, dict[str, Any]] = {}
    notes: list[str] = []
    feed_health: Any = None
    generated_at: str | None = None
    for resp in responses:
        for provider in resp.providers:
            providers[str(provider.get("provider", "?"))] = provider
        for note in resp.notes:
            if note not in notes:
                notes.append(note)
        feed_health = feed_health or resp.meta.get("feed_health")
        generated_at = generated_at or resp.generated_at
    stale = [p for p in providers.values() if p.get("status") in STALE_STATES]
    errors = [
        f"{p.get('provider')}: {p.get('status')}" + (f" ({p.get('last_error')})" if p.get("last_error") else "")
        for p in stale
    ]
    return {
        "providers": list(providers.values()),
        "notes": notes,
        "feed_health": feed_health,
        "generated_at": generated_at,
        "stale": bool(stale),
        "errors": errors,
    }


def meta_block(responses: Iterable[AwarenessResponse]) -> dict[str, Any]:
    """``data.meta``: what ProviderHealthStrip renders."""
    summary = _summary(responses)
    return {
        "providers": summary["providers"],
        "generated_at": summary["generated_at"],
        "notes": summary["notes"],
        "feed_health": summary["feed_health"],
    }


def ok_result(
    code: str,
    instrument: Instrument | None,
    data: dict[str, Any],
    responses: list[AwarenessResponse],
    extra_warnings: Iterable[str] = (),
    freshness: list[dict[str, Any]] | None = None,
) -> FunctionResult:
    summary = _summary(responses)
    data["meta"] = meta_block(responses)
    if freshness is not None:
        data["dataset_freshness"] = freshness
    live = not summary["stale"]
    metadata = {
        "data_mode": "live_official" if live else "cached_snapshot",
        "live": live,
        "provider": PROVIDER,
        "providers": summary["providers"],
        "feed_health": summary["feed_health"],
        "generated_at": summary["generated_at"],
        "notes": summary["notes"],
        "provider_errors": summary["errors"],
    }
    # A dataset that is stale, down, empty or unreadable makes the answer a cached snapshot even when every provider
    # says ok. Freshness that cannot be shown is not presented as current.
    dataset_warnings = apply_freshness(metadata, freshness or [])
    return FunctionResult(
        code=code,
        instrument=instrument,
        data=data,
        sources=[NEWS_SOURCE],
        metadata=metadata,
        warnings=[*extra_warnings, *summary["notes"], *dataset_warnings],
    )


def unavailable_result(code: str, instrument: Instrument | None, reason: str) -> FunctionResult:
    data = {
        "status": "provider_unavailable",
        "reason": reason,
        "rows": [],
        "next_actions": list(UNAVAILABLE_ACTIONS),
        "meta": {"providers": [], "generated_at": None, "notes": [], "feed_health": None},
    }
    return FunctionResult(
        code=code,
        instrument=instrument,
        data=data,
        sources=[NO_LIVE_SOURCE],
        metadata={
            "fallback": True,
            "live": False,
            "data_mode": "provider_unavailable",
            "provider": PROVIDER,
            "provider_errors": [reason],
        },
        warnings=[reason],
    )


def input_required_result(code: str, instrument: Instrument | None, reason: str, example: str) -> FunctionResult:
    data = {
        "status": "input_required",
        "reason": reason,
        "rows": [],
        "next_actions": [example],
    }
    return FunctionResult(code=code, instrument=instrument, data=data, sources=[], metadata={"live": False})


async def news_freshness(client: AwarenessClient) -> list[dict[str, Any]]:
    """``data.dataset_freshness`` for the news functions: the standard+ news dataset."""
    return await dataset_freshness(client, (NEWS,))


def search_input_error(code: str, instrument: Instrument | None) -> FunctionResult:
    """Report the Awareness search bound as an input issue before making an invalid HTTP call."""
    return FunctionResult(
        code=code, instrument=instrument,
        data={"status": "input_error", "reason": "Search text is limited to 200 characters.",
              "rows": [], "next_actions": ["Shorten the search text to 200 characters or fewer."]},
        sources=[], metadata={"live": False},
    )


async def fetch_news(
    client: AwarenessClient, query: dict[str, Any], *, story: bool = True
) -> tuple[AwarenessResponse, list[dict[str, Any]]]:
    """``GET /news`` collapsed to story leads (``story=False``: the raw wire), mapped through ``news_row``."""
    resp = await client.get("/news", {**query, "story": story})
    rows = [news_row(item) for item in (resp.data or []) if isinstance(item, dict)]
    return resp, rows


_SUBSTANCE_RANK = {"full": 0, "summary": 1, "headline": 3}


def substance_rank(row: dict[str, Any]) -> int:
    """Sort key: full text first, then summary, then unknown substance, headline-only last.

    A row whose substance Awareness did not report sits between summary and headline: it is
    neither promoted as substantive nor demoted as a bare headline.
    """
    return _SUBSTANCE_RANK.get(row.get("substance") or "", 2)


def prefer_substantive(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Stable reorder: rows with full text or a summary come before headline-only rows.

    Headline-only rows are kept (never dropped), only ordered after the substantive ones.
    """
    return sorted(rows, key=substance_rank)


def filters_echo(**values: Any) -> dict[str, Any]:
    return {key: value for key, value in values.items() if value not in (None, "", [], ())}


def normalise_story(
    story: dict[str, Any] | None, fallback_sources: Iterable[Any] | None = None
) -> dict[str, Any] | None:
    """A story brief. ``sources`` is the v2 per-outlet list (item_id, publisher, tier, url,
    published_at, substance, quality_label), passed through unchanged; when the detail answer
    carries none, the ``/stories`` row's sources are used."""
    if not isinstance(story, dict):
        return None
    sources = story.get("sources")
    if not isinstance(sources, list):
        sources = list(fallback_sources or [])
    lead = story.get("lead")
    return {
        "id": story.get("id"),
        "title": story.get("title"),
        "corroboration": story.get("corroboration"),
        "publishers": list(story.get("publishers") or []),
        # Members are /news-shaped rows, mapped like every news row (newest first, as Awareness sends them).
        "items": [news_row(item) for item in (story.get("items") or []) if isinstance(item, dict)],
        "lead": news_row(lead) if isinstance(lead, dict) else None,
        "sources": [dict(src) for src in sources if isinstance(src, dict)],
        "first_seen_at": story.get("first_seen_at"),
        "last_updated_at": story.get("last_updated_at"),
        # Newest member's publication time: the time a reader should see (a rebuilt story is not "new").
        "latest_published_at": story.get("latest_published_at"),
    }


async def story_detail(
    client: AwarenessClient, story_id: str
) -> tuple[dict[str, Any] | None, list[AwarenessResponse]]:
    """Resolve a drawer ``story_id`` to its story brief.

    The single-story route ``GET /stories/{story_id}`` is asked first: its data is the story row with
    ``latest_published_at``, ``lead`` and ``items`` (members, newest first). Unknown ids answer 404, and any
    failure of that route falls back to the older lookups: ``GET /news/{id}`` for a lead item id, then the
    ``/stories`` list scan for a story hash (resolved to its lead item).
    """
    responses: list[AwarenessResponse] = []
    try:
        single = await client.get(f"/stories/{quote(story_id, safe='')}")
    except AwarenessUnavailable:
        single = None  # 404 for an unknown id, or the route is unreachable: use the fallbacks
    if single is not None and isinstance(single.data, dict) and single.data:
        responses.append(single)
        return normalise_story(single.data), responses

    lead_id = story_id
    fallback_sources: list[Any] = []
    try:
        detail = await client.get(f"/news/{quote(story_id, safe='')}")
    except AwarenessUnavailable as exc:
        if exc.status_code != 404:
            raise
        stories = await client.get("/stories", {"hours": 720, "min_corroboration": 1, "limit": 100})
        responses.append(stories)
        match = next(
            (row for row in (stories.data or []) if isinstance(row, dict) and row.get("id") == story_id),
            None,
        )
        if match is None:
            return None, responses
        lead_id = str(match.get("lead_item_id") or "")
        if not lead_id:
            return None, responses
        fallback_sources = list(match.get("sources") or [])
        detail = await client.get(f"/news/{quote(lead_id, safe='')}")
    responses.append(detail)
    story = detail.data.get("story") if isinstance(detail.data, dict) else None
    return normalise_story(story, fallback_sources), responses


WIRE_WINDOW_HOURS = 2
WIRE_LIMIT = 200
# The wire is cut at WIRE_LIMIT items per page. On a busy wire one page does not reach the prior
# hour, so the wire is read page by page (awareness ``next_cursor``) for at most WIRE_MAX_PAGES.
WIRE_MAX_PAGES = 5


def _wire_reaches_prior_hour(items: list[dict[str, Any]], now: datetime) -> bool:
    """True once the oldest wire item is at least two velocity windows old (the prior hour is in)."""
    times = [t for t in (parse_utc(i.get("published_at")) for i in items) if t is not None]
    if not times:
        return False
    return (now - min(times)).total_seconds() / 60.0 >= 2 * VELOCITY_WINDOW_MIN


async def fetch_wire(
    client: AwarenessClient, hours: int = WIRE_WINDOW_HOURS
) -> tuple[list[AwarenessResponse], list[dict[str, Any]]]:
    """``GET /news`` with ``story=false``: the raw wire items, each carrying its ``story_id``.

    Used for per-story velocity only; the rows shown to the user still come from the story view.
    Pages are followed by ``next_cursor`` until the prior hour is covered, the wire ends, a page
    adds no new item (the provider ignored the cursor) or WIRE_MAX_PAGES is reached. The first page
    failing raises; a later page failing stops the walk and the coverage check decides.
    """
    now = datetime.now(timezone.utc)
    responses: list[AwarenessResponse] = []
    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    cursor: str | None = None
    for page_no in range(WIRE_MAX_PAGES):
        params: dict[str, Any] = {
            "hours": hours,
            "limit": WIRE_LIMIT,
            "story": False,
            "min_quality": "standard",
        }
        if cursor:
            params["cursor"] = cursor
        try:
            resp = await client.get("/news", params)
        except AwarenessUnavailable:
            if page_no == 0:
                raise
            break
        responses.append(resp)
        page = [item for item in (resp.data or []) if isinstance(item, dict)]
        fresh = 0
        for item in page:
            item_id = str(item.get("id") or "")
            if item_id:
                if item_id in seen:
                    continue
                seen.add(item_id)
            items.append(item)
            fresh += 1
        cursor = resp.meta.get("next_cursor") if isinstance(resp.meta, dict) else None
        # A short page is not the end of the wire while the provider still offers a cursor: a
        # provider that pages below WIRE_LIMIT must not make the prior hour look covered.
        if not cursor or fresh == 0 or _wire_reaches_prior_hour(items, now):
            break
    return responses, items


def wire_exhausted(responses: list[AwarenessResponse]) -> bool:
    """True when the provider said the wire has no further page: the last page carries no
    ``next_cursor`` and is shorter than WIRE_LIMIT. Only then is a short wire complete by itself."""
    if not responses:
        return False
    last = responses[-1]
    cursor = last.meta.get("next_cursor") if isinstance(last.meta, dict) else None
    return not cursor and len(last.data or []) < WIRE_LIMIT


def attach_velocity(rows: list[dict[str, Any]], velocity: dict[str, dict[str, Any]]) -> None:
    """Set ``row["velocity"]`` from the per-story map; a row without wire items gets None."""
    for row in rows:
        sid = row.get("story_id")
        row["velocity"] = velocity.get(str(sid)) if sid else None


async def wire_snapshot(client: AwarenessClient) -> dict[str, Any]:
    """The raw wire for velocity, fetched before the pane request so the pane request stays last.

    A failed wire call is recorded, never raised: the pane still answers and velocity says why it is missing.
    """
    try:
        responses, items = await fetch_wire(client)
    except AwarenessUnavailable as exc:
        return {"responses": [], "items": None, "reason": exc.reason}
    return {
        "responses": responses,
        "items": items,
        "reason": None,
        "exhausted": wire_exhausted(responses),
    }


def apply_velocity(
    rows: list[dict[str, Any]],
    snapshot: dict[str, Any],
    now: datetime | None = None,
) -> tuple[list[AwarenessResponse], dict[str, Any]]:
    """Attach per-story velocity to ``rows`` and return the ``signals`` block for the pane.

    With no wire snapshot every row keeps ``velocity: None`` and the block says why: velocity
    is never shown as zero for a story whose wire history is unknown. Cross-story signals
    (triangulation, keyword spikes) still use the rows that were loaded.
    """
    clock = now or datetime.now(timezone.utc)
    items = snapshot.get("items")
    if items is None:
        attach_velocity(rows, {})
        return list(snapshot.get("responses") or []), {
            "velocity_available": False,
            "velocity_reason": snapshot.get("reason"),
            "as_of": clock.isoformat(),
            "methodology": METHODOLOGY,
            "wire_items": 0,
            "signals": detect_signals(rows, {}, clock),
        }
    exhausted = snapshot.get("exhausted")
    if exhausted is None:
        covered = wire_covers_prior_hour(items, clock, WIRE_LIMIT)
    else:
        # The provider's own end-of-wire signal decides a short wire; otherwise the oldest item must
        # reach the prior hour, whatever the page size was.
        covered = bool(exhausted) or _wire_reaches_prior_hour(items, clock)
    if not covered:
        attach_velocity(rows, {})
        return list(snapshot.get("responses") or []), {
            "velocity_available": False,
            "velocity_reason": (
                f"the wire hit its {WIRE_LIMIT}-item limit on up to {WIRE_MAX_PAGES} pages before reaching "
                "the prior hour, so the counts would be partial"
            ),
            "as_of": clock.isoformat(),
            "methodology": METHODOLOGY,
            "wire_items": len(items),
            "signals": detect_signals(rows, {}, clock),
        }
    velocity = story_velocity(items, clock)
    attach_velocity(rows, velocity)
    return list(snapshot.get("responses") or []), {
        "velocity_available": True,
        "velocity_reason": None,
        "as_of": clock.isoformat(),
        "methodology": METHODOLOGY,
        "wire_items": len(items),
        "signals": detect_signals(rows, velocity, clock, story_publishers(items, clock)),
    }
