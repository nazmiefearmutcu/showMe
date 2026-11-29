"""PMHL prediction markets linked to headlines: matching, shaping, history and named source failures.

No network: Polymarket and Manifold are replaced by monkeypatched fetchers or httpx.MockTransport.
"""

from __future__ import annotations

import asyncio

import httpx
import pytest

import showme.manifest.seeds.pmhl_seed  # noqa: F401  (registers the manifest)
from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.alt import manifold_adapter
from showme.engine.functions.news.pmhl import PMHLFunction
from showme.engine.services import prediction_markets as pm
from showme.manifest.registry import REGISTRY


@pytest.fixture(autouse=True)
def _fresh_cache():
    pm.reset_cache()
    yield
    pm.reset_cache()


def _run(coro):
    return asyncio.run(coro)


def _poly_raw(question: str, *, yes: str = "0.62", closed: bool = False, end: str = "2099-01-01T00:00:00Z", token_ids: str = '["tok-yes","tok-no"]') -> dict:
    return {
        "id": "pm-" + question[:8].replace(" ", "-"),
        "question": question,
        "slug": question.lower().replace(" ", "-")[:40],
        "outcomes": '["Yes", "No"]',
        "outcomePrices": f'["{yes}", "{round(1 - float(yes), 4)}"]',
        "volume": "120000.5",
        "liquidity": "5000",
        "endDate": end,
        "active": True,
        "closed": closed,
        "clobTokenIds": token_ids,
        "umaResolutionStatus": "",
    }


def _manifold_row(question: str, *, prob: float = 0.4, outcome: str = "BINARY") -> dict:
    return {
        "id": "mf-" + str(abs(hash(question)) % 10000),
        "question": question,
        "slug": "q",
        "url": "https://manifold.markets/u/q",
        "outcomeType": outcome,
        "probability": prob,
        "volume": 900.0,
        "totalLiquidity": 300.0,
        "closeTime": 4102444800000,
        "isResolved": False,
    }


def test_pmhl_is_registered_and_manifest_names_both_sources():
    assert FunctionRegistry.get("PMHL") is PMHLFunction
    manifest = REGISTRY.get("PMHL")
    assert manifest.code == "PMHL"
    assert manifest.provider_chain.primary == "polymarket"
    assert "manifold" in manifest.provider_chain.fallbacks


def test_tokens_drop_stop_words_and_short_words():
    # Numbers are not distinctive words; "the", "says", "it", "will", "in" are stop words.
    assert pm.tokens("The Fed says it will cut rates in 2026") == {"fed", "cut", "rates"}


def test_clean_headlines_trims_caps_and_drops_non_strings():
    raw = ["  Oil jumps  ", "", 7, None, "x" * 500]
    out = pm.clean_headlines(raw)
    assert out[0] == "Oil jumps"
    assert len(out) == 2
    assert len(out[1]) == pm.MAX_HEADLINE_CHARS
    assert pm.clean_headlines("not a list") == []


def test_match_requires_two_shared_distinctive_words():
    markets = [
        {"question": "Will the Fed cut rates in March?", "volume": 10.0},
        {"question": "Will Bitcoin hit 200k?", "volume": 99.0},
    ]
    matches = pm.match_headlines(markets, ["Fed signals rates could fall", "Oil prices climb"])
    assert [m["question"] for m in matches] == ["Will the Fed cut rates in March?"]
    # "Will the Fed cut rates in March?" shares only "fed" and "rates" with "Fed signals rates could fall".
    assert matches[0]["matched_terms"] == ["fed", "rates"]
    assert matches[0]["headline_index"] == 0


def test_one_shared_word_never_links():
    markets = [{"question": "Will oil pass 100 dollars?", "volume": 1.0}]
    assert pm.match_headlines(markets, ["Oil tankers held at port"]) == []


def test_each_market_keeps_its_best_headline_and_ranks_by_score_then_volume():
    markets = [
        {"question": "Ukraine ceasefire agreed by June", "volume": 5.0},
        {"question": "Fed rate cut in March", "volume": 500.0},
    ]
    headlines = ["Ukraine talks continue", "Ukraine ceasefire agreed by June report", "Fed rate cut odds rise"]
    matches = pm.match_headlines(markets, headlines)
    assert matches[0]["question"] == "Ukraine ceasefire agreed by June"
    assert matches[0]["headline_index"] == 1
    assert matches[0]["match_score"] >= 3


def test_shape_polymarket_reuses_poly_numbers_and_keeps_token_for_history():
    shaped = pm.shape_polymarket(_poly_raw("Will the Fed cut rates?", yes="0.62"))
    assert shaped is not None
    assert shaped["source"] == "polymarket"
    assert shaped["yes_probability"] == pytest.approx(0.62)
    assert shaped["currency"] == pm.POLY_CURRENCY
    assert shaped["history_token"] == "tok-yes"
    assert shaped["url"].startswith("https://polymarket.com/event/")


def test_closed_and_past_polymarket_markets_are_not_listed():
    assert pm.shape_polymarket(_poly_raw("Closed one?", closed=True)) is None
    assert pm.shape_polymarket(_poly_raw("Past one?", end="2001-01-01T00:00:00Z")) is None


def test_manifold_binary_markets_only_and_labelled_play_money():
    shaped = manifold_adapter.shape_market(_manifold_row("Will it rain in Rome?", prob=0.4))
    assert shaped is not None
    assert shaped["yes_probability"] == pytest.approx(0.4)
    assert shaped["currency"] == "M$ (play money)"
    assert manifold_adapter.shape_market(_manifold_row("Multi?", outcome="MULTIPLE_CHOICE")) is None


def test_manifold_fetch_uses_only_binary_open_markets_through_the_client():
    payload = [
        _manifold_row("Binary one?", prob=0.3),
        _manifold_row("Multi two?", outcome="MULTIPLE_CHOICE"),
    ]

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.params["filter"] == "open"
        assert request.url.params["contractType"] == "BINARY"
        return httpx.Response(200, json=payload)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    rows = _run(manifold_adapter.fetch_open_markets(client))
    assert [r["question"] for r in rows] == ["Binary one?"]


def test_manifold_history_is_probability_after_each_bet_oldest_first():
    bets = [
        {"createdTime": 2000, "probAfter": 0.5},
        {"createdTime": 1000, "probAfter": 0.4},
        {"createdTime": 3000, "probAfter": None},
    ]

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=bets)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    points = _run(manifold_adapter.fetch_probability_history(client, "abc"))
    assert points == [{"t": 1000, "p": 0.4}, {"t": 2000, "p": 0.5}]


def test_downsample_keeps_the_newest_point():
    pts = [{"t": i, "p": 0.5} for i in range(500)]
    out = pm._downsample(pts)
    assert len(out) == pm.HISTORY_POINTS
    assert out[-1] is pts[-1]


def _fake_sources(monkeypatch, poly_rows=None, poly_error=None, manifold_rows=None, manifold_error=None):
    async def fake_poly():
        if poly_error:
            raise RuntimeError(poly_error)
        return poly_rows or []

    async def fake_manifold(client):
        if manifold_error:
            raise RuntimeError(manifold_error)
        return manifold_rows or []

    monkeypatch.setattr(pm, "_polymarket_rows", fake_poly)
    monkeypatch.setattr(pm, "_manifold_rows", fake_manifold)


def test_execute_links_headlines_and_attaches_history(monkeypatch):
    _fake_sources(
        monkeypatch,
        poly_rows=[_poly_raw("Will the Fed cut rates in March?", yes="0.62")],
        manifold_rows=[shape for shape in [manifold_adapter.shape_market(_manifold_row("Fed hikes rates again?", prob=0.1))] if shape],
    )

    async def fake_poly_history(client, token):
        assert token == "tok-yes"
        return [{"t": 1700000000 * 1000 + i * 60000, "p": 0.5 + i / 1000} for i in range(10)]

    async def fake_manifold_history(client, market_id, timeout=8.0):
        return []

    monkeypatch.setattr(pm, "_polymarket_history", fake_poly_history)
    monkeypatch.setattr(manifold_adapter, "fetch_probability_history", fake_manifold_history)

    result = _run(PMHLFunction().execute(headlines=["Fed signals rate cut in March", "Oil slides"]))
    data = result.data
    assert data["status"] == "ok"
    assert data["label"].startswith("Market-implied odds")
    names = [m["question"] for m in data["markets"]]
    assert "Will the Fed cut rates in March?" in names
    poly_row = next(m for m in data["markets"] if m["source"] == "polymarket")
    assert poly_row["history"]["points"][0]["t"].startswith("20")
    assert poly_row["history"]["fetched_at"]
    assert poly_row["history"]["reason"] is None
    assert "history_token" not in poly_row
    assert result.metadata["live"] is True
    assert "polymarket" in result.sources and "manifold" in result.sources


def test_a_failed_source_is_named_and_the_other_still_answers(monkeypatch):
    _fake_sources(monkeypatch, poly_error="gamma timeout", manifold_rows=[shape for shape in [manifold_adapter.shape_market(_manifold_row("Fed cut odds in March?", prob=0.3))] if shape])

    async def no_history(market, client):  # not reached for a failed source
        return {"points": [], "fetched_at": None, "source_label": None, "reason": "stub"}

    monkeypatch.setattr(pm, "history_for", no_history)
    result = _run(PMHLFunction().execute(headlines=["Fed cut odds rise in March"]))
    assert result.data["status"] == "ok"
    failed = next(s for s in result.data["sources"] if s["id"] == "polymarket")
    assert failed["status"] == "error"
    assert "gamma timeout" in failed["reason"]
    assert any("polymarket unavailable" in w for w in result.warnings)


def test_both_sources_failing_is_provider_unavailable_not_an_empty_ok(monkeypatch):
    _fake_sources(monkeypatch, poly_error="down", manifold_error="also down")
    result = _run(PMHLFunction().execute(headlines=["Fed cut odds"]))
    assert result.data["status"] == "provider_unavailable"
    assert "down" in result.data["reason"]
    assert result.data["markets"] == []
    assert result.metadata["live"] is False


def test_no_headlines_is_an_empty_state_with_a_reason(monkeypatch):
    result = _run(PMHLFunction().execute(headlines=[]))
    assert result.data["status"] == "empty"
    assert "No headlines" in result.data["reason"]


def test_history_failure_is_a_null_history_with_a_reason(monkeypatch):
    _fake_sources(monkeypatch, manifold_rows=[shape for shape in [manifold_adapter.shape_market(_manifold_row("Fed cut odds in March?"))] if shape])

    async def broken(client, market_id, timeout=8.0):
        raise httpx.ConnectError("no route")

    monkeypatch.setattr(manifold_adapter, "fetch_probability_history", broken)
    result = _run(PMHLFunction().execute(headlines=["Fed cut odds rise in March"]))
    market = result.data["markets"][0]
    assert market["history"]["points"] == []
    assert "history unavailable" in market["history"]["reason"]


def test_pool_is_cached_between_calls(monkeypatch):
    calls = {"n": 0}

    async def counting_poly():
        calls["n"] += 1
        return [_poly_raw("Will the Fed cut rates?")]

    async def fake_manifold(client):
        return []

    monkeypatch.setattr(pm, "_polymarket_rows", counting_poly)
    monkeypatch.setattr(pm, "_manifold_rows", fake_manifold)
    _run(pm.load_pool())
    _run(pm.load_pool())
    assert calls["n"] == 1


def test_sources_that_answer_with_no_open_markets_are_empty_not_an_outage(monkeypatch):
    _fake_sources(monkeypatch, poly_error=None, manifold_rows=[])
    result = _run(PMHLFunction().execute(headlines=["Fed cut odds"]))
    assert result.data["status"] == "empty"
    assert result.data["reason"] is None
    assert result.data["markets"] == []
    assert all(s["status"] == "ok" for s in result.data["sources"])


def test_each_match_carries_the_headline_text_it_was_matched_to():
    markets = [{"source": "manifold", "market_id": "m1", "question": "Will the Fed cut rates in March?",
                "volume": 10.0}]
    matches = pm.match_headlines(markets, ["Quiet day in markets", "Fed signals rate cut in March"])
    assert matches[0]["headline_index"] == 1
    assert matches[0]["headline"] == "Fed signals rate cut in March"
