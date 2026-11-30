"""Sentiment composite: an unlabelled headline is unscored, never a neutral tone."""

from __future__ import annotations

from showme.engine.functions.equity.sentiment_composite import compose_sentiment
from showme.engine.functions.equity.sentiment_composite import headline_row


def _compose(headlines: list[dict]) -> dict:
    return compose_sentiment(
        news_mean=0.2,
        news_weighted_mean=None,
        headline_count=len(headlines),
        headlines=headlines,
        return_21d_pct=None,
        recommendation_mean=None,
        analyst_count=None,
        mention_change_pct=None,
        as_of="2026-11-30T00:00:00+00:00",
    )


def test_unlabelled_headlines_are_counted_apart_from_neutral() -> None:
    out = _compose([
        {"sentiment": "positive"},
        {"sentiment": None},
        {"sentiment": ""},
        {"sentiment": "neutral"},
    ])
    assert out["tally"] == {"bullish": 1, "neutral": 1, "bearish": 0}
    assert out["unscored"] == 2


def test_a_fully_labelled_set_reports_zero_unscored() -> None:
    out = _compose([{"sentiment": "negative"}, {"sentiment": "positive"}])
    assert out["unscored"] == 0
    assert out["tally"]["bearish"] == 1


def test_headline_row_keeps_a_missing_tier_as_none() -> None:
    row = headline_row({"id": "h", "title": "x", "sentiment": None})
    assert row["scoring_tier"] is None
    assert row["sentiment"] is None
