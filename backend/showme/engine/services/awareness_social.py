"""Social sentiment for showme, read from Awareness only.

Awareness (``/v1/markets/sentiment/social``) is the single social-sentiment
source. showme no longer calls StockTwits or X directly: the StockTwits
Cloudflare impersonation path and the X scraper chain were removed/gated
(owner policy: honest clients only, no bot-protection bypass).

Awareness returns, per symbol, either:
  * ``symbols[]`` (when present): ``{symbol, wsb:{comments, sentiment, score},
    stocktwits:{bull_share, messages} (optional), apewisdom:{rank, mentions,
    change_24h}, as_of}``; or
  * the older ApeWisdom-style ``stocks`` / ``crypto`` rank rows (mentions and
    rank only, no polarity).

Rules:
  * A polarity is only used when Awareness supplies a numeric value for it.
    Mention counts and ranks never become a bullish/bearish verdict.
  * Every value keeps its provider name (``stocktwits``, ``wsb``,
    ``apewisdom``) so the pane can say where a number came from.
  * An unavailable Awareness is reported as such, never filled in.
"""

from __future__ import annotations

import logging
import math
import time
from datetime import datetime, timezone
from typing import Any

from showme.engine.data_sources.awareness.client import (
    AwarenessUnavailable,
    get_awareness_client,
)

LOG = logging.getLogger("showme.awareness_social")

SOCIAL_PATH = "/sentiment/social"
CACHE_TTL_SECONDS = 300.0
MIN_SAMPLE_FOR_VERDICT = 5
MOOD_THRESHOLD = 0.18
CONFIDENCE_FULL_AT = 20.0

_cache: dict[str, Any] = {"expires": 0.0, "data": None, "error": None}


def _finite(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    return number if math.isfinite(number) else None


def _mood(score: float) -> str:
    if score > MOOD_THRESHOLD:
        return "bullish"
    if score < -MOOD_THRESHOLD:
        return "bearish"
    return "mixed"


async def fetch_social_snapshot() -> tuple[dict[str, Any] | None, str | None]:
    """Return ``(data, error)``; cached for ``CACHE_TTL_SECONDS``.

    ``error`` is the reason Awareness could not answer (``data`` is then None).
    """
    now = time.monotonic()
    if _cache["expires"] > now:
        return _cache["data"], _cache["error"]
    data: dict[str, Any] | None = None
    error: str | None = None
    try:
        response = await get_awareness_client().get(SOCIAL_PATH)
        if isinstance(response.data, dict):
            data = response.data
        else:
            error = "awareness social payload was not an object"
    except AwarenessUnavailable as exc:
        error = exc.reason
    except Exception as exc:  # noqa: BLE001 - reported, never filled
        error = str(exc) or type(exc).__name__
    _cache.update(expires=time.monotonic() + CACHE_TTL_SECONDS, data=data, error=error)
    return data, error


def find_symbol_entry(data: dict[str, Any] | None, symbol: str) -> dict[str, Any] | None:
    """Locate ``symbol`` in Awareness social data.

    Prefers ``symbols[]``; otherwise uses the ApeWisdom rank rows. Returns
    ``{"kind": ..., "entry": ...}`` or ``None``.
    """
    if not isinstance(data, dict):
        return None
    wanted = (symbol or "").strip().upper()
    if not wanted:
        return None
    rows = data.get("symbols")
    if isinstance(rows, list):
        for row in rows:
            if isinstance(row, dict) and str(row.get("symbol", "")).strip().upper() == wanted:
                return {"kind": "symbols", "entry": row}
    for group in ("stocks", "crypto"):
        for row in data.get(group) or []:
            if isinstance(row, dict) and str(row.get("ticker", "")).strip().upper() == wanted:
                return {
                    "kind": "apewisdom_rank",
                    "entry": {
                        "as_of": row.get("as_of"),
                        "apewisdom": {
                            "rank": row.get("rank"),
                            "mentions": row.get("mentions"),
                            "change_24h": row.get("mention_change_pct"),
                            **({"rank_change": row["rank_change"]} if row.get("rank_change") is not None else {}),
                        },
                    },
                }
    return None


def build_social_chip(
    symbol: str,
    match: dict[str, Any] | None,
    *,
    fetched_at: str | None = None,
) -> dict[str, Any]:
    """Fold one Awareness social entry into the chip shape the panes read.

    ``bullish_score`` is the mean of the signed polarities Awareness actually
    provided (``stocktwits`` bull share mapped to [-1, 1], ``wsb`` numeric
    sentiment). ``None`` when no provider gave a polarity.
    """
    entry: dict[str, Any] = (match or {}).get("entry") or {}
    providers: dict[str, dict[str, Any]] = {}
    polarities: list[float] = []
    polarity_from: list[str] = []
    polarity_as_of: list[str] = []
    sample = 0.0
    distributions: dict[str, Any] = {"sentiment_pct": {}, "emotion_pct": {}, "topic_pct": {}}

    wsb = entry.get("wsb")
    if isinstance(wsb, dict):
        comments = _finite(wsb.get("comments"))
        # Awareness v2 sends wsb.sentiment as a label ("Bullish"/"Bearish") and the signed
        # polarity in wsb.score (in [-1, 1]). The label confirms the score; a null label with
        # score 0.0 means no provider polarity, so it is not used.
        label = wsb.get("sentiment").strip() if isinstance(wsb.get("sentiment"), str) and wsb.get("sentiment").strip() else None
        score = _finite(wsb.get("sentiment"))
        if score is None and label is not None:
            score = _finite(wsb.get("score"))
        providers["wsb"] = {
            "comments": comments,
            "sentiment": score,
            "label": label,
            "score": _finite(wsb.get("score")),
        }
        if wsb.get("as_of") is not None:
            providers["wsb"]["as_of"] = wsb.get("as_of")
        if wsb.get("provider") is not None:
            providers["wsb"]["provider"] = wsb.get("provider")
        if score is not None and -1.0 <= score <= 1.0 and (comments is None or comments >= MIN_SAMPLE_FOR_VERDICT):
            polarities.append(score)
            polarity_from.append("wsb")
            if isinstance(wsb.get("as_of"), str) and wsb.get("as_of"):
                polarity_as_of.append(wsb["as_of"])
            sample += comments or 0.0

    stocktwits = entry.get("stocktwits")
    if isinstance(stocktwits, dict):
        bull_share = _finite(stocktwits.get("bull_share"))
        messages = _finite(stocktwits.get("messages"))
        providers["stocktwits"] = {"bull_share": bull_share, "messages": messages}
        if bull_share is not None and 0.0 <= bull_share <= 1.0 and (
            messages is None or messages >= MIN_SAMPLE_FOR_VERDICT
        ):
            polarities.append(bull_share * 2.0 - 1.0)
            polarity_from.append("stocktwits")
            sample += messages or 0.0
            distributions["sentiment_pct"] = {
                "bullish": round(bull_share * 100.0, 1),
                "bearish": round((1.0 - bull_share) * 100.0, 1),
            }

    apewisdom = entry.get("apewisdom")
    rank = mentions = None
    if isinstance(apewisdom, dict):
        rank = apewisdom.get("rank")
        mentions = apewisdom.get("mentions")
        # v2 rows carry mentions_24h_ago instead of a change; the change is derived from those two counts.
        prior = _finite(apewisdom.get("mentions_24h_ago"))
        change = apewisdom.get("change_24h")
        change_source = "provider" if change is not None else None
        if change is None and _finite(mentions) is not None and prior:
            change = round((float(mentions) - prior) / prior * 100.0, 1)
            change_source = "derived"
        providers["apewisdom"] = {
            "rank": rank,
            "mentions": mentions,
            "change_24h": change,
            # "provider": Awareness sent change_24h. "derived": computed here from mentions vs mentions_24h_ago.
            "change_24h_source": change_source,
        }
        if apewisdom.get("as_of") is not None:
            providers["apewisdom"]["as_of"] = apewisdom.get("as_of")
        if apewisdom.get("provider") is not None:
            providers["apewisdom"]["provider"] = apewisdom.get("provider")
        if apewisdom.get("rank_change") is not None:
            providers["apewisdom"]["rank_change"] = apewisdom["rank_change"]
    elif (match or {}).get("kind") == "apewisdom_rank":
        inner = entry.get("apewisdom") or {}
        rank, mentions = inner.get("rank"), inner.get("mentions")
        providers["apewisdom"] = dict(inner)

    # The chip as_of is the age of the sentiment: when polarity came from providers, the oldest
    # polarity source's date (WSB can be days older than ApeWisdom mention counts). Otherwise the
    # mention/rank date.
    mention_as_of = entry.get("as_of") or (apewisdom.get("as_of") if isinstance(apewisdom, dict) else None)
    as_of = min(polarity_as_of) if polarity_as_of else mention_as_of
    score =round(sum(polarities) / len(polarities), 3) if polarities else None
    mood = _mood(score) if score is not None else "unavailable"
    confidence = round(min(1.0, sample / CONFIDENCE_FULL_AT), 3) if polarities else 0.0

    if polarities:
        parts = ", ".join(polarity_from)
        summary = (
            f"Awareness social ({parts}): mood {mood}, net {score:+.2f}"
            + (f"; ApeWisdom rank #{rank}" if rank is not None else "")
            + "."
        )
        warning = None
    elif rank is not None or mentions is not None:
        summary = (
            f"Awareness: ApeWisdom mention data only (rank {rank}, mentions {mentions}) "
            "— no labelled sentiment from any provider."
        )
        warning = "No labelled sentiment from Awareness for this symbol — mention data only."
    else:
        summary = "No social sentiment for this symbol from Awareness."
        warning = "No labelled sentiment from Awareness for this symbol."

    return {
        "query": symbol,
        "symbol": symbol,
        "ok": True,
        "source": "awareness",
        "post_count": int(sample),
        "mood": mood,
        "bullish_score": score,
        "confidence": confidence,
        "summary": summary,
        "summary_en": summary,
        "summary_tr": summary,
        "distributions": distributions,
        "dominant": {"sentiment": mood, "emotion": "", "topic": ""},
        "examples": {"bullish": [], "bearish": []},
        "polarity_from": polarity_from,
        "providers": providers,
        "mentions": mentions,
        "rank": rank,
        "as_of": as_of,
        "polarity_as_of": min(polarity_as_of) if polarity_as_of else None,
        "mention_as_of": mention_as_of,
        "fetched_at": fetched_at or datetime.now(timezone.utc).isoformat(),
        "warning": warning,
        "methodology": (
            "Awareness social data. Polarity only from provider-supplied values "
            "(StockTwits bull share mapped to [-1, 1]; WSB sentiment when numeric). "
            "Mention counts and ranks are not sentiment."
        ),
    }


def has_any_signal(chip: dict[str, Any]) -> bool:
    """True when the chip carries a polarity or any provider mention data."""
    return chip.get("bullish_score") is not None or bool(chip.get("providers"))


async def social_chip(symbol: str) -> dict[str, Any]:
    """Awareness-backed chip for ``symbol``; honest ``unavailable`` on failure."""
    data, error = await fetch_social_snapshot()
    fetched_at = datetime.now(timezone.utc).isoformat()
    if data is None:
        chip = build_social_chip(symbol, None, fetched_at=fetched_at)
        chip["ok"] = False
        chip["error"] = f"awareness unavailable: {error or 'no response'}"
        chip["warning"] = chip["error"]
        chip["summary"] = chip["error"]
        chip["summary_en"] = chip["error"]
        chip["summary_tr"] = chip["error"]
        return chip
    return build_social_chip(symbol, find_symbol_entry(data, symbol), fetched_at=fetched_at)


__all__ = [
    "build_social_chip",
    "fetch_social_snapshot",
    "find_symbol_entry",
    "has_any_signal",
    "social_chip",
]
