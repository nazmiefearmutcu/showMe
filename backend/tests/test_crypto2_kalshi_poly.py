"""POLY exchange switch (Kalshi) and POLYD related markets and comments.

All network calls are replaced by in-test fakes. No test touches the network.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionDeps
from showme.engine.data_sources.alt import kalshi_adapter as kalshi
from showme.engine.data_sources.alt import polymarket_detail as pd
from showme.engine.functions.misc import poly as poly_mod
from showme.engine.functions.misc import poly_detail as polyd_mod
from showme.providers import _http


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


class _FakeClient:
    """Stand-in for httpx.AsyncClient; never used for real requests."""


@pytest.fixture
def fake_client(monkeypatch: pytest.MonkeyPatch) -> _FakeClient:
    client = _FakeClient()

    async def _get_client() -> _FakeClient:
        return client

    monkeypatch.setattr(_http, "get_client", _get_client)
    return client


# ── Kalshi normalisation ────────────────────────────────────────────────────

def test_kalshi_dollar_quotes_mid_and_derived_no() -> None:
    row = kalshi.normalize_market({
        "ticker": "KXFED-25DEC-T4.25",
        "event_ticker": "KXFED-25DEC",
        "title": "Fed funds above 4.25% in December?",
        "yes_bid_dollars": "0.4000",
        "yes_ask_dollars": "0.4400",
        "last_price_dollars": "0.4200",
        "liquidity_dollars": "12500.50",
        "volume": 900,
        "close_time": "2025-12-17T19:00:00Z",
        "status": "active",
    })
    assert row is not None
    assert row["slug"] == "KXFED-25DEC-T4.25"
    assert row["yes_price"] == pytest.approx(0.42)
    assert row["price_basis"] == "mid"
    # No NO quote: the NO price is derived from YES and labelled as such.
    assert row["no_price"] == pytest.approx(0.58)
    assert row["no_price_basis"] == "derived_from_yes"
    assert row["liquidity"] == pytest.approx(12500.5)
    assert row["url"] == "https://kalshi.com/markets/KXFED-25DEC"


def test_kalshi_legacy_cents_are_divided_by_100() -> None:
    row = kalshi.normalize_market({"ticker": "T1", "yes_bid": 30, "yes_ask": 40, "no_bid": 60, "no_ask": 70})
    assert row is not None
    assert row["yes_price"] == pytest.approx(0.35)
    assert row["no_price"] == pytest.approx(0.65)
    assert row["no_price_basis"] == "mid"


def test_kalshi_missing_prices_stay_gaps_never_zero() -> None:
    row = kalshi.normalize_market({"ticker": "EMPTY", "title": "No quotes yet"})
    assert row is not None
    assert row["yes_price"] is None
    assert row["no_price"] is None
    assert row["liquidity"] is None
    assert row["volume"] is None


def test_kalshi_one_sided_book_is_not_a_mid() -> None:
    row = kalshi.normalize_market({"ticker": "ONESIDE", "yes_bid_dollars": "0.10", "yes_ask_dollars": "0"})
    assert row is not None
    # An ask of zero means no offer: the mid would be fabricated, so the last trade (absent) is used.
    assert row["yes_price"] is None


def test_kalshi_parse_markets_skips_rows_without_ticker() -> None:
    rows = kalshi.parse_markets({"markets": [{"title": "no ticker"}, {"ticker": "OK", "yes_bid_dollars": "0.5",
                                                                    "yes_ask_dollars": "0.6"}]})
    assert [r["slug"] for r in rows] == ["OK"]
    assert kalshi.parse_markets({"markets": "not-a-list"}) == []
    assert kalshi.parse_markets(None) == []


def test_kalshi_status_mapping() -> None:
    assert kalshi.STATUS_QUERY == {"open": "open", "closed": "closed", "resolved": "settled", "all": None}


# ── POLY on Kalshi ──────────────────────────────────────────────────────────

def _kalshi_markets() -> list[dict[str, Any]]:
    return [
        kalshi.normalize_market({
            "ticker": "KX-A", "title": "Will it rain in Paris?", "yes_bid_dollars": "0.30",
            "yes_ask_dollars": "0.34", "liquidity_dollars": "5000", "close_time": "2026-01-01T00:00:00Z",
            "status": "active",
        }),
        kalshi.normalize_market({
            "ticker": "KX-B", "title": "Will the Fed cut rates?", "yes_bid_dollars": "0.60",
            "yes_ask_dollars": "0.62", "liquidity_dollars": "90000", "status": "active",
        }),
    ]


def test_poly_kalshi_returns_rows_with_source_and_sorted_by_liquidity(
    monkeypatch: pytest.MonkeyPatch, fake_client: _FakeClient
) -> None:
    seen: dict[str, Any] = {}

    async def _fetch(client: Any, *, status: str | None, limit: int = 200) -> list[dict[str, Any]]:
        seen["status"] = status
        return _kalshi_markets()

    monkeypatch.setattr(kalshi, "fetch_markets", _fetch)
    fn = poly_mod.POLYFunction(FunctionDeps())
    result = _run(fn.execute(exchange="kalshi", status="open", min_liquidity_usd=0))

    assert seen["status"] == "open"
    data = result.data
    assert data["exchange"] == "kalshi"
    assert data["status"] == "ok"
    assert data["data_mode"] == "delayed_reference"
    assert result.sources == ["kalshi"]
    # Highest liquidity first.
    assert [m["slug"] for m in data["markets"]] == ["KX-B", "KX-A"]
    yes_rows = [r for r in data["rows"] if r["outcome"] == "YES"]
    assert all(r["source"] == "kalshi_trade_api" for r in data["rows"])
    assert yes_rows[0]["implied_prob"] == pytest.approx(yes_rows[0]["price"] * 100.0)
    assert data["field_dictionary"]["volume"].lower().startswith("contracts")


def test_poly_kalshi_status_all_sends_no_filter(monkeypatch: pytest.MonkeyPatch, fake_client: _FakeClient) -> None:
    seen: dict[str, Any] = {}

    async def _fetch(client: Any, *, status: str | None, limit: int = 200) -> list[dict[str, Any]]:
        seen["status"] = status
        return []

    monkeypatch.setattr(kalshi, "fetch_markets", _fetch)
    result = _run(poly_mod.POLYFunction(FunctionDeps()).execute(exchange="kalshi", status="all"))
    assert seen["status"] is None
    assert result.data["status"] == "empty"
    assert result.data["rows"] == []


def test_poly_kalshi_topic_is_a_client_side_filter_with_a_warning(
    monkeypatch: pytest.MonkeyPatch, fake_client: _FakeClient
) -> None:
    async def _fetch(client: Any, *, status: str | None, limit: int = 200) -> list[dict[str, Any]]:
        return _kalshi_markets()

    monkeypatch.setattr(kalshi, "fetch_markets", _fetch)
    result = _run(poly_mod.POLYFunction(FunctionDeps()).execute(exchange="kalshi", status="open", query="rain"))
    assert [m["slug"] for m in result.data["markets"]] == ["KX-A"]
    assert any("no text search" in w for w in result.warnings)


def test_poly_kalshi_outage_is_explicit_and_fabricates_nothing(
    monkeypatch: pytest.MonkeyPatch, fake_client: _FakeClient
) -> None:
    async def _fetch(client: Any, *, status: str | None, limit: int = 200) -> list[dict[str, Any]]:
        raise ConnectionError("network down")

    monkeypatch.setattr(kalshi, "fetch_markets", _fetch)
    result = _run(poly_mod.POLYFunction(FunctionDeps()).execute(exchange="kalshi", status="open"))
    assert result.data["status"] == "provider_unavailable"
    assert result.data["data_mode"] == "not_configured"
    assert result.data["rows"] == []
    assert "network down" in result.data["reason"]


def test_poly_unknown_exchange_falls_back_to_polymarket(monkeypatch: pytest.MonkeyPatch) -> None:
    called: dict[str, bool] = {"kalshi": False}

    async def _kalshi(*args: Any, **kwargs: Any) -> Any:
        called["kalshi"] = True
        return poly_mod.FunctionResult(code="POLY", instrument=None, data={})

    monkeypatch.setattr(poly_mod, "_execute_kalshi", _kalshi)

    class _Adapter:
        async def search(self, *args: Any, **kwargs: Any) -> list[dict[str, Any]]:
            return []

    fn = poly_mod.POLYFunction(FunctionDeps(polymarket=_Adapter()))
    result = _run(fn.execute(exchange="bogus", status="open"))
    assert called["kalshi"] is False
    assert result.data["exchange"] == "polymarket"


# ── POLYD related markets and comments ──────────────────────────────────────

def test_parse_related_excludes_self_and_gaps_missing_prices() -> None:
    event = {
        "id": 7,
        "title": "Fed decision",
        "markets": [
            {"slug": "fed-hold", "question": "Hold?", "outcomePrices": '["0.7","0.3"]', "volume": "100"},
            {"slug": "fed-cut", "question": "Cut?", "outcomePrices": "[]", "volume": None},
            {"question": "no slug"},
        ],
    }
    rows = pd.parse_related(event, "fed-hold")
    assert [r["slug"] for r in rows] == ["fed-cut"]
    assert rows[0]["yes_price"] is None
    assert rows[0]["implied_prob"] is None
    assert rows[0]["volume"] is None


def test_parse_comments_is_plain_text_with_shortened_author() -> None:
    payload = [
        {
            "id": 1,
            "body": "Bullish <img src=x onerror=alert(1)>\x07 on this",
            "createdAt": "2026-01-02T10:00:00Z",
            "profile": {"pseudonym": "trader_one"},
            "reactionCount": 4,
        },
        {"id": 2, "body": "   ", "createdAt": "2026-01-02T10:01:00Z"},
        {"id": 3, "body": "wallet only", "userAddress": "0x1234567890abcdef1234567890abcdef12345678"},
    ]
    rows = pd.parse_comments(payload)
    assert len(rows) == 2
    assert rows[0]["author"] == "trader_one"
    assert rows[0]["likes"] == 4.0
    assert "\x07" not in rows[0]["body"]
    assert rows[0]["body"].startswith("Bullish <img")  # kept as text; rendered escaped by the UI
    assert rows[1]["author"] == "0x1234…5678"
    assert rows[1]["likes"] is None


def test_parse_comments_caps_length_and_accepts_wrapped_payload() -> None:
    long_body = "x" * 1000
    rows = pd.parse_comments({"data": [{"id": 9, "body": long_body}]})
    assert len(rows) == 1
    assert len(rows[0]["body"]) == 600
    assert rows[0]["body"].endswith("…")


def test_polyd_related_section_uses_the_event_of_the_market(monkeypatch: pytest.MonkeyPatch, fake_client: _FakeClient) -> None:
    async def _market(client: Any, slug: str) -> dict[str, Any]:
        return {"slug": slug, "question": "Hold?", "conditionId": "0xc", "events": [{"id": 77}]}

    async def _event(client: Any, event_id: str) -> dict[str, Any]:
        return {"id": event_id, "title": "Fed", "markets": [
            {"slug": "hold", "question": "Hold?"},
            {"slug": "cut", "question": "Cut?", "outcomePrices": '["0.2","0.8"]'},
        ]}

    monkeypatch.setattr(pd, "fetch_market", _market)
    monkeypatch.setattr(pd, "fetch_event", _event)
    result = _run(polyd_mod.POLYDFunction(FunctionDeps()).execute(slug="hold", section="related"))
    assert result.data["status"] == "ok"
    assert result.data["event"] == {"id": "77", "title": "Fed"}
    assert [r["slug"] for r in result.data["related"]] == ["cut"]
    assert result.data["data_mode"] == "delayed_reference"


def test_polyd_comments_without_event_is_unavailable_not_an_error(
    monkeypatch: pytest.MonkeyPatch, fake_client: _FakeClient
) -> None:
    async def _market(client: Any, slug: str) -> dict[str, Any]:
        return {"slug": slug, "question": "Standalone?", "events": []}

    monkeypatch.setattr(pd, "fetch_market", _market)
    result = _run(polyd_mod.POLYDFunction(FunctionDeps()).execute(slug="standalone", section="comments"))
    assert result.data["status"] == "unavailable"
    assert "not grouped under an event" in result.data["reason"]


def test_polyd_comments_section_lists_plain_text(monkeypatch: pytest.MonkeyPatch, fake_client: _FakeClient) -> None:
    async def _market(client: Any, slug: str) -> dict[str, Any]:
        return {"slug": slug, "events": [{"id": "5"}]}

    async def _comments(client: Any, event_id: str, limit: int = 20) -> list[dict[str, Any]]:
        assert event_id == "5"
        return pd.parse_comments([{"id": 1, "body": "hello"}])

    monkeypatch.setattr(pd, "fetch_market", _market)
    monkeypatch.setattr(pd, "fetch_comments", _comments)
    result = _run(polyd_mod.POLYDFunction(FunctionDeps()).execute(slug="m", section="comments"))
    assert result.data["status"] == "ok"
    assert result.data["comments"][0]["body"] == "hello"


def test_polyd_section_tuple_includes_new_sections() -> None:
    assert "related" in polyd_mod.SECTIONS
    assert "comments" in polyd_mod.SECTIONS


def test_poly_kalshi_discloses_markets_hidden_by_the_liquidity_floor(
    monkeypatch: pytest.MonkeyPatch, fake_client: _FakeClient
) -> None:
    async def _fetch(client: Any, *, status: str | None, limit: int = 200) -> list[dict[str, Any]]:
        return _kalshi_markets()

    monkeypatch.setattr(kalshi, "fetch_markets", _fetch)
    result = _run(poly_mod.POLYFunction(FunctionDeps()).execute(
        exchange="kalshi", status="open", min_liquidity_usd=10_000,
    ))
    # KX-A has 5000 liquidity, below the 10000 floor: hidden and counted, never silently dropped.
    assert result.data["liquidity_floor_removed"] == 1
    assert [m["slug"] for m in result.data["markets"]] == ["KX-B"]
    assert result.data["min_liquidity_usd"] == 10_000
