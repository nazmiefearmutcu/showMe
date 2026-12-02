"""PMHL: prediction markets linked to headlines.

Matching, source-failure naming and the envelope are tested with the Polymarket and Manifold loaders
replaced by stubs, so the network is never touched.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.news import pmhl
from showme.engine.services import prediction_markets as pm


@pytest.fixture(autouse=True)
def _fresh_cache():
    pm.reset_cache()
    yield
    pm.reset_cache()


def _run(coro):
    return asyncio.run(coro)


def _market(question: str, *, source: str = "manifold", volume: float = 100.0) -> dict[str, Any]:
    return {
        "source": source,
        "market_id": question,
        "question": question,
        "url": None,
        "yes_probability": 0.4,
        "volume": volume,
        "liquidity": None,
        "end_date": None,
        "resolved": False,
        "currency": pm.MANIFOLD_CURRENCY if source == "manifold" else pm.POLY_CURRENCY,
        "history_token": None,
    }


def _stub_sources(monkeypatch: pytest.MonkeyPatch, *, poly: Any, manifold: Any) -> None:
    async def poly_rows():
        if isinstance(poly, Exception):
            raise poly
        return poly

    async def manifold_rows(_client):
        if isinstance(manifold, Exception):
            raise manifold
        return manifold

    monkeypatch.setattr(pm, "_polymarket_rows", poly_rows)
    monkeypatch.setattr(pm, "_manifold_rows", manifold_rows)


def test_pmhl_is_registered_with_a_one_line_description():
    fn = FunctionRegistry.get("PMHL")
    assert fn is not None
    assert "\n" not in fn.description and fn.description


def test_clean_headlines_drops_blanks_and_non_strings_and_caps_the_list():
    assert pm.clean_headlines(["  Fed cuts  ", "", 3, None, "ECB holds"]) == ["Fed cuts", "ECB holds"]
    assert pm.clean_headlines("not a list") == []
    many = [f"headline {i}" for i in range(pm.MAX_HEADLINES + 10)]
    assert len(pm.clean_headlines(many)) == pm.MAX_HEADLINES


def test_tokens_keep_distinctive_words_only():
    words = pm.tokens("Will the Fed cut rates in March?")
    assert {"fed", "cut", "rates", "march"} <= words
    assert "the" not in words and "in" not in words


def test_match_needs_two_shared_words_and_names_the_headline_it_matched():
    markets = [
        _market("Will Bitcoin reach 200k in 2027"),
        _market("Will Bitcoin fall below 10k"),
    ]
    headlines = ["Bitcoin reach record high today", "Oil prices steady"]
    matches = pm.match_headlines(markets, headlines)
    assert [m["question"] for m in matches] == ["Will Bitcoin reach 200k in 2027"]
    assert matches[0]["headline_index"] == 0
    assert matches[0]["headline"] == "Bitcoin reach record high today"
    assert matches[0]["matched_terms"] == ["bitcoin", "reach"]


def test_match_ranks_by_shared_words_then_volume_and_respects_the_limit():
    markets = [
        _market("Will the ECB cut rates in June", volume=10.0),
        _market("Will the ECB hike rates in June", volume=500.0),
    ]
    matches = pm.match_headlines(markets, ["ECB cut rates in June"], limit=1)
    assert len(matches) == 1
    assert matches[0]["match_score"] >= 2


def test_shape_polymarket_drops_closed_rows_and_non_objects():
    assert pm.shape_polymarket("nope") is None  # type: ignore[arg-type]
    assert pm.shape_polymarket({"question": "Q?", "closed": True}) is None


def test_both_sources_failing_is_provider_unavailable_and_names_each(monkeypatch: pytest.MonkeyPatch):
    _stub_sources(monkeypatch, poly=RuntimeError("gamma 503"), manifold=TimeoutError())
    out = _run(pm.linked_markets(["Bitcoin reach record"], with_history=False))
    assert out["status"] == "provider_unavailable"
    assert out["markets"] == []
    assert "polymarket: gamma 503" in out["reason"]
    assert {s["id"]: s["status"] for s in out["sources"]} == {"polymarket": "error", "manifold": "error"}


def test_sources_that_answer_with_no_open_markets_are_empty_not_an_outage(monkeypatch: pytest.MonkeyPatch):
    _stub_sources(monkeypatch, poly=[], manifold=[])
    out = _run(pm.linked_markets(["Bitcoin reach record"], with_history=False))
    assert out["status"] == "empty"
    assert out["reason"] is None


def test_one_failing_source_is_named_and_the_other_still_links(monkeypatch: pytest.MonkeyPatch):
    _stub_sources(
        monkeypatch,
        poly=RuntimeError("gamma down"),
        manifold=[_market("Will Bitcoin reach 200k in 2027")],
    )
    out = _run(pm.linked_markets(["Bitcoin reach record today"], with_history=False))
    assert out["status"] == "ok"
    assert [m["source"] for m in out["markets"]] == ["manifold"]
    by_id = {s["id"]: s for s in out["sources"]}
    assert by_id["polymarket"]["status"] == "error" and "gamma down" in by_id["polymarket"]["reason"]
    assert by_id["manifold"]["status"] == "ok"


def test_no_matching_market_gets_no_market_never_an_invented_one(monkeypatch: pytest.MonkeyPatch):
    _stub_sources(monkeypatch, poly=[], manifold=[_market("Will Bitcoin reach 200k in 2027")])
    out = _run(pm.linked_markets(["Oil prices steady"], with_history=False))
    assert out["status"] == "empty"
    assert out["markets"] == []


def test_handler_without_headlines_is_empty_and_calls_no_source(monkeypatch: pytest.MonkeyPatch):
    called: list[str] = []

    async def poly_rows():
        called.append("poly")
        return []

    monkeypatch.setattr(pm, "_polymarket_rows", poly_rows)
    res = _run(pmhl.PMHLFunction().execute(headlines=[]))
    assert res.data["status"] == "empty"
    assert res.data["markets"] == []
    assert called == []
    assert res.data["label"] == pmhl.LABEL


def test_handler_envelope_states_source_failures_as_warnings(monkeypatch: pytest.MonkeyPatch):
    _stub_sources(
        monkeypatch,
        poly=RuntimeError("gamma down"),
        manifold=[_market("Will Bitcoin reach 200k in 2027")],
    )

    async def no_network_history(market, _client):
        return {"points": [], "fetched_at": None, "source_label": None, "reason": "history stubbed in tests"}

    monkeypatch.setattr(pm, "history_for", no_network_history)
    res = _run(pmhl.PMHLFunction().execute(headlines=["Bitcoin reach record today"]))
    assert res.data["status"] == "ok"
    assert res.data["headline_count"] == 1
    assert res.data["min_shared_terms"] == pm.MIN_SHARED_TERMS
    assert res.sources == ["manifold"]
    assert any("polymarket unavailable" in w for w in res.warnings)
    assert res.metadata["live"] is True
