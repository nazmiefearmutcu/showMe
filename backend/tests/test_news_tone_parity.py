"""Parity of the news tone rule between the NSIG trending board and the feed summary.

The same golden fixture (backend/tests/fixtures/news_tone_parity.json) is checked here
against nsig._trending and in ui/src/functions/awareness/feed-tone-parity.test.ts against the
feed-model aggregator. Both must reproduce the expected mentions and mean tone, so a ticker
reads the same number on the NSIG board and in the feed panel. No network is used.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from showme.engine.functions.news import nsig as nsig_module

FIXTURE = Path(__file__).parent / "fixtures" / "news_tone_parity.json"


def _load() -> dict[str, Any]:
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


def test_fixture_is_present_and_names_three_tickers() -> None:
    data = _load()
    assert set(data["expected_tickers"]) == {"AAPL", "MSFT", "NVDA"}
    assert len(data["rows"]) == 5


def test_nsig_trending_reproduces_the_shared_tone_rule() -> None:
    data = _load()
    window = [(dict(row), 0.0) for row in data["rows"]]
    board = {row["symbol"]: row for row in nsig_module._trending(window, [])}
    for symbol, expected in data["expected_tickers"].items():
        assert symbol in board, symbol
        assert board[symbol]["mentions"] == expected["mentions"], symbol
        if expected["mean_tone"] is None:
            assert board[symbol]["mean_tone"] is None, symbol
        else:
            assert board[symbol]["mean_tone"] == pytest.approx(expected["mean_tone"], abs=1e-3), symbol


def test_neutral_label_is_zero_tone_and_missing_score_is_a_gap() -> None:
    assert nsig_module._signed_tone({"sentiment": "neutral", "sentiment_score": 0.12}) == 0.0
    assert nsig_module._signed_tone({"sentiment": "positive", "sentiment_score": None}) is None
    assert nsig_module._signed_tone({"sentiment": "mixed", "sentiment_score": 0.4}) is None
