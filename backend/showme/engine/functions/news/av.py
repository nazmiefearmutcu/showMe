"""AV — Audio / Video Archive (investor-relevant media + filings events).

The manifest (``manifest/seeds/av_seed.py``) promises a *playable archive of
investor-relevant audio and video — earnings call audio, central bank
pressers, conference replays, podcast episodes — with real, time-anchored
URLs* and, when a ``symbol`` is supplied, an archive filtered to that name.

Historically ``execute()`` returned a hardcoded ``_media_template()`` placeholder
list with ``status="model"`` whenever the (undocumented) ``live_media`` flag was
absent — i.e. the DEFAULT path was a "coming soon" stub, the exact thing the
manifest forbids. This module now fetches REAL keyless media on the default
path:

* **Symbol supplied** → the Awareness ``/filings`` route (its corp filing
  store, fed by the SEC submissions feed) gives the company's most recent
  investor-relevant filings (8-K material events, 10-Q/10-K results, 6-K/20-F).
  Each becomes a real, time-anchored, openable archive row whose ``play_url`` /
  ``url`` is the filing link Awareness returns with its provenance. AV never
  calls EDGAR itself.
* **No symbol (global archive)** → public finance/markets podcast RSS feeds
  (NPR Planet Money / The Indicator / Up First) give real, playable audio
  episodes with verifiable enclosure URLs and durations. This is a labelled
  media archive, not a news headline feed: every row carries its feed as
  ``source``.

On a genuine network outage the function returns ``status="provider_unavailable"``
with an honest warning and ``next_actions`` — it never fabricates rows.
"""

from __future__ import annotations

import re
from datetime import date, datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.functions.calendar._common import aw_get


_PODCAST_FEEDS = [
    "https://feeds.npr.org/510289/podcast.xml",  # Planet Money
    "https://feeds.npr.org/510325/podcast.xml",  # The Indicator from Planet Money
    "https://feeds.npr.org/510318/podcast.xml",  # Up First, for current audio headlines
    "https://feeds.simplecast.com/3hnxp7yk",      # Finance/business interview archive
]

# SEC forms kept as investor-relevant filings. Every filing row is a filing
# document, so its media_type is "filing" (not an earnings call or a conference:
# an 8-K or 10-K is not a call recording and carries no stored transcript).
# Awareness stores only its FORMS set, so ARS, DEF 14A and DEFA14A are not
# returned by the filings route and are not listed here.
_INVESTOR_FORMS = {
    "8-K",
    "8-K/A",
    "10-Q",
    "10-K",
    "6-K",
    "20-F",
}
_AWARENESS_FORMS = ",".join(sorted(_INVESTOR_FORMS))
_AWARENESS_MAX_DAYS = 400
_FILING_MEDIA_TYPE = "filing"

_FIELD_DICTIONARY = {
    "event_date": "Filing date (ISO-8601, from Awareness) or episode publish date (RSS).",
    "period_end": "Fiscal period end when Awareness provides it; empty otherwise.",
    "symbol": "Primary ticker for the issuer (uppercase).",
    "title": "Display title for the media / filing event.",
    "media_type": "filing (SEC filing document, read via Awareness) or podcast (RSS audio episode).",
    "duration_seconds": "Asset duration in seconds when known (podcast enclosures); null for filings.",
    "play_url": "Verifiable HTTPS link to open / play the asset (Awareness filing link or audio enclosure).",
    "url": "Alias of play_url for table action columns.",
    "source": "Source publisher (sec.gov for filings, the feed title for podcasts).",
    "has_transcript": "True only when a stored call transcript exists. No provider here stores one, so this is always false.",
}

_METHODOLOGY = (
    "AV returns a playable archive of investor-relevant media — never a 'coming "
    "soon' placeholder. When a symbol is supplied, the default path reads the "
    "Awareness /filings route (corp filings with provenance, forms "
    f"{_AWARENESS_FORMS}, last {_AWARENESS_MAX_DAYS} days at most) and turns the "
    "issuer's filings into real, time-anchored rows whose play_url is the filing "
    "link Awareness returns. ARS, DEF 14A and DEFA14A are not stored by Awareness "
    "and are not returned. When no symbol is supplied, public finance/markets "
    "podcast RSS feeds (NPR Planet Money / The Indicator / Up First, plus one "
    "finance interview archive) supply playable audio episodes as a labelled media "
    "archive, with enclosure URLs and durations; these are not news headlines. "
    "Empty filter results return rows=[] with a warning, never a synthetic row. On "
    "a genuine network outage the function reports status='provider_unavailable' "
    "with an honest warning."
)


@FunctionRegistry.register
class AVFunction(BaseFunction):
    code = "AV"
    name = "Audio/Video Archive"
    category = "news"

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        limit = max(1, min(int(params.get("limit", 25) or 25), 100))
        query = str(params.get("query") or "").strip()
        symbol = self._resolve_symbol(instrument, params)
        _days, window_error = _date_window(params)
        if window_error:
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    "status": "input_error",
                    "rows": [],
                    "items": [],
                    "query": query,
                    "symbol": symbol,
                    "methodology": _METHODOLOGY,
                    "field_dictionary": _FIELD_DICTIONARY,
                    "cards": _cards([], data_mode="not_configured"),
                    "reason": window_error,
                    "next_actions": ["Use date_range last_Nd (for example last_30d or last_365d), or all."],
                },
                sources=["awareness:filings" if symbol else "podcast_rss"],
                metadata={"live": False, "data_mode": "not_configured"},
                warnings=[window_error],
            )
        try:
            import asyncio
            return await asyncio.wait_for(
                self._execute_inner(instrument, symbol, query, limit, params),
                timeout=9.0,
            )
        except (asyncio.TimeoutError, TimeoutError) as exc:
            reason = f"AV execution timed out: {str(exc) or type(exc).__name__}"
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    "status": "provider_unavailable",
                    "rows": [],
                    "items": [],
                    "query": query,
                    "symbol": symbol,
                    "methodology": _METHODOLOGY,
                    "field_dictionary": _FIELD_DICTIONARY,
                    "cards": _cards([], data_mode="not_configured"),
                    "reason": reason,
                    "next_actions": [
                        "Retry once the media/filings provider is reachable.",
                    ],
                },
                sources=["awareness:filings" if symbol else "podcast_rss"],
                metadata={"provider_errors": [reason], "live": False, "data_mode": "not_configured"},
                warnings=[reason],
            )

    async def _execute_inner(
        self,
        instrument: Instrument | None,
        symbol: str,
        query: str,
        limit: int,
        params: dict[str, Any],
    ) -> FunctionResult:
        if symbol:
            return await self._symbol_archive(instrument, symbol, query, limit, params)
        return await self._podcast_archive(query, limit, params)

    # ------------------------------------------------------------------ symbol
    async def _symbol_archive(
        self,
        instrument: Instrument | None,
        symbol: str,
        query: str,
        limit: int,
        params: dict[str, Any],
    ) -> FunctionResult:
        """Build a per-symbol filings archive from Awareness ``/filings``."""
        errors: list[str] = []
        rows: list[dict[str, Any]] = []
        try:
            events, degraded = await self._fetch_awareness_filings(symbol, params)
        except Exception as exc:  # noqa: BLE001
            return self._provider_unavailable(
                instrument,
                query,
                symbol,
                reason=(
                    f"Awareness filings are unreachable for {symbol}; cannot build the "
                    "filings archive right now."
                ),
                sources=["awareness:filings"],
                errors=[str(exc) or type(exc).__name__],
            )

        if not events and degraded:
            # Awareness answered, but its filing provider is down or degraded. An empty list
            # then does not prove there are no filings, so it is never reported as "empty".
            return self._provider_unavailable(
                instrument,
                query,
                symbol,
                reason=(
                    f"Awareness reports its filings provider as degraded or down "
                    f"({', '.join(sorted(set(degraded)))}); cannot confirm whether {symbol} has "
                    "filings right now."
                ),
                sources=["awareness:filings"],
                errors=[f"degraded providers: {', '.join(sorted(set(degraded)))}"],
            )

        if not events:
            # Awareness holds no filing for this symbol (crypto/FX, or an unmapped ticker).
            # The global podcast episodes are not this symbol's archive, so they are
            # never substituted under the symbol. The global scope serves them.
            reason = (
                f"Awareness holds no SEC filings for {symbol}, so there is no filings archive for it. "
                "The general podcast archive is available under global scope."
            )
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    "status": "empty",
                    "rows": [],
                    "items": [],
                    "query": query,
                    "symbol": symbol,
                    "count": 0,
                    "methodology": _METHODOLOGY,
                    "field_dictionary": _FIELD_DICTIONARY,
                    "cards": _cards([], data_mode="live_official"),
                    "reason": reason,
                    "next_actions": [
                        "Switch scope to global for the general finance podcast archive.",
                        "Use a US equity ticker that has SEC filings in Awareness.",
                    ],
                },
                sources=["awareness:filings"],
                metadata={"provider_errors": errors, "live": True, "data_mode": "live_official", "symbol_mapped": False},
                warnings=[reason],
            )

        days, _err = _date_window(params)
        cutoff = _window_start(days)
        wanted = _media_filter(params)
        for event in events:
            row = self._filing_row(symbol, event)
            if row and _matches_query(row, query) and _matches_media(row, wanted):
                rows.append(row)

        rows = [r for r in _dedupe(rows) if _in_window(r.get("event_date"), cutoff)][:limit]
        window = _window_fields(days, cutoff)
        if not rows:
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    "status": "empty",
                    "rows": [],
                    "items": [],
                    "query": query,
                    "symbol": symbol,
                    **window,
                    "methodology": _METHODOLOGY,
                    "field_dictionary": _FIELD_DICTIONARY,
                    "cards": _cards([], data_mode="live_official"),
                    "reason": f"No archive entries for {symbol} match these filters{_window_note(days)}.",
                    "next_actions": [
                        "Widen date_range or clear the media query.",
                        "Try a different symbol with public SEC filings.",
                    ],
                },
                sources=["awareness:filings"],
                metadata={"provider_errors": errors, "live": True, "data_mode": "live_official"},
            )

        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={
                "status": "ok",
                "rows": rows,
                "items": rows,
                "query": query,
                "symbol": symbol,
                "count": len(rows),
                **window,
                "methodology": _METHODOLOGY,
                "field_dictionary": _FIELD_DICTIONARY,
                "cards": _cards(rows, data_mode="live_official"),
            },
            sources=["awareness:filings"],
            metadata={"provider_errors": errors, "live": True, "data_mode": "live_official"},
            warnings=(
                [f"Awareness reports degraded or down filings providers ({', '.join(sorted(set(degraded)))}); this archive may be incomplete."]
                if degraded
                else []
            ),
        )

    async def _fetch_awareness_filings(self, symbol: str, params: dict[str, Any]) -> tuple[list[dict[str, Any]], list[str]]:
        """Return ``(events, degraded_providers)`` for ``symbol`` from Awareness ``/filings``.

        Awareness owns every SEC filing feed (corp.sec_filings / corp.sec_submissions),
        so AV never calls EDGAR or the ticker map itself. Raises when the Awareness
        service is unreachable. An empty event list means Awareness holds no matching
        filing only when ``degraded_providers`` is empty; a down or degraded provider
        means the empty list cannot be read as a confirmed absence.
        """
        days, _err = _date_window(params)
        resp, reason = await aw_get(
            self,
            "/filings",
            {
                "symbols": symbol,
                "forms": _AWARENESS_FORMS,
                "days": min(days or _AWARENESS_MAX_DAYS, _AWARENESS_MAX_DAYS),
                "limit": 200,
            },
        )
        if resp is None:
            raise RuntimeError(reason or "awareness returned no response")
        events = [item for item in (resp.data or []) if isinstance(item, dict)]
        return events, list(resp.stale_providers)

    def _filing_row(self, symbol: str, item: dict[str, Any]) -> dict[str, Any] | None:
        """Map one Awareness filing event to an AV archive row.

        A filing without an accession, a form in the investor set, or an openable
        link is not an archive row, so it is skipped rather than shown dead.
        """
        fields = item.get("fields") or {}
        form = str(fields.get("form") or "").strip()
        accession = str(fields.get("accession") or "").strip()
        url = str(fields.get("url") or "").strip()
        if not accession or form not in _INVESTOR_FORMS or not url.startswith("http"):
            return None
        filing_date = str(item.get("date") or "").strip()[:10]
        codes = ",".join(
            str(i.get("code")) for i in (fields.get("items") or []) if isinstance(i, dict) and i.get("code")
        )
        title_bits = [f"{symbol} {form}"]
        if codes:
            title_bits.append(f"Items {codes}")
        provider = str(((item.get("sources") or [{}])[0] or {}).get("provider") or "")
        return {
            # event_date is the filing timestamp. Awareness does not expose a fiscal
            # period end for every filing, so period_end is empty unless it is given.
            "event_date": filing_date,
            "filing_date": filing_date,
            "period_end": str(fields.get("report_date") or fields.get("period_end") or "").strip(),
            "symbol": symbol,
            "title": " — ".join(title_bits),
            "media_type": _FILING_MEDIA_TYPE,
            "duration_seconds": None,
            "play_url": url,
            "url": url,
            "source_url": url,
            "source": "sec.gov",
            "feed": "Awareness filings" + (f" ({provider})" if provider else ""),
            "form": form,
            "accession": accession,
            # No transcript store is wired, so no filing row has a stored transcript.
            # The filing itself is not a transcript.
            "has_transcript": False,
        }

    # ----------------------------------------------------------------- podcast
    async def _podcast_archive(
        self,
        query: str,
        limit: int,
        params: dict[str, Any],
        *,
        symbol: str = "",
        note: str | None = None,
        instrument: Instrument | None = None,
    ) -> FunctionResult:
        items: list[dict[str, Any]] = []
        errors: list[str] = []
        parsed_feeds = 0
        windowed_out = 0
        days, _err = _date_window(params)
        cutoff = _window_start(days)
        wanted = _media_filter(params)
        try:
            import asyncio

            import feedparser
            import httpx

            timeout = float(params.get("media_timeout", 6))
            async with httpx.AsyncClient(
                timeout=timeout,
                follow_redirects=True,
                headers={"User-Agent": "showMe-media-archive/1.0"},
            ) as client:
                rs = await asyncio.gather(
                    *(client.get(u) for u in _PODCAST_FEEDS), return_exceptions=True
                )
            for feed_url, r in zip(_PODCAST_FEEDS, rs, strict=False):
                if isinstance(r, Exception):
                    errors.append(f"{feed_url}: {r}")
                    continue
                if getattr(r, "status_code", 0) >= 400:
                    errors.append(f"{feed_url}: HTTP {r.status_code}")
                    continue
                feed = feedparser.parse(r.text)
                if not feed.entries:
                    errors.append(f"{feed_url}: no RSS entries")
                    continue
                parsed_feeds += 1
                for entry in feed.entries[: max(limit * 3, 15)]:
                    row = _media_row(feed.feed, entry)
                    # _media_row returns {} for entries with no openable
                    # play_url — skip them so every emitted row has a real link.
                    if row and _matches_query(row, query) and _matches_media(row, wanted):
                        if _in_window(row.get("event_date"), cutoff):
                            items.append(row)
                        else:
                            windowed_out += 1
        except Exception as exc:  # noqa: BLE001
            errors.append(str(exc) or type(exc).__name__)

        items = _dedupe(items)[:limit]
        warnings = [note] if note else []
        window = _window_fields(days, cutoff)
        if not items and windowed_out:
            # Feeds answered and matched, but every match is outside the window.
            # That is an empty result, not a provider outage.
            reason = (
                f"No podcast episodes in the last {days} days match this query; "
                "widen date_range to see older episodes."
            )
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    "status": "empty",
                    "rows": [],
                    "items": [],
                    "query": query,
                    "symbol": symbol,
                    "feed_count": parsed_feeds,
                    **window,
                    "methodology": _METHODOLOGY,
                    "field_dictionary": _FIELD_DICTIONARY,
                    "cards": _cards([], data_mode="live_official"),
                    "reason": reason,
                    "next_actions": ["Widen date_range (for example last_365d or all)."],
                },
                sources=["podcast_rss"],
                metadata={"provider_errors": errors, "live": True, "data_mode": "live_official"},
                warnings=[*warnings, reason],
            )
        if not items and parsed_feeds:
            # At least one feed answered and parsed, so nothing is down. The
            # query or the media_type filter simply matched no episode.
            reason = (
                f"No podcast episodes match this query or media_type filter{_window_note(days)}."
            )
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    "status": "empty",
                    "rows": [],
                    "items": [],
                    "query": query,
                    "symbol": symbol,
                    "feed_count": parsed_feeds,
                    **window,
                    "methodology": _METHODOLOGY,
                    "field_dictionary": _FIELD_DICTIONARY,
                    "cards": _cards([], data_mode="live_official"),
                    "reason": reason,
                    "next_actions": [
                        "Clear or broaden the media query.",
                        "Clear the media_type filter to see all podcast episodes.",
                    ],
                },
                sources=["podcast_rss"],
                metadata={"provider_errors": errors, "live": True, "data_mode": "live_official"},
                warnings=[*warnings, reason],
            )
        if not items:
            # No feed could be read at all: a genuine outage.
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    "status": "provider_unavailable",
                    "rows": [],
                    "items": [],
                    "query": query,
                    "symbol": symbol,
                    "feed_count": 0,
                    **window,
                    "methodology": _METHODOLOGY,
                    "field_dictionary": _FIELD_DICTIONARY,
                    "cards": _cards([], data_mode="not_configured"),
                    "reason": "None of the podcast RSS feeds could be read.",
                    "next_actions": [
                        "Retry in a moment once the podcast feeds are reachable.",
                        "Open Raw function payload to inspect RSS provider errors.",
                    ],
                },
                sources=["podcast_rss"],
                metadata={"provider_errors": errors, "live": False, "data_mode": "not_configured"},
                warnings=warnings,
            )

        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={
                "status": "ok",
                "rows": items,
                "items": items,
                "query": query,
                "symbol": symbol,
                "feed_count": parsed_feeds,
                "count": len(items),
                **window,
                "methodology": _METHODOLOGY,
                "field_dictionary": _FIELD_DICTIONARY,
                "cards": _cards(items, data_mode="live_official"),
            },
            sources=["podcast_rss"],
            metadata={"provider_errors": errors, "live": True, "data_mode": "live_official"},
            warnings=warnings,
        )

    # ------------------------------------------------------------------ helpers
    def _resolve_symbol(self, instrument: Instrument | None, params: dict[str, Any]) -> str:
        sym = str(params.get("symbol") or "").strip()
        if not sym and instrument is not None:
            sym = str(getattr(instrument, "symbol", "") or "").strip()
        return sym.upper()

    def _provider_unavailable(
        self,
        instrument: Instrument | None,
        query: str,
        symbol: str,
        *,
        reason: str,
        sources: list[str],
        errors: list[str],
    ) -> FunctionResult:
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={
                "status": "provider_unavailable",
                "rows": [],
                "items": [],
                "query": query,
                "symbol": symbol,
                "methodology": _METHODOLOGY,
                "field_dictionary": _FIELD_DICTIONARY,
                "cards": _cards([], data_mode="not_configured"),
                "reason": reason,
                "next_actions": [
                    "Retry in a moment — the Awareness markets service may be restarting.",
                    "Clear the symbol to browse the global podcast media archive instead.",
                ],
            },
            sources=sources,
            metadata={"provider_errors": errors, "live": False, "data_mode": "not_configured"},
        )


def _cards(rows: list[dict[str, Any]], *, data_mode: str) -> dict[str, Any]:
    with_transcript = sum(1 for r in rows if r.get("has_transcript"))
    dates = [str(r.get("event_date") or "") for r in rows if r.get("event_date")]
    latest = max(dates) if dates else None
    return {
        "total_items": len(rows),
        "items_with_transcript": with_transcript,
        "latest_event_date": latest,
        "data_mode": data_mode,
    }


def _media_row(feed: Any, entry: Any) -> dict[str, Any]:
    enclosures = list(entry.get("enclosures") or [])
    enclosure = enclosures[0] if enclosures else {}
    article_url = entry.get("link")
    audio_url = enclosure.get("href")
    duration = entry.get("itunes_duration") or entry.get("duration")
    summary = _strip_html(entry.get("summary") or entry.get("description") or "")
    play_url = audio_url or article_url
    if not play_url:
        # A media row with no openable URL is useless and violates the AV
        # contract (every row must carry a real http(s) play_url). Signal the
        # caller to skip this malformed RSS entry rather than emit a dead row.
        return {}
    # media_type is the manifest's enumerated kind; the enclosure MIME type
    # (e.g. audio/mpeg) is kept separately as enclosure_type.
    published = _parse_event_date(entry.get("published"))
    return {
        "event_date": published.isoformat() if published else "",
        "feed": feed.get("title"),
        "source": feed.get("title"),
        "symbol": "",
        "title": entry.get("title"),
        "media_type": "podcast",
        "enclosure_type": str(enclosure.get("type") or ""),
        "url": play_url,
        "play_url": play_url,
        "source_url": article_url,
        "published": entry.get("published"),
        "duration_seconds": _parse_duration(duration),
        "duration": duration,
        "audio_url": audio_url,
        "has_transcript": False,
        "summary": summary[:700],
    }


def _parse_duration(value: Any) -> int | None:
    """Turn an iTunes duration ('HH:MM:SS' or seconds) into integer seconds."""
    if value is None:
        return None
    raw = str(value).strip()
    if not raw:
        return None
    if raw.isdigit():
        return int(raw)
    parts = raw.split(":")
    if all(p.isdigit() for p in parts) and 1 < len(parts) <= 3:
        secs = 0
        for p in parts:
            secs = secs * 60 + int(p)
        return secs
    return None


def _matches_query(row: dict[str, Any], query: str) -> bool:
    """Return True when the row matches the user's query.

    BugHunt 2026-05-24: the previous implementation short-circuited TRUE for
    any query containing one of {market, markets, market news, audio, video,
    podcast}. New rule: only an empty/whitespace query returns every row.
    Otherwise extract meaningful terms (>2 chars, excluding broad-noise stop
    words) and require each to appear in the row text; if every token is a stop
    word, fall back to substring match so terse one-word queries still work.
    """
    q = (query or "").strip().lower()
    if not q:
        return True
    haystack = " ".join(
        str(row.get(key) or "")
        for key in ("feed", "title", "summary", "form", "symbol", "media_type")
    ).lower()
    stop = {"podcast", "podcasts", "audio", "video", "media", "market", "markets", "news", "the", "and"}
    raw_terms = [term for term in re.findall(r"[a-z0-9]+", q) if len(term) > 2]
    terms = [term for term in raw_terms if term not in stop]
    if not terms:
        for term in raw_terms:
            if term in haystack:
                return True
        return False
    return all(term in haystack for term in terms[:4])


_DEFAULT_DATE_RANGE = "last_90d"
_DATE_RANGE_RE = re.compile(r"last_(\d{1,4})d")


def _date_window(params: dict[str, Any]) -> tuple[int | None, str | None]:
    """Resolve ``date_range`` to a window in days.

    Returns ``(days, None)`` for ``last_Nd``, ``(None, None)`` for ``all``. An
    empty value takes the manifest default (last 90 days). Anything else
    returns ``(0, reason)`` so the caller reports an input error.
    """
    supplied = params.get("date_range")
    raw = str(supplied or "").strip().lower() or _DEFAULT_DATE_RANGE
    if raw in {"all", "max"}:
        return None, None
    match = _DATE_RANGE_RE.fullmatch(raw)
    if not match or int(match.group(1)) < 1:
        return 0, (
            f"Unsupported date_range {supplied!r}; use last_Nd (for example last_30d) or all."
        )
    return int(match.group(1)), None


def _window_start(days: int | None) -> date | None:
    if days is None:
        return None
    return datetime.now(timezone.utc).date() - timedelta(days=days)


def _window_fields(days: int | None, cutoff: date | None) -> dict[str, Any]:
    return {
        "date_range": "all" if days is None else f"last_{days}d",
        "window_start": cutoff.isoformat() if cutoff else None,
    }


def _window_note(days: int | None) -> str:
    return "" if days is None else f" in the last {days} days"


def _parse_event_date(value: Any) -> date | None:
    """ISO date prefix (SEC filing dates) or RFC 2822 (RSS pubDate) -> date."""
    raw = str(value or "").strip()
    if not raw:
        return None
    match = re.match(r"(\d{4})-(\d{2})-(\d{2})", raw)
    if match:
        try:
            return date(int(match.group(1)), int(match.group(2)), int(match.group(3)))
        except ValueError:
            return None
    try:
        parsed = parsedate_to_datetime(raw)
    except Exception:  # noqa: BLE001 - malformed date means "unknown", not a crash
        return None
    if parsed is None:
        return None
    if parsed.tzinfo is not None:
        parsed = parsed.astimezone(timezone.utc)
    return parsed.date()


def _media_filter(params: dict[str, Any]) -> set[str]:
    """Lower-cased media_type filter values; empty set means no filter."""
    raw = params.get("media_type")
    if raw is None:
        return set()
    if isinstance(raw, str):
        values: list[Any] = [raw]
    elif isinstance(raw, (list, tuple, set)):
        values = list(raw)
    else:
        values = []
    return {str(v).strip().lower() for v in values if str(v).strip()}


def _matches_media(row: dict[str, Any], wanted: set[str]) -> bool:
    return not wanted or str(row.get("media_type") or "").lower() in wanted


def _in_window(value: Any, cutoff: date | None) -> bool:
    """True when the row date is inside the window. Unknown dates fail a set window."""
    if cutoff is None:
        return True
    row_date = _parse_event_date(value)
    return row_date is not None and row_date >= cutoff


def _dedupe(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for row in rows:
        key = str(
            row.get("accession")
            or row.get("audio_url")
            or row.get("play_url")
            or row.get("link")
            or row.get("title")
            or ""
        )
        if not key or key in seen:
            continue
        seen.add(key)
        out.append(row)
    return out


def _strip_html(value: str) -> str:
    text = re.sub(r"<[^>]+>", " ", str(value or ""))
    return re.sub(r"\s+", " ", text).strip()
