"""NSIG — News signals: trending tickers, category volume spikes, cross-story
signals, a geography count and prediction markets matched to the top tickers.

Every number is derived from Awareness story leads (``GET /news?story=true``) over
a fixed 168-hour lookback. Nothing is synthesised:

* Trending tickers: stories whose ``symbols`` include the ticker inside the window,
  bullish and bearish counts from the row sentiment label, the mean signed tone and
  the change against the previous window of equal length (only when two windows fit
  in the lookback).
* Volume spikes: hourly story counts per topic over the lookback. A spike needs
  at least 24 hours with stories (otherwise the detector reports ``warming``) and a
  z-score of 3 or more against the zero-filled hourly baseline, with a standard
  deviation floor of 1 story so quiet topics cannot spike on a single story.
* Cross-story signals: ticker pairs covered together in two or more stories and
  stories corroborated by three or more publishers.
* Geography: stories per ISO country code from the awareness ``countries`` field,
  with the geocoded share disclosed so partial coverage stays visible.
* Prediction markets: the POLY handler is queried for the top tickers; its
  market-implied odds are shown as such, never as a forecast.
"""

from __future__ import annotations

import asyncio
import math
from collections import Counter
from datetime import datetime, timezone
from statistics import mean, pstdev
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.awareness import AwarenessClient, AwarenessUnavailable
from showme.engine.functions.misc.poly import POLYFunction
from showme.engine.functions.news.awareness_news import (
    bounded_int,
    client_for,
    fetch_news,
    ok_result,
    unavailable_result,
)

LOOKBACK_HOURS = 168
SPIKE_MIN_SAMPLES = 24
SPIKE_Z = 3.0
SPIKE_MIN_COUNT = 3
STD_FLOOR = 1.0
TOP_TICKERS = 25
TOP_TOPICS = 30
PAIR_MIN_STORIES = 2
SIGNAL_LIMIT = 15
GEO_LIMIT = 60
MARKET_KEYWORDS = 3
MARKETS_PER_KEYWORD = 3
MARKET_TIMEOUT_S = 6.0
SPARK_HOURS = 48


def _parse_ts(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def _signed_tone(row: dict[str, Any]) -> float | None:
    """Sentiment on -1..+1: positive labels keep their score, negative labels flip it."""
    score = row.get("sentiment_score")
    if not isinstance(score, (int, float)) or isinstance(score, bool) or not math.isfinite(float(score)):
        return None
    label = str(row.get("sentiment") or "").lower()
    if label == "positive":
        return abs(float(score))
    if label == "negative":
        return -abs(float(score))
    if label == "neutral":
        return 0.0
    return None


def _symbols(row: dict[str, Any]) -> list[str]:
    out: list[str] = []
    for raw in row.get("symbols") or []:
        text = str(raw or "").strip().upper()
        if text and text not in out:
            out.append(text)
    return out


def _topics(row: dict[str, Any]) -> list[str]:
    out: list[str] = []
    for raw in row.get("topics") or []:
        text = str(raw or "").strip().lower()
        if text and text not in out:
            out.append(text)
    return out


def _countries(row: dict[str, Any]) -> list[str]:
    out: list[str] = []
    for raw in row.get("countries") or []:
        text = str(raw or "").strip().upper()
        if len(text) == 2 and text.isalpha() and text not in out:
            out.append(text)
    return out


def _round(value: float | None, digits: int = 3) -> float | None:
    return None if value is None else round(value, digits)


def _latest_headline(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row.get("id"),
        "title": row.get("title"),
        "url": row.get("url") or row.get("link"),
        "publisher": row.get("publisher") or row.get("source"),
        "published_at": row.get("published_at"),
    }


def _evidence(row: dict[str, Any]) -> dict[str, Any]:
    return {"id": row.get("id"), "title": row.get("title"), "url": row.get("url") or row.get("link")}


def _window_story(row: dict[str, Any]) -> dict[str, Any]:
    """Compact story the UI aggregates with the shared feed tag aggregator.

    Symbols use the same normalisation as the board, the label is lower-cased and the score is
    None when missing, so the UI's signed-tone rule reproduces the numbers computed here.
    """
    score = row.get("sentiment_score")
    finite = isinstance(score, (int, float)) and not isinstance(score, bool) and math.isfinite(float(score))
    label = str(row.get("sentiment") or "").lower()
    return {
        "id": row.get("id"),
        "title": row.get("title"),
        "url": row.get("url") or row.get("link"),
        "publisher": row.get("publisher") or row.get("source"),
        "published_at": row.get("published_at"),
        "symbols": _symbols(row),
        "sentiment": label or None,
        "sentiment_score": float(score) if finite else None,
    }


def _trending(window: list[tuple[dict[str, Any], float]], previous: list[dict[str, Any]]) -> list[dict[str, Any]]:
    stats: dict[str, dict[str, Any]] = {}
    for row, _age in window:
        ts = _parse_ts(row.get("published_at"))
        for sym in _symbols(row):
            st = stats.setdefault(
                sym, {"mentions": 0, "bullish": 0, "bearish": 0, "tones": [], "latest": None, "latest_ts": None}
            )
            st["mentions"] += 1
            label = str(row.get("sentiment") or "").lower()
            if label == "positive":
                st["bullish"] += 1
            elif label == "negative":
                st["bearish"] += 1
            tone = _signed_tone(row)
            if tone is not None:
                st["tones"].append(tone)
            if st["latest"] is None or (ts is not None and (st["latest_ts"] is None or ts > st["latest_ts"])):
                st["latest_ts"] = ts
                st["latest"] = row
    previous_counts = Counter(sym for row in previous for sym in _symbols(row))

    rows: list[dict[str, Any]] = []
    for sym, st in stats.items():
        tone = mean(st["tones"]) if st["tones"] else None
        prev = previous_counts.get(sym, 0)
        score = st["mentions"] * (1.0 + abs(tone or 0.0))
        rows.append(
            {
                "symbol": sym,
                "mentions": st["mentions"],
                "previous_mentions": prev,
                "change": st["mentions"] - prev,
                "bullish": st["bullish"],
                "bearish": st["bearish"],
                "mean_tone": _round(tone),
                "score": _round(score, 3),
                "latest_headline": _latest_headline(st["latest"]) if st["latest"] else None,
            }
        )
    rows.sort(key=lambda r: (-r["score"], -r["mentions"], r["symbol"]))
    return rows[:TOP_TICKERS]


def _spikes(items: list[tuple[dict[str, Any], float]]) -> dict[str, Any]:
    counts: dict[str, Counter[int]] = {}
    per_hour: Counter[int] = Counter()
    for row, age in items:
        bucket = int(age)
        per_hour[bucket] += 1
        for topic in _topics(row):
            counts.setdefault(topic, Counter())[bucket] += 1
    max_bucket = max(per_hour, default=0)
    samples = sum(1 for b in range(1, max_bucket + 1) if per_hour.get(b, 0) > 0)
    base: dict[str, Any] = {
        "status": "warming",
        "samples": samples,
        "required_samples": SPIKE_MIN_SAMPLES,
        "baseline_hours": max_bucket,
        "spikes": 0,
        "rows": [],
        "spark_hours": SPARK_HOURS,
    }
    if samples < SPIKE_MIN_SAMPLES:
        base["note"] = (
            f"Collecting baseline: {samples} of {SPIKE_MIN_SAMPLES} hours with stories. "
            "No spike is judged before the baseline is complete."
        )
        return base

    baseline_range = range(1, max_bucket + 1)
    spark_buckets = list(range(min(max_bucket, SPARK_HOURS - 1), -1, -1))
    rows: list[dict[str, Any]] = []
    for topic, hourly in counts.items():
        total = sum(hourly.values())
        if total < SPIKE_MIN_COUNT:
            continue
        last = hourly.get(0, 0)
        history = [hourly.get(b, 0) for b in baseline_range]
        mu = mean(history)
        sigma = pstdev(history) if len(history) > 1 else 0.0
        z = (last - mu) / max(sigma, STD_FLOOR)
        rows.append(
            {
                "topic": topic,
                "last_hour": last,
                "baseline_mean": _round(mu, 2),
                "baseline_std": _round(sigma, 2),
                "z_score": _round(z, 2),
                "spike": bool(z >= SPIKE_Z and last >= SPIKE_MIN_COUNT),
                "sparkline": [hourly.get(b, 0) for b in spark_buckets],
            }
        )
    rows.sort(key=lambda r: (-r["z_score"], -r["last_hour"], r["topic"]))
    base["status"] = "ok"
    base["rows"] = rows[:TOP_TOPICS]
    base["spikes"] = sum(1 for r in rows if r["spike"])
    base["note"] = None
    return base


def _signals(window_rows: list[dict[str, Any]], mentions: dict[str, int]) -> list[dict[str, Any]]:
    pair_stories: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for row in window_rows:
        syms = _symbols(row)[:8]
        for i, a in enumerate(syms):
            for b in syms[i + 1 :]:
                key = (a, b) if a < b else (b, a)
                pair_stories.setdefault(key, []).append(row)
    out: list[dict[str, Any]] = []
    for (a, b), stories in pair_stories.items():
        co = len(stories)
        if co < PAIR_MIN_STORIES:
            continue
        union = mentions.get(a, 0) + mentions.get(b, 0) - co
        jaccard = co / union if union > 0 else 0.0
        out.append(
            {
                "kind": "co_coverage",
                "title": f"{a} and {b} covered together",
                "symbols": [a, b],
                "stories": co,
                "strength": _round(jaccard),
                "severity": "high" if co >= 4 or jaccard >= 0.5 else "medium",
                "evidence": [_evidence(s) for s in stories[:5]],
            }
        )
    for row in window_rows:
        size = int(row.get("story_size") or 1)
        if size < 3:
            continue
        out.append(
            {
                "kind": "triangulated",
                "title": row.get("title"),
                "symbols": _symbols(row),
                "stories": size,
                "strength": None,
                "severity": "high" if size >= 5 else "medium",
                "evidence": [_evidence(row)],
            }
        )
    order = {"high": 0, "medium": 1}
    out.sort(key=lambda s: (order[s["severity"]], -s["stories"], str(s["title"])))
    return out[:SIGNAL_LIMIT]


def _geography(window_rows: list[dict[str, Any]]) -> dict[str, Any]:
    per: dict[str, dict[str, Any]] = {}
    geocoded = 0
    for row in window_rows:
        codes = _countries(row)
        if codes:
            geocoded += 1
        tone = _signed_tone(row)
        for code in codes:
            entry = per.setdefault(code, {"iso2": code, "stories": 0, "tones": []})
            entry["stories"] += 1
            if tone is not None:
                entry["tones"].append(tone)
    rows = [
        {"iso2": e["iso2"], "stories": e["stories"], "mean_tone": _round(mean(e["tones"])) if e["tones"] else None}
        for e in per.values()
    ]
    rows.sort(key=lambda r: (-r["stories"], r["iso2"]))
    total = len(window_rows)
    return {
        "rows": rows[:GEO_LIMIT],
        "geocoded_stories": geocoded,
        "total_stories": total,
        "geocoded_share": _round(geocoded / total, 3) if total else None,
    }


@FunctionRegistry.register
class NewsSignalsFunction(BaseFunction):
    code = "NSIG"
    name = "News Signals"
    category = "news"
    description = (
        "Trending tickers from news mentions, category volume spikes against a 24-hour-minimum "
        "baseline, cross-story ticker signals, a country geography count and prediction markets "
        "matched to the top tickers, all derived from Awareness story leads."
    )
    asset_classes = (AssetClass.EQUITY, AssetClass.CRYPTO, AssetClass.ETF, AssetClass.INDEX)

    _awareness: AwarenessClient | None = None  # test seam; None uses the process client

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        client = client_for(self._awareness)
        hours = bounded_int(params.get("hours"), 24, 1, 84)
        limit = bounded_int(params.get("limit"), 200, 20, 200)
        now = datetime.now(timezone.utc)
        try:
            response, rows = await fetch_news(
                client, {"hours": LOOKBACK_HOURS, "limit": limit, "min_quality": "standard"}
            )
        except AwarenessUnavailable as exc:
            return unavailable_result(self.code, instrument, exc.reason)

        items: list[tuple[dict[str, Any], float]] = []
        undated = 0
        older = 0
        for row in rows:
            ts = _parse_ts(row.get("published_at"))
            if ts is None:
                undated += 1
                continue
            age = max(0.0, (now - ts).total_seconds() / 3600.0)
            if age >= LOOKBACK_HOURS:
                older += 1
                continue
            items.append((row, age))

        window = [(r, a) for r, a in items if a < hours]
        window_rows = [r for r, _ in window]
        # hours is capped at 84, so two equal windows always fit the 168-hour lookback.
        previous = [r for r, a in items if hours <= a < 2 * hours]

        trending = _trending(window, previous)
        # Overlap needs every ticker's full-window count, not just the top-ranked board:
        # a truncated board would shrink the union and inflate pair overlap.
        mentions = dict(Counter(sym for row in window_rows for sym in _symbols(row)))
        spikes = _spikes(items)
        signals = _signals(window_rows, mentions)
        geography = _geography(window_rows)
        markets = await self._markets(trending)

        truncated = len(rows) >= limit
        data = {
            "status": "ok" if window_rows else "empty",
            "as_of": now.isoformat(),
            "window_hours": hours,
            "lookback_hours": LOOKBACK_HOURS,
            "stories_scanned": len(rows),
            "stories_in_window": len(window_rows),
            "undated_stories": undated,
            "older_stories": older,
            "coverage_truncated": truncated,
            "coverage_note": (
                f"Story limit of {limit} reached: counts are lower bounds and the spike baseline may be incomplete."
                if truncated
                else None
            ),
            "trending": {"rows": trending, "previous_window": True, "note": None},
            # The NSIG board is built in the UI from these stories with the shared feed aggregator
            # (aggregateTags), so its counts and tone come from the same rule as the feed panel.
            # previous_counts holds every ticker's previous-window count, so the change column
            # never depends on the top-ranked board being complete.
            "window_stories": [_window_story(r) for r in window_rows],
            "previous_counts": dict(Counter(sym for row in previous for sym in _symbols(row))),
            "spikes": spikes,
            "signals": {"rows": signals},
            "geography": geography,
            "markets": markets,
            "rows": trending,
            "count": len(trending),
            "next_actions": [] if window_rows else ["Widen the window or wait for the next Awareness refresh."],
        }
        return ok_result(self.code, instrument, data, [response])

    async def _poly(self, keyword: str) -> tuple[list[dict[str, Any]], str | None]:
        """One POLY lookup. Returns (markets, error); POLY reports outages in its data, not by raising."""
        try:
            result = await asyncio.wait_for(
                POLYFunction(self.deps).execute(query=keyword, limit=MARKETS_PER_KEYWORD, timeout=MARKET_TIMEOUT_S),
                timeout=MARKET_TIMEOUT_S + 2,
            )
        except Exception as exc:  # noqa: BLE001 - reported per keyword, never invented
            return [], str(exc) or type(exc).__name__
        data = result.data if isinstance(result.data, dict) else {}
        if data.get("status") == "provider_unavailable":
            return [], str(data.get("reason") or "Prediction market feed unavailable")
        markets = data.get("markets")
        return [m for m in (markets or []) if isinstance(m, dict)], None

    async def _markets(self, trending: list[dict[str, Any]]) -> dict[str, Any]:
        keywords = [row["symbol"] for row in trending[:MARKET_KEYWORDS] if row.get("mentions")]
        if not keywords:
            return {
                "status": "empty",
                "rows": [],
                "keywords": [],
                "reason": "No tickers are trending in this window, so there is nothing to match.",
                "note": "Market-implied odds from Polymarket public markets, not a forecast of record.",
            }
        lookups = await asyncio.gather(*(self._poly(keyword) for keyword in keywords))
        rows: list[dict[str, Any]] = []
        errors: list[str] = []
        for keyword, (markets, error) in zip(keywords, lookups, strict=True):
            if error is not None:
                errors.append(f"{keyword}: {error}")
                continue
            for market in markets[:MARKETS_PER_KEYWORD]:
                yes = market.get("yes_price")
                rows.append(
                    {
                        "keyword": keyword,
                        "question": market.get("question"),
                        "implied_yes_pct": _round(float(yes) * 100.0, 1) if isinstance(yes, (int, float)) else None,
                        "volume": market.get("volume"),
                        "liquidity": market.get("liquidity"),
                        "end_date": market.get("end_date"),
                        "slug": market.get("slug"),
                        "source": "polymarket",
                    }
                )
        if rows:
            status, reason = "ok", None
        elif len(errors) == len(keywords):
            status, reason = "provider_unavailable", "; ".join(errors)
        else:
            status, reason = "empty", "No open Polymarket markets matched the trending tickers."
        return {
            "status": status,
            "rows": rows,
            "keywords": keywords,
            "reason": reason,
            "note": "Market-implied odds from Polymarket public markets, not a forecast of record.",
        }
