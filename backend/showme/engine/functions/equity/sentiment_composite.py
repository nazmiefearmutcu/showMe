"""Per-ticker sentiment composite for RV.

The composite blends four sources that are each already available without a key:

* ``news``: the mean (or confidence-weighted mean) of Awareness FinBERT headline
  scores, in [-1, +1];
* ``momentum``: the 21-trading-day price return, mapped by a +/-10% clip;
* ``analyst``: the consensus recommendation mean (1 = strong buy ... 5 = sell),
  mapped to [-1, +1] as (3 - mean) / 2;
* ``social``: the ApeWisdom mention change, clipped at +/-100%. This measures
  attention and is included with a small weight; it says nothing about tone.

A source that has no value is left out and the remaining weights are
renormalised. The base weights and the effective weights are both returned so
the weighting is visible. Below ``MIN_HEADLINES`` scored headlines there is no
composite score: the status is ``insufficient_coverage``. Nothing is estimated
to fill a gap.

Pure functions only: no provider calls.
"""

from __future__ import annotations

import math
from typing import Any

MIN_HEADLINES = 5
CONFIDENCE_HEADLINES = 20
LABEL_BAND = 0.15
MOMENTUM_CLIP_PCT = 10.0
SOCIAL_CLIP_PCT = 100.0

BASE_WEIGHTS: dict[str, float] = {"news": 0.5, "momentum": 0.2, "analyst": 0.2, "social": 0.1}

COMPONENT_LABELS: dict[str, str] = {
    "news": "Headline tone (Awareness FinBERT)",
    "momentum": "21-day price momentum",
    "analyst": "Analyst consensus",
    "social": "Social mention change (attention)",
}


def _clip(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def _finite(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _tone_label(score: float | None) -> str | None:
    if score is None:
        return None
    if score >= LABEL_BAND:
        return "bullish"
    if score <= -LABEL_BAND:
        return "bearish"
    return "neutral"


# Tone names the scorers emit: the FinBERT and VADER names, the id-style names of
# FinBERT variants (label_0 negative, label_1 neutral, label_2 positive) and the
# bullish/bearish words some models use. Anything else is not a tone.
_POSITIVE_TONES = frozenset({"positive", "pos", "bullish", "label_2"})
_NEGATIVE_TONES = frozenset({"negative", "neg", "bearish", "label_0"})
_NEUTRAL_TONES = frozenset({"neutral", "label_1"})


def canonical_tone(label: Any) -> str | None:
    """positive, negative or neutral for a scorer label; None when the label is not a tone."""
    text = str(label or "").strip().lower()
    if text in _POSITIVE_TONES:
        return "positive"
    if text in _NEGATIVE_TONES:
        return "negative"
    if text in _NEUTRAL_TONES:
        return "neutral"
    return None


def _headline_tally(headlines: list[dict[str, Any]]) -> tuple[dict[str, int], int]:
    """Bullish, neutral and bearish counts, plus the headlines with no tone label.

    A headline the scorer did not label is not a neutral one: it is counted apart
    as ``unscored`` so a missing tone never reads as a neutral tone. Labels are
    normalised first, so a scored id-style label is still counted by its tone.
    """
    tally = {"bullish": 0, "neutral": 0, "bearish": 0}
    unscored = 0
    for item in headlines:
        tone = canonical_tone(item.get("sentiment"))
        if tone == "positive":
            tally["bullish"] += 1
        elif tone == "negative":
            tally["bearish"] += 1
        elif tone == "neutral":
            tally["neutral"] += 1
        else:
            unscored += 1
    return tally, unscored


HEADLINE_ROW_FIELDS = (
    "id",
    "title",
    "publisher_name",
    "url",
    "published_at",
    "sentiment",
    "sentiment_score",
    "scoring_tier",
)


def headline_row(item: dict[str, Any]) -> dict[str, Any]:
    """One scored-headline row for the composite payload.

    Every row carries the same keys. ``scoring_tier`` is the tier name from
    ``services.sentiment`` (or the provider model) and is ``None`` when the
    provider reported no model, so a missing tier is never shown as a tier.
    """
    row = {key: item.get(key) for key in HEADLINE_ROW_FIELDS}
    row["sentiment"] = canonical_tone(item.get("sentiment")) or row["sentiment"]
    return row


def compose_sentiment(
    *,
    news_mean: Any,
    news_weighted_mean: Any,
    headline_count: Any,
    headlines: list[dict[str, Any]],
    return_21d_pct: Any,
    recommendation_mean: Any,
    analyst_count: Any,
    mention_change_pct: Any,
    as_of: str | None = None,
) -> dict[str, Any]:
    """Blend the sources into one composite and explain every input.

    ``news_weighted_mean`` is preferred over ``news_mean`` when present, because
    Awareness weights it by model confidence and source quality.
    """
    count = int(_finite(headline_count) or 0)
    news_value = _finite(news_weighted_mean)
    news_source = "weighted_mean"
    if news_value is None:
        news_value = _finite(news_mean)
        news_source = "mean"
    values: dict[str, float | None] = {
        "news": _clip(news_value, -1.0, 1.0) if news_value is not None and count > 0 else None,
        "momentum": None,
        "analyst": None,
        "social": None,
    }
    ret = _finite(return_21d_pct)
    if ret is not None:
        values["momentum"] = _clip(ret / MOMENTUM_CLIP_PCT, -1.0, 1.0)
    rec = _finite(recommendation_mean)
    if rec is not None and 1.0 <= rec <= 5.0:
        values["analyst"] = _clip((3.0 - rec) / 2.0, -1.0, 1.0)
    mention = _finite(mention_change_pct)
    if mention is not None:
        values["social"] = _clip(mention / SOCIAL_CLIP_PCT, -1.0, 1.0)

    available = {key: value for key, value in values.items() if value is not None}
    base_total = sum(BASE_WEIGHTS[key] for key in available)
    components: list[dict[str, Any]] = []
    for key in BASE_WEIGHTS:
        value = values[key]
        effective = (BASE_WEIGHTS[key] / base_total) if (value is not None and base_total > 0) else None
        components.append({
            "key": key,
            "label": COMPONENT_LABELS[key],
            "value": None if value is None else round(value, 4),
            "base_weight": BASE_WEIGHTS[key],
            "effective_weight": None if effective is None else round(effective, 4),
            "source": _source_name(key, news_source, count),
            "reason": None if value is not None else _missing_reason(key, count),
        })

    coverage = base_total / sum(BASE_WEIGHTS.values())
    confidence = round(100.0 * _clip(count / CONFIDENCE_HEADLINES, 0.0, 1.0) * coverage, 1)
    tally, unscored = _headline_tally(headlines)
    base = {
        "headline_count": count,
        "min_headlines": MIN_HEADLINES,
        "components": components,
        "tally": tally,
        "unscored": unscored,
        "as_of": as_of,
        "weights_note": (
            "score = sum(effective_weight x value) over the components with a value; "
            "effective weights are the base weights renormalised over those components. "
            f"Confidence = min(1, headlines / {CONFIDENCE_HEADLINES}) x share of base weight present."
        ),
    }
    if count < MIN_HEADLINES:
        return {
            **base,
            "status": "insufficient_coverage",
            "score": None,
            "label": None,
            "confidence_pct": None,
            "reason": (
                f"Only {count} scored headline(s); at least {MIN_HEADLINES} are needed for a composite. "
                "Component values are shown without a blended score."
            ),
        }
    score = sum(
        (BASE_WEIGHTS[key] / base_total) * value
        for key, value in available.items()
    ) if base_total > 0 else None
    score_rounded = None if score is None else round(score, 4)
    return {
        **base,
        "status": "ok",
        "score": score_rounded,
        "label": _tone_label(score_rounded),
        "confidence_pct": confidence,
        "reason": None,
    }


def _source_name(key: str, news_source: str, count: int) -> str:
    if key == "news":
        return f"Awareness headlines ({news_source}, {count} items)"
    if key == "momentum":
        return "yfinance daily closes"
    if key == "analyst":
        return "yfinance recommendationMean"
    return "ApeWisdom mention change"


def _missing_reason(key: str, count: int) -> str:
    if key == "news":
        return "No scored headlines in the window" if count == 0 else "Headline mean not returned"
    if key == "momentum":
        return "Fewer than 22 daily closes returned"
    if key == "analyst":
        return "No analyst consensus returned for this ticker"
    return "Ticker is not on the ApeWisdom ranked list"
