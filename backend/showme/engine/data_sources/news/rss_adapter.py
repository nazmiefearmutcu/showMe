"""RSS feed aggregator — Reuters, FT, Bloomberg, CNBC, NPR.

DATA PIPELINE:
    Source: feed list from config/data_sources.yaml ``rss.feeds``.
    Latency: per-feed ~500ms.
"""

from __future__ import annotations

import asyncio
import re
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from collections.abc import Awaitable, Callable
from typing import Any
from urllib.parse import quote
from xml.etree import ElementTree as ET

import httpx

from showme.engine.core.base_data_source import BaseDataSource, DataKind, DataRequest
from showme.engine.services import world_events as we
from showme.engine.services.feed_url_guard import assert_public_feed_url


_MARKET_FEEDS = [
    "https://feeds.bloomberg.com/markets/news.rss",
    "https://www.ft.com/?format=rss",
    "https://feeds.a.dj.com/rss/RSSMarketsMain.xml",
    "https://feeds.content.dowjones.io/public/rss/mw_topstories",
    "https://www.nasdaq.com/feed/rssoutbound?category=Markets",
    "https://www.cnbc.com/id/100003114/device/rss/rss.html",
    "https://www.investing.com/rss/news_25.rss",
    "https://www.prnewswire.com/rss/financial-services-latest-news/financial-services-latest-news-list.rss",
    "https://www.sec.gov/news/pressreleases.rss",
    # Fast world wires (probed live 2026-09-16; newest-item age in minutes):
    # NYT World ~3, Al Jazeera ~35, BBC Business ~48. The owner's complaint
    # was that a story already viral on X took ~1.5 h to reach the terminal -
    # these publish within minutes and ride the SAME world pipeline.
    "https://rss.nytimes.com/services/xml/rss/nyt/World.xml",
    "https://www.aljazeera.com/xml/rss/all.xml",
    "https://feeds.bbci.co.uk/news/world/rss.xml",
    "https://feeds.bbci.co.uk/news/business/rss.xml",
    "https://www.theguardian.com/world/rss",
]

_CRYPTO_FEEDS = [
    "https://cointelegraph.com/rss",
    "https://decrypt.co/feed",
    "https://www.coindesk.com/arc/outboundfeeds/rss",
    "https://www.theblock.co/rss.xml",
]
_DEFAULT_FEEDS = list(dict.fromkeys([*_MARKET_FEEDS, *_CRYPTO_FEEDS]))
# Redirect hops a guarded feed probe will follow (each hop is checked before it is requested).
MAX_PROBE_REDIRECTS = 5

# Default market RSS is a wire: require both an event and market/world context.
_WORLD_WIRE_EVENT_RE = re.compile(
    r"\b(?:strikes?|attacks?|hits?|bombs?|invades?|invasion|ceasefire|sanctions?"
    r"|resigns?|protests?|elections?|wins? election|tariffs?|trade war"
    r"|to meet|talks?"
    r"|cuts?|hikes?|raises?|holds? (?:interest )?rates?|rate decision"
    r"|inflation (?:rises?|falls?|slows?|surges?)|cpi (?:rises?|falls?)"
    r"|gdp (?:rises?|falls?|grows?|contracts?)|recession|unemployment (?:rises?|falls?)"
    r"|shares? (?:jump|surge|rise|fall|drop|slide|plunge|rally)"
    r"|stocks? (?:jump|surge|rise|fall|drop|slide|plunge|rally)"
    r"|earnings (?:beat|miss)|market (?:selloff|rally)|bond yields? (?:rise|fall)"
    r"|(?:bitcoin|ethereum|crypto|etf) .{0,45}(?:surge|jump|fall|drop|approval|approved)"
    r"|sec (?:approves?|rejects?)|oil prices? (?:rise|fall|surge|drop)"
    r"|coup|martial law|summits?|nuclear tests?|earthquakes?"
    r"|missile tests?|assassinations?|defen[cs]e bills?|defense spending)\b",
    re.IGNORECASE,
)
_WORLD_WIRE_CONTEXT_RE = re.compile(
    r"\b(?:russia|russian|ukraine|kyiv|israel|iran|china|taiwan|united states"
    r"|u\.s\.|us treasury|treasury|united nations|un|white house|president"
    r"|prime minister|parliament|war|nuclear|military|missile|airstrike|drone"
    r"|ceasefire|sanctions?|tariffs?|trade war|election|nationwide protests?"
    r"|central bank|federal reserve|fed|fomc|ecb|bank of england|bank of japan"
    r"|riksbank|norges bank|interest rates?|inflation|cpi|ppi|pce|gdp"
    r"|payrolls?|unemployment|recession|stock market|stocks?|shares|equities"
    r"|bonds?|treasur(?:y|ies)|yields?|bitcoin|ethereum|crypto(?:currency)?"
    r"|etfs?|sec approval|oil prices?|gold prices?|forex|currenc(?:y|ies)"
    r"|nato|putin|north korea|pyongyang|kim jong)\b",
    re.IGNORECASE,
)
_WORLD_WIRE_COMPANY_EVENT_RE = re.compile(
    r"\b(?:lays? off [\d,]+ (?:workers|employees|staff)|layoffs? of [\d,]+"
    r"|cuts? [\d,]+ jobs|reports? .{0,35}(?:earnings|revenue|results?)"
    r" .{0,35}(?:beat|miss|surge|jump|fall|plunge|record))\b",
    re.IGNORECASE,
)
_WORLD_WIRE_ADVICE_RE = re.compile(
    r"\b(?:stocks? to buy|time to buy|stock investors?|dividend stock to buy"
    r"|best stocks?|how to invest|investment tips|retirement advice"
    r"|earnings call|conference call|webcast|declares? quarterly dividend"
    r"|press release)\b",
    re.IGNORECASE,
)


def _world_wire_relevant(article: dict[str, Any]) -> bool:
    score, _ = _world_wire_score(str(article.get("title") or ""))
    return score >= _WORLD_WIRE_THRESHOLD


# Additive relevance scoring. Weights are calibrated so every
# historically-pinned outcome is preserved (see
# backend/tests/fixtures/meet_gate_labels.json, asserted at 100%):
# a lone event (35) or lone context (30) decides nothing by itself;
# company events (40) stand alone as before; the country gazetteer (+25)
# boosts only event/company stories (Tokyo quake: 35+25) — never a bare
# context match, so leader-travel trivia ("Putin visits Beijing": 30)
# still fails; advice (-20) kills pure noise (30-20=10) but can no longer
# bury a real event+context story (35+30-20=45), and never touches a
# company event (layoff news ships inside press releases).
_EVENT_WEIGHT = 35
_COMPANY_WEIGHT = 40
_CONTEXT_WEIGHT = 30
_COUNTRY_WEIGHT = 25
_ADVICE_PENALTY = -20
_WORLD_WIRE_THRESHOLD = 40


def _world_wire_score(title: str) -> tuple[int, list[str]]:
    """Score a headline for world-wire relevance; threshold decides.

    Returns ``(score, reasons)`` — reasons name the fired signals so the
    decision stays auditable (same honesty rule as matched_terms).
    """
    reasons: list[str] = []
    text = str(title or "")
    if not text.strip():
        return 0, ["empty"]
    score = 0
    grounded = False
    company_hit = False
    if _WORLD_WIRE_EVENT_RE.search(text):
        score += _EVENT_WEIGHT
        grounded = True
        reasons.append("event")
    if _WORLD_WIRE_COMPANY_EVENT_RE.search(text):
        score += _COMPANY_WEIGHT
        grounded = True
        company_hit = True
        reasons.append("company")
    if _WORLD_WIRE_CONTEXT_RE.search(text):
        score += _CONTEXT_WEIGHT
        reasons.append("context")
    if grounded:
        try:
            isos, _ = we.match_countries(text)
        except Exception:  # noqa: BLE001 - gazetteer unavailable, no bonus
            isos = []
        if isos:
            score += _COUNTRY_WEIGHT
            reasons.append("countries:" + ",".join(isos))
    # Advice/PR boilerplate penalizes — unless a company event fired:
    # real layoff/earnings news routinely ships inside a press release.
    if _WORLD_WIRE_ADVICE_RE.search(text) and not company_hit:
        score += _ADVICE_PENALTY
        reasons.append("advice")
    return score, reasons


@dataclass(frozen=True)
class SourcePlan:
    """The source registry as the adapter reads it on each request.

    ``disabled_builtin`` holds built-in feed URLs the user switched off; they are left out of every
    request. ``user_feeds`` maps each enabled user feed URL to its provenance block; those feeds join
    every request, and their articles carry the block as ``provenance``. The world-wire gate applies
    to built-in articles only: a feed the user added is not second-guessed.
    """

    disabled_builtin: frozenset[str] = frozenset()
    user_feeds: dict[str, dict[str, Any]] = field(default_factory=dict)


class RSSAdapter(BaseDataSource):
    name = "rss"
    supported_kinds = (DataKind.NEWS,)
    rate_limit_rps = 5.0
    requires_api_key = False

    def __init__(
        self,
        config: dict[str, Any] | None = None,
        *,
        registry: Callable[[], SourcePlan] | None = None,
    ) -> None:
        """``registry`` (optional) returns the current :class:`SourcePlan`; it is read on every request so
        an enable toggle takes effect at the next fetch. Without it the adapter uses its configured lists.
        """
        super().__init__(config)
        config = config or {}
        self.per_feed_timeout_seconds = float(config.get("per_feed_timeout_seconds", 2.5))
        self.collection_timeout_seconds = float(config.get("collection_timeout_seconds", 2.0))
        self.symbol_feed_timeout_seconds = float(config.get("symbol_feed_timeout_seconds", 2.4))
        self.market_feeds: list[str] = list(config.get("market_feeds", _MARKET_FEEDS))
        self.crypto_feeds: list[str] = list(config.get("crypto_feeds", _CRYPTO_FEEDS))
        self.feeds: list[str] = list(
            config.get("feeds", [*self.market_feeds, *self.crypto_feeds])
        )
        self._registry = registry
        self._client: httpx.AsyncClient | None = None

    def _registry_plan(self) -> SourcePlan | None:
        """The current registry plan, or None when no registry is wired or it cannot be read.

        A registry that fails to read falls back to the configured lists rather than dropping every feed.
        """
        if self._registry is None:
            return None
        try:
            return self._registry()
        except Exception:  # noqa: BLE001 - an unreadable registry must not silence all news
            return None

    async def _client_(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(
                timeout=self.timeout_seconds,
                headers={"User-Agent": "ShowMe-RSS/0.1"},
                follow_redirects=True,
            )
        return self._client

    async def _fetch_feed(
        self, url: str, timeout: float | None = None, *, guarded: bool = False
    ) -> list[dict[str, Any]]:
        """Fetch and parse one feed. ``guarded`` (user-added feeds) checks every URL, redirect hops included,
        against the public-address guard before it is requested; a refused URL yields no items."""
        client = await self._client_()
        try:
            t = timeout or self.per_feed_timeout_seconds
            if guarded:
                r = await self._guarded_get(client, url, t, assert_public_feed_url)
            else:
                r = await client.get(url, timeout=t)
            r.raise_for_status()
        except Exception:
            return []
        return _parse_feed(r.text, url)

    async def probe_feeds(
        self,
        request: DataRequest | None = None,
        *,
        timeout: float | None = None,
    ) -> list[dict[str, Any]]:
        feeds = self._feeds_for(request or DataRequest(kind=DataKind.NEWS))
        per_feed_timeout = timeout or self.per_feed_timeout_seconds

        async def probe(url: str) -> dict[str, Any]:
            started = time.perf_counter()
            client = await self._client_()
            try:
                r = await client.get(url, timeout=per_feed_timeout)
                latency_ms = (time.perf_counter() - started) * 1000
                parsed_items = _parse_feed(r.text, url)
                items = len(parsed_items)
                ok = 200 <= r.status_code < 400 and items > 0
                return {
                    "url": url,
                    "feed": parsed_items[0].get("feed", url) if parsed_items else url,
                    "ok": ok,
                    "status_code": r.status_code,
                    "latency_ms": round(latency_ms, 1),
                    "items": items,
                    "error": None if ok else ("empty feed" if items == 0 else f"HTTP {r.status_code}"),
                }
            except Exception as exc:
                return {
                    "url": url,
                    "feed": url,
                    "ok": False,
                    "status_code": None,
                    "latency_ms": round((time.perf_counter() - started) * 1000, 1),
                    "items": 0,
                    "error": str(exc) or type(exc).__name__,
                }

        tasks = [asyncio.create_task(probe(url)) for url in feeds]
        done, pending = await asyncio.wait(tasks, timeout=per_feed_timeout + 0.7)
        for task in pending:
            task.cancel()
        rows = [task.result() for task in done if not task.cancelled()]
        rows.extend({
            "url": feeds[idx],
            "feed": feeds[idx],
            "ok": False,
            "status_code": None,
            "latency_ms": round((per_feed_timeout + 0.7) * 1000, 1),
            "items": 0,
            "error": "timeout",
        } for idx, task in enumerate(tasks) if task in pending)
        rows.sort(key=lambda row: (not bool(row.get("ok")), float(row.get("latency_ms") or 0)))
        return rows

    async def _guarded_get(
        self,
        client: httpx.AsyncClient,
        url: str,
        timeout: float,
        guard: Callable[[str], Awaitable[None]],
    ) -> httpx.Response:
        """GET one feed URL, following redirects one hop at a time so ``guard`` checks every hop first."""
        current = url
        for _ in range(MAX_PROBE_REDIRECTS + 1):
            await guard(current)
            resp = await client.get(current, timeout=timeout, follow_redirects=False)
            location = resp.headers.get("location")
            if resp.status_code in (301, 302, 303, 307, 308) and location:
                current = str(httpx.URL(current).join(location))
                continue
            return resp
        raise RuntimeError(f"too many redirects (more than {MAX_PROBE_REDIRECTS})")

    async def probe_url(
        self,
        url: str,
        *,
        timeout: float | None = None,
        guard: Callable[[str], Awaitable[None]] | None = None,
    ) -> dict[str, Any]:
        """Fetch one feed URL through this adapter's client and report what it returned.

        A feed is ``ok`` only when the answer is well-formed XML with an RSS, Atom or RDF root and at
        least one item. The parsed entries are returned under ``entries`` for ingest; callers drop them
        when only the status is wanted. Failures keep their text in ``error``; nothing is guessed.

        ``guard`` (optional) is awaited with the URL before every request, redirect hops included; an
        exception it raises is reported as the probe error and nothing is requested. User-supplied
        feeds pass the public-address guard here.
        """
        started = time.perf_counter()
        per_feed = timeout or self.per_feed_timeout_seconds

        def elapsed_ms() -> float:
            return round((time.perf_counter() - started) * 1000, 1)

        def failed(error: str, status_code: int | None = None) -> dict[str, Any]:
            return {
                "url": url, "ok": False, "status_code": status_code, "latency_ms": elapsed_ms(),
                "items": 0, "newest_utc": None, "feed": None, "error": error, "entries": [],
            }

        try:
            client = await self._client_()
            if guard is None:
                resp = await client.get(url, timeout=per_feed)
            else:
                resp = await self._guarded_get(client, url, per_feed, guard)
        except Exception as exc:  # noqa: BLE001 - reported as the probe error text
            return failed(str(exc) or type(exc).__name__)
        if resp.status_code >= 400:
            return failed(f"HTTP {resp.status_code}", resp.status_code)
        problem = feed_xml_problem(resp.text)
        if problem:
            return failed(problem, resp.status_code)
        entries = _parse_feed(resp.text, url)
        if not entries:
            return failed("feed has no items", resp.status_code)
        newest = max((_parse_date(str(e.get("published_at") or "")) for e in entries), default=None, key=lambda d: d or datetime.min.replace(tzinfo=timezone.utc))
        return {
            "url": url, "ok": True, "status_code": resp.status_code, "latency_ms": elapsed_ms(),
            "items": len(entries), "newest_utc": newest.isoformat() if newest else None,
            "feed": entries[0].get("feed") or url, "error": None, "entries": entries,
        }

    def _feeds_for(self, request: DataRequest, plan: SourcePlan | None = None) -> list[str]:
        """Built-in feeds for the request, minus any the registry has switched off."""
        if plan is None:
            plan = self._registry_plan()
        feeds = self._builtin_feeds_for(request)
        if plan is not None and plan.disabled_builtin:
            feeds = [url for url in feeds if url not in plan.disabled_builtin]
        return feeds

    def _builtin_feeds_for(self, request: DataRequest) -> list[str]:
        group = str((request.extra or {}).get("feed_group") or "").lower()
        asset_class = str((request.extra or {}).get("asset_class") or "").upper()
        symbol = _request_symbol(request)
        if group == "crypto" or asset_class == "CRYPTO":
            return self.crypto_feeds
        if group == "market":
            if (request.extra or {}).get("symbol_only") and symbol:
                return _with_symbol_feeds([], symbol)
            return _with_symbol_feeds(self.market_feeds, symbol)
        return self.feeds

    async def fetch(self, request: DataRequest) -> list[dict[str, Any]]:
        plan = await asyncio.to_thread(self._registry_plan)
        feeds = self._feeds_for(request, plan)
        user_feeds: dict[str, dict[str, Any]] = dict(plan.user_feeds) if plan is not None else {}
        user_urls = [u for u in user_feeds if u not in feeds]
        symbol_feeds = [u for u in feeds if "rssoutbound?symbol=" in u]
        extra = request.extra or {}
        collection_timeout = _float_extra(
            extra,
            "collection_timeout_seconds",
            self.collection_timeout_seconds,
        )
        per_feed_timeout = _float_extra(
            extra,
            "per_feed_timeout_seconds",
            self.per_feed_timeout_seconds,
        )
        symbol_feed_timeout = _float_extra(
            extra,
            "symbol_feed_timeout_seconds",
            max(per_feed_timeout, self.symbol_feed_timeout_seconds),
        )
        results = await self._collect_feeds(
            feeds,
            timeout_for={
                url: symbol_feed_timeout if url in symbol_feeds else per_feed_timeout
                for url in feeds
            },
        )
        if user_urls:
            # The user's enabled feeds ride the same adapter in every request; their articles are tagged.
            # guarded: a user-added URL is checked against the public-address guard on every hop.
            user_results = await self._collect_feeds(
                user_urls,
                timeout_for={url: per_feed_timeout for url in user_urls},
                guarded=True,
            )
            results = [*results, *user_results]
        articles: list[dict[str, Any]] = [a for batch in results for a in batch]
        if user_feeds:
            for article in articles:
                tag = user_feeds.get(str(article.get("feed_url") or ""))
                if tag is not None:
                    article["provenance"] = dict(tag)
        terms = _request_terms(request)
        optional_terms = _request_terms(request, "optional_terms")
        if (
            str((request.extra or {}).get("feed_group") or "").lower() == "market"
            and not terms
            and not _request_symbol(request)
        ):
            # The world-wire gate screens built-in market copy; a feed the user added is kept as it is.
            articles = [a for a in articles if a.get("provenance") is not None or _world_wire_relevant(a)]
        if terms:
            scored = [
                (_score_article(a, terms, optional_terms), a)
                for a in articles
                if _matches_terms(a, terms)
            ]
            scored.sort(
                key=lambda item: (item[0], str(item[1].get("published_at") or "")),
                reverse=True,
            )
            articles = [a for _, a in scored]
        else:
            articles.sort(key=lambda x: str(x.get("published_at") or ""), reverse=True)
        if request.limit:
            articles = articles[: request.limit]
        return articles

    async def _collect_feeds(
        self, feeds: list[str], timeout_for: dict[str, float], *, guarded: bool = False
    ) -> list[list[dict[str, Any]]]:
        if not feeds:  # asyncio.wait rejects an empty set; every built-in feed may be switched off
            return []
        tasks = [
            asyncio.create_task(self._fetch_feed(url, timeout_for.get(url), guarded=guarded))
            for url in feeds
        ]
        timeout = max(timeout_for.values(), default=self.collection_timeout_seconds)
        done, pending = await asyncio.wait(tasks, timeout=timeout)
        for task in pending:
            task.cancel()
        results: list[list[dict[str, Any]]] = []
        for task in done:
            try:
                results.append(task.result())
            except Exception:
                results.append([])
        return results


def _request_terms(request: DataRequest, key: str = "terms") -> list[str]:
    raw_terms = request.extra.get(key) if request.extra else None
    if isinstance(raw_terms, list):
        return [str(t).lower() for t in raw_terms if str(t).strip()]
    if key != "terms":
        return []
    query = (
        (request.extra or {}).get("query")
        or (request.instrument.symbol if request.instrument else None)
        or (request.symbols[0] if request.symbols else None)
    )
    if not query:
        return []
    # Split on a standalone OR / | only — a bare split("OR") carves up
    # words like "NORDSTROM" into "n" + "dstrom".
    return [
        part.strip().strip('"').lower()
        for part in re.split(r"\s+(?:OR|\|)\s+", str(query), flags=re.IGNORECASE)
        if part.strip()
    ]


def _request_symbol(request: DataRequest) -> str:
    raw = (
        (request.instrument.symbol if request.instrument else None)
        or (request.symbols[0] if request.symbols else None)
        or (request.extra or {}).get("symbol")
        or ""
    )
    return str(raw).strip().upper()


def _with_symbol_feeds(base_feeds: list[str], symbol: str) -> list[str]:
    if not symbol:
        return base_feeds
    clean = re.sub(r"[^A-Z0-9.\-]", "", symbol)
    if not clean or len(clean) > 12:
        return base_feeds
    symbol_feeds = [
        f"https://www.nasdaq.com/feed/rssoutbound?symbol={quote(clean)}",
    ]
    return list(dict.fromkeys([*symbol_feeds, *base_feeds]))


_FEED_ROOTS = ("rss", "feed", "rdf")


def feed_xml_problem(xml_text: str) -> str | None:
    """None when the text is a well-formed RSS, Atom or RDF document; otherwise the reason it is not."""
    try:
        root = ET.fromstring(str(xml_text or "").encode("utf-8"))
    except ET.ParseError as exc:
        return f"not well-formed XML ({exc.msg})"
    tag = root.tag.rsplit("}", 1)[-1].lower()
    if tag not in _FEED_ROOTS:
        return "not an RSS, Atom or RDF feed"
    return None


def _parse_feed(xml_text: str, url: str) -> list[dict[str, Any]]:
    try:
        import feedparser  # type: ignore

        parsed = feedparser.parse(xml_text)
        out: list[dict[str, Any]] = []
        for entry in parsed.entries:
            published = entry.get("published_parsed") or entry.get("updated_parsed")
            ts = datetime(*published[:6], tzinfo=timezone.utc) if published else None
            out.append({
                "feed": parsed.feed.get("title", url),
                "publisher": parsed.feed.get("title", url),
                "feed_url": url,
                "title": entry.get("title", ""),
                "link": entry.get("link", ""),
                "summary": entry.get("summary", ""),
                "published_at": ts.isoformat() if ts is not None else None,
                "source": "rss",
            })
        if out:
            return out
    except Exception:
        pass
    return _parse_feed_stdlib(xml_text, url)


def _parse_feed_stdlib(xml_text: str, url: str) -> list[dict[str, Any]]:
    try:
        root = ET.fromstring(xml_text.encode("utf-8"))
    except Exception:
        return []
    channel = root.find("channel")
    feed_title = _node_text(channel, "title") if channel is not None else _node_text(root, "{*}title")
    feed_title = feed_title or url
    nodes = list(root.findall(".//item")) or list(root.findall(".//{*}entry"))
    out: list[dict[str, Any]] = []
    for node in nodes:
        title = _node_text(node, "title") or _node_text(node, "{*}title")
        link = _node_text(node, "link") or _node_text(node, "{*}link")
        if not link:
            link_node = node.find("{*}link")
            if link_node is not None:
                link = link_node.attrib.get("href", "")
        summary = (
            _node_text(node, "description")
            or _node_text(node, "{*}summary")
            or _node_text(node, "{*}content")
        )
        published_raw = (
            _node_text(node, "pubDate")
            or _node_text(node, "{*}published")
            or _node_text(node, "{*}updated")
        )
        out.append({
            "feed": feed_title,
            "publisher": feed_title,
            "feed_url": url,
            "title": title,
            "link": link,
            "summary": summary,
            "published_at": (
                parsed.isoformat() if (parsed := _parse_date(published_raw)) is not None else None
            ),
            "source": "rss",
        })
    return out


def _node_text(node: ET.Element | None, path: str) -> str:
    if node is None:
        return ""
    found = node.find(path)
    if found is None or found.text is None:
        return ""
    return found.text.strip()


def _float_extra(extra: dict[str, Any], key: str, default: float) -> float:
    try:
        return max(0.5, float(extra.get(key, default)))
    except Exception:
        return default


def _parse_date(value: str) -> datetime | None:
    if value:
        try:
            parsed = parsedate_to_datetime(value)
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return parsed.astimezone(timezone.utc)
        except Exception:
            try:
                parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
                if parsed.tzinfo is None:
                    parsed = parsed.replace(tzinfo=timezone.utc)
                return parsed.astimezone(timezone.utc)
            except Exception:
                pass
    return None


def _matches_terms(article: dict[str, Any], terms: list[str]) -> bool:
    return any(_term_in_text(term, _article_text(article)) for term in terms)


def _score_article(
    article: dict[str, Any],
    required_terms: list[str],
    optional_terms: list[str],
) -> float:
    title = str(article.get("title") or "").lower()
    text = _article_text(article)
    score = 0.0
    for term in required_terms:
        if _term_in_text(term, title):
            score += 5.0
        elif _term_in_text(term, text):
            score += 2.0
    for term in optional_terms:
        if _term_in_text(term, title):
            score += 1.5
        elif _term_in_text(term, text):
            score += 0.5
    return score


def _article_text(article: dict[str, Any]) -> str:
    text = " ".join(
        str(article.get(k) or "")
        for k in ("title", "summary", "category")
    ).lower()
    return text


def _term_in_text(term: str, text: str) -> bool:
    needle = str(term or "").strip().lower()
    if not needle:
        return False
    if re.fullmatch(r"[a-z0-9]{2,6}", needle):
        return bool(re.search(rf"(?<![a-z0-9]){re.escape(needle)}(?![a-z0-9])", text))
    return needle in text
