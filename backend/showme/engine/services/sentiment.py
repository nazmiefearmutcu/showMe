"""Sentiment scoring service.

Tier 1: HuggingFace transformers (FinBERT or distilroberta finance)
Tier 2: VADER (lightweight, no GPU)
Tier 3: keyword heuristic ("rally", "surge", "plunge", ...)

Lazy-loaded. CPU-only OK; first call ~2-5s warmup.
"""

from __future__ import annotations

import time
from typing import Any

from showme.model_loading import serialized_model_load


_MODEL = None
_MODEL_KIND: str | None = None
_VADER = None
# HNT-17: when every tier fails we latch to the keyword heuristic — but
# only for _KEYWORD_TTL_SECONDS. A transient offline moment at first call
# used to pin the process to keyword scoring for its whole lifetime.
_KEYWORD_SINCE: float | None = None
_KEYWORD_TTL_SECONDS = 600.0


@serialized_model_load
def _load_model() -> tuple[Any, str]:
    global _MODEL, _MODEL_KIND, _KEYWORD_SINCE
    if _MODEL is not None:
        if (
            _MODEL_KIND == "keyword"
            and _KEYWORD_SINCE is not None
            and time.monotonic() - _KEYWORD_SINCE > _KEYWORD_TTL_SECONDS
        ):
            # TTL expired — retry the upper tiers instead of staying latched.
            _MODEL = None
            _MODEL_KIND = None
            _KEYWORD_SINCE = None
        else:
            return _MODEL, _MODEL_KIND  # type: ignore[return-value]
    try:
        from transformers import pipeline  # type: ignore
        # FinBERT (ProsusAI) is the gold standard for financial sentiment.
        _MODEL = pipeline("sentiment-analysis", model="ProsusAI/finbert",
                          tokenizer="ProsusAI/finbert", truncation=True, max_length=512)
        _MODEL_KIND = "finbert"
        return _MODEL, _MODEL_KIND
    except Exception:
        pass
    try:
        from transformers import pipeline  # type: ignore
        _MODEL = pipeline("sentiment-analysis", truncation=True, max_length=512)
        _MODEL_KIND = "default"
        return _MODEL, _MODEL_KIND
    except Exception:
        pass
    try:
        # nltk vader fallback
        from nltk.sentiment.vader import SentimentIntensityAnalyzer  # type: ignore
        global _VADER
        _VADER = _VADER or SentimentIntensityAnalyzer()
        _MODEL = _VADER
        _MODEL_KIND = "vader"
        return _MODEL, _MODEL_KIND
    except Exception:
        pass
    _MODEL = "keyword"
    _MODEL_KIND = "keyword"
    _KEYWORD_SINCE = time.monotonic()
    return _MODEL, _MODEL_KIND


_BULL = {"rally", "surge", "soar", "jump", "gain", "beat", "outperform",
         "upgrade", "raise", "bullish", "growth", "record", "strong", "tops"}
_BEAR = {"plunge", "drop", "slump", "fall", "miss", "underperform",
         "downgrade", "cut", "bearish", "decline", "loss", "warn", "weak"}


def _keyword_score(text: str) -> dict[str, float]:
    t = (text or "").lower()
    bull = sum(1 for w in _BULL if w in t)
    bear = sum(1 for w in _BEAR if w in t)
    total = bull + bear
    if total == 0:
        return {"label": "neutral", "score": 0.0}
    s = (bull - bear) / total
    label = "positive" if s > 0.1 else ("negative" if s < -0.1 else "neutral")
    return {"label": label, "score": float(s)}


def score_text(text: str) -> dict[str, Any]:
    if not text:
        return {"label": "neutral", "score": 0.0, "model": "empty"}
    model, kind = _load_model()
    try:
        if kind in ("finbert", "default"):
            r = model(text[:1500])[0]  # type: ignore[operator]
            label = r["label"].lower()
            sc = float(r["score"])
            sign = 1.0 if label in ("positive", "label_2", "bullish", "pos") else (
                -1.0 if label in ("negative", "label_0", "bearish", "neg") else 0.0
            )
            return {"label": label, "score": sign * sc, "model": kind}
        if kind == "vader":
            r = model.polarity_scores(text)  # type: ignore[union-attr]
            comp = r["compound"]
            return {"label": "positive" if comp > 0.05 else ("negative" if comp < -0.05 else "neutral"),
                    "score": float(comp), "model": "vader"}
    except Exception:
        pass
    return {**_keyword_score(text), "model": "keyword"}


def score_batch(texts: list[str]) -> list[dict[str, Any]]:
    return [score_text(t) for t in texts]


# Human-readable names of the scoring tiers above, keyed by the model kind that
# ``_load_model`` reports and by the ``model`` id prefix a provider attaches.
TIER_LABELS: dict[str, str] = {
    "finbert": "Tier 1 · FinBERT",
    "default": "Tier 1 · finance transformer",
    "vader": "Tier 2 · VADER",
    "keyword": "Tier 3 · keyword heuristic",
}


def scoring_tier(model: Any) -> str | None:
    """Name the scoring tier behind a headline's ``model`` id.

    Returns ``None`` when no model id was reported (a gap, not a tier), and also for
    the ``empty`` marker ``score_text`` writes when there was no text to score. A model
    id whose prefix is not one of the local tiers is named as the provider's own model
    so the reader can see it was not scored by this service.
    """
    if model is None:
        return None
    text = str(model).strip()
    if not text:
        return None
    kind = text.split(":", 1)[0].strip().lower()
    if kind == "empty":
        return None
    return TIER_LABELS.get(kind, f"Provider model ({kind})")
