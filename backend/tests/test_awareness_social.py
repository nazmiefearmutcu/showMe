"""Awareness social reader: polarity rules, provenance and fail-closed behaviour.

Fakes only; no network. The Awareness client is replaced by a stub.
"""

from __future__ import annotations

from typing import Any

import asyncio

import pytest

from showme.engine.data_sources.awareness.client import AwarenessResponse, AwarenessUnavailable
from showme.engine.services import awareness_social as aws


@pytest.fixture(autouse=True)
def _reset_cache():
    aws._cache.update(expires=0.0, data=None, error=None)
    yield
    aws._cache.update(expires=0.0, data=None, error=None)


class _FakeClient:
    def __init__(self, data: Any = None, error: Exception | None = None) -> None:
        self._data = data
        self._error = error
        self.calls: list[str] = []

    async def get(self, path: str, params: dict | None = None) -> AwarenessResponse:
        self.calls.append(path)
        if self._error is not None:
            raise self._error
        return AwarenessResponse(data=self._data, meta={}, url="fake", elapsed_ms=1)


def _install(monkeypatch: pytest.MonkeyPatch, client: _FakeClient) -> None:
    monkeypatch.setattr(aws, "get_awareness_client", lambda: client)


def _entry(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "symbol": "AAPL",
        "wsb": {"comments": 30, "sentiment": 0.2, "score": 150},
        "stocktwits": {"bull_share": 0.7, "messages": 40},
        "apewisdom": {"rank": 3, "mentions": 120, "change_24h": 12.5},
        "as_of": "2026-11-29T10:00:00+00:00",
    }
    base.update(overrides)
    return base


def test_polarity_is_mean_of_provider_values_with_provenance() -> None:
    chip = aws.build_social_chip("AAPL", {"kind": "symbols", "entry": _entry()})
    assert chip["bullish_score"] == pytest.approx(0.3)  # mean(0.4 from stocktwits, 0.2 from wsb)
    assert chip["mood"] == "bullish"
    assert chip["polarity_from"] == ["wsb", "stocktwits"]
    assert chip["source"] == "awareness"
    assert chip["providers"]["apewisdom"] == {"rank": 3, "mentions": 120, "change_24h": 12.5, "change_24h_source": "provider"}
    assert chip["distributions"]["sentiment_pct"] == {"bullish": 70.0, "bearish": 30.0}
    assert chip["as_of"] == "2026-11-29T10:00:00+00:00"
    assert chip["warning"] is None


def test_rank_or_mentions_never_become_a_polarity() -> None:
    entry = {"symbol": "NVDA", "apewisdom": {"rank": 1, "mentions": 900, "change_24h": 50.0}}
    chip = aws.build_social_chip("NVDA", {"kind": "symbols", "entry": entry})
    assert chip["bullish_score"] is None
    assert chip["mood"] == "unavailable"
    assert chip["mentions"] == 900
    assert chip["providers"]["apewisdom"]["mentions"] == 900
    assert "mention data only" in chip["warning"]


def test_rank_row_fallback_has_no_polarity(monkeypatch: pytest.MonkeyPatch) -> None:
    data = {"stocks": [{"ticker": "nvda", "rank": 5, "mentions": 300, "mention_change_pct": -4.0}]}
    match = aws.find_symbol_entry(data, "NVDA")
    assert match is not None and match["kind"] == "apewisdom_rank"
    chip = aws.build_social_chip("NVDA", match)
    assert chip["bullish_score"] is None
    assert chip["mentions"] == 300
    assert chip["rank"] == 5
    assert chip["providers"]["apewisdom"]["change_24h"] == -4.0


def test_symbols_array_is_preferred_over_rank_rows() -> None:
    data = {
        "stocks": [{"ticker": "AAPL", "rank": 9, "mentions": 10}],
        "symbols": [{"symbol": "AAPL", "apewisdom": {"rank": 2, "mentions": 500}}],
    }
    match = aws.find_symbol_entry(data, "aapl")
    assert match is not None and match["kind"] == "symbols"
    assert match["entry"]["apewisdom"]["rank"] == 2


def test_missing_symbol_returns_none() -> None:
    assert aws.find_symbol_entry({"stocks": [], "symbols": []}, "AAPL") is None
    assert aws.find_symbol_entry(None, "AAPL") is None


def test_small_stocktwits_sample_gives_no_verdict() -> None:
    entry = _entry(wsb={"comments": 0, "sentiment": None}, stocktwits={"bull_share": 1.0, "messages": 3})
    chip = aws.build_social_chip("AAPL", {"kind": "symbols", "entry": entry})
    assert chip["bullish_score"] is None
    assert chip["mood"] == "unavailable"


def test_out_of_range_or_non_numeric_values_are_ignored() -> None:
    entry = _entry(
        wsb={"comments": 30, "sentiment": "bullish"},
        stocktwits={"bull_share": 1.7, "messages": 40},
    )
    chip = aws.build_social_chip("AAPL", {"kind": "symbols", "entry": entry})
    assert chip["bullish_score"] is None
    assert chip["polarity_from"] == []


def test_bool_and_nan_are_not_numbers() -> None:
    entry = _entry(stocktwits={"bull_share": True, "messages": 40}, wsb={"comments": 30, "sentiment": float("nan")})
    chip = aws.build_social_chip("AAPL", {"kind": "symbols", "entry": entry})
    assert chip["bullish_score"] is None


def test_confidence_scales_with_sample_and_is_zero_without_polarity() -> None:
    chip = aws.build_social_chip("AAPL", {"kind": "symbols", "entry": _entry()})
    assert chip["confidence"] == 1.0  # 70 labelled-sample units, capped at full confidence
    none_chip = aws.build_social_chip("AAPL", None)
    assert none_chip["confidence"] == 0.0


def test_social_chip_reads_awareness_once_and_caches(monkeypatch: pytest.MonkeyPatch) -> None:
    asyncio.run(_social_chip_reads_awareness_once_and_caches(monkeypatch))


async def _social_chip_reads_awareness_once_and_caches(monkeypatch: pytest.MonkeyPatch) -> None:
    client = _FakeClient(data={"symbols": [{"symbol": "AAPL", **_entry()}]})
    _install(monkeypatch, client)
    first = await aws.social_chip("AAPL")
    second = await aws.social_chip("AAPL")
    assert first["bullish_score"] == second["bullish_score"] == pytest.approx(0.3)
    assert client.calls == [aws.SOCIAL_PATH]


def test_awareness_outage_is_reported_not_filled(monkeypatch: pytest.MonkeyPatch) -> None:
    asyncio.run(_awareness_outage_is_reported_not_filled(monkeypatch))


async def _awareness_outage_is_reported_not_filled(monkeypatch: pytest.MonkeyPatch) -> None:
    _install(monkeypatch, _FakeClient(error=AwarenessUnavailable("awareness down")))
    chip = await aws.social_chip("AAPL")
    assert chip["ok"] is False
    assert chip["mood"] == "unavailable"
    assert chip["bullish_score"] is None
    assert "awareness down" in chip["error"]


def test_unexpected_payload_shape_is_unavailable(monkeypatch: pytest.MonkeyPatch) -> None:
    asyncio.run(_unexpected_payload_shape_is_unavailable(monkeypatch))


async def _unexpected_payload_shape_is_unavailable(monkeypatch: pytest.MonkeyPatch) -> None:
    _install(monkeypatch, _FakeClient(data=["not", "an", "object"]))
    chip = await aws.social_chip("AAPL")
    assert chip["ok"] is False
