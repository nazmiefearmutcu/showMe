"""NSIG news signals on the awareness news service (no network).

Covers registration, trending mentions with the previous-window change, the spike
warm-up gate and a real spike, cross-story signals, the geography share, prediction
markets through a stubbed POLY call, and the unavailable and empty states.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry, FunctionResult
from showme.engine.data_sources.awareness import AwarenessClient
from showme.engine.functions.misc import poly as poly_module
from showme.engine.functions.news import nsig as nsig_module
from showme.engine.functions.news.nsig import NewsSignalsFunction

OK_PROVIDERS = [{"provider": "news.gnews", "status": "ok", "last_ok_at": None, "last_error": None, "items_last_ok": 5}]


def _ts(hours_ago: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(hours=hours_ago)).isoformat()


def _row(
    item_id: str,
    *,
    hours_ago: float = 1.0,
    symbols: list[str] | None = None,
    sentiment: str = "positive",
    score: float = 0.6,
    topics: list[str] | None = None,
    countries: list[str] | None = None,
    story_size: int = 1,
    published: str | None = None,
) -> dict[str, Any]:
    return {
        "id": item_id,
        "title": f"Headline {item_id}",
        "url": f"https://news.example/{item_id}",
        "publisher_id": "reuters",
        "publisher_name": "Reuters",
        "publisher_tier": 1,
        "published_at": published or _ts(hours_ago),
        "symbols": symbols or [],
        "topics": topics or [],
        "countries": countries or [],
        "sentiment": {"label": sentiment, "score": score, "confidence": 0.9, "model": "finbert"},
        "importance": 60.0,
        "quality_label": "premium",
        "quality_score": 80.0,
        "quality_reasons": [],
        "story_id": f"s-{item_id}",
        "story_size": story_size,
        "entities": [],
    }


def _envelope(rows: list[dict[str, Any]]) -> tuple[int, dict[str, Any]]:
    return 200, {
        "data": rows,
        "meta": {
            "generated_at": _ts(0),
            "count": len(rows),
            "providers": OK_PROVIDERS,
            "filters": {},
            "notes": [],
            "feed_health": {"ok": 1, "degraded": 0, "down": 0, "never": 0},
        },
    }


def _client(rows: list[dict[str, Any]] | None = None, *, fail: bool = False) -> AwarenessClient:
    def handler(request: httpx.Request) -> httpx.Response:
        if fail:
            raise httpx.ConnectError("connection refused", request=request)
        assert request.url.path == "/v1/markets/news"
        status, body = _envelope(rows or [])
        return httpx.Response(status, json=body)

    return AwarenessClient("http://aw.test", transport=httpx.MockTransport(handler), autostart=False)


def _run(client: AwarenessClient, **params: Any) -> FunctionResult:
    fn = NewsSignalsFunction(deps=FunctionDeps())
    fn._awareness = client  # test seam
    return asyncio.run(fn.execute(**params))


@pytest.fixture(autouse=True)
def _no_markets(monkeypatch: pytest.MonkeyPatch) -> None:
    """POLY is stubbed everywhere; individual tests override it when they need markets."""

    async def _empty(self: Any, **params: Any) -> FunctionResult:
        return FunctionResult(code="POLY", instrument=None, data={"status": "empty", "markets": []}, sources=[])

    monkeypatch.setattr(poly_module.POLYFunction, "execute", _empty)


def test_nsig_is_registered_under_its_code() -> None:
    assert FunctionRegistry.get("NSIG") is not None


def test_trending_counts_mentions_tone_and_previous_window_change() -> None:
    rows = [
        _row("a", hours_ago=2, symbols=["NVDA"], sentiment="positive", score=0.8),
        _row("b", hours_ago=5, symbols=["NVDA", "AMD"], sentiment="negative", score=0.4),
        _row("c", hours_ago=30, symbols=["NVDA"], sentiment="neutral", score=0.0),
        _row("d", hours_ago=50, symbols=["NVDA"], sentiment="positive", score=0.5),
    ]
    result = _run(_client(rows), hours="24")
    trending = {r["symbol"]: r for r in result.data["trending"]["rows"]}
    nvda = trending["NVDA"]
    assert nvda["mentions"] == 2 and nvda["previous_mentions"] == 1 and nvda["change"] == 1
    assert nvda["bullish"] == 1 and nvda["bearish"] == 1
    assert nvda["mean_tone"] == pytest.approx((0.8 - 0.4) / 2, abs=1e-3)
    assert trending["AMD"]["mentions"] == 1 and trending["AMD"]["previous_mentions"] == 0
    assert result.data["trending"]["previous_window"] is True
    assert result.data["status"] == "ok"
    assert result.sources == ["awareness:news"]


def test_widest_window_still_has_a_previous_window_inside_the_lookback() -> None:
    rows = [_row("a", hours_ago=2, symbols=["TSLA"]), _row("b", hours_ago=100, symbols=["TSLA"])]
    result = _run(_client(rows), hours="84")
    assert result.data["trending"]["previous_window"] is True
    assert result.data["trending"]["rows"][0]["previous_mentions"] == 1
    assert result.data["trending"]["rows"][0]["change"] == 0


def test_spikes_stay_warming_below_24_hours_of_samples() -> None:
    rows = [_row(f"w{h}", hours_ago=h + 0.5, topics=["earnings"]) for h in range(10)]
    result = _run(_client(rows), hours="24")
    spikes = result.data["spikes"]
    assert spikes["status"] == "warming"
    assert spikes["samples"] < spikes["required_samples"] == 24
    assert spikes["rows"] == []
    assert "Collecting baseline" in spikes["note"]


def test_spike_detected_once_a_full_baseline_exists() -> None:
    quiet = [_row(f"q{h}", hours_ago=h + 0.5, topics=["macro"]) for h in range(1, 40)]
    burst = [_row(f"b{i}", hours_ago=0.2, topics=["macro"]) for i in range(12)]
    result = _run(_client(quiet + burst), hours="24")
    spikes = result.data["spikes"]
    assert spikes["status"] == "ok" and spikes["samples"] >= 24
    macro = next(r for r in spikes["rows"] if r["topic"] == "macro")
    assert macro["last_hour"] == 12 and macro["spike"] is True
    assert macro["z_score"] >= 3.0
    assert len(macro["sparkline"]) <= 48


def test_cross_story_signals_pairs_and_triangulated_stories() -> None:
    rows = [
        _row("p1", hours_ago=1, symbols=["AAPL", "MSFT"]),
        _row("p2", hours_ago=2, symbols=["MSFT", "AAPL"]),
        _row("t1", hours_ago=3, symbols=["GOOG"], story_size=4),
    ]
    signals = _run(_client(rows), hours="24").data["signals"]["rows"]
    pair = next(s for s in signals if s["kind"] == "co_coverage")
    assert pair["symbols"] == ["AAPL", "MSFT"] and pair["stories"] == 2
    assert pair["strength"] == pytest.approx(1.0)
    assert {ev["id"] for ev in pair["evidence"]} == {"p1", "p2"}
    tri = next(s for s in signals if s["kind"] == "triangulated")
    assert tri["stories"] == 4 and tri["evidence"][0]["id"] == "t1"


def test_geography_discloses_geocoded_share() -> None:
    rows = [
        _row("g1", hours_ago=1, countries=["US"], sentiment="negative", score=0.5),
        _row("g2", hours_ago=2, countries=["us", "DE"]),
        _row("g3", hours_ago=3, countries=[]),
    ]
    geo = _run(_client(rows), hours="24").data["geography"]
    assert geo["geocoded_stories"] == 2 and geo["total_stories"] == 3
    assert geo["geocoded_share"] == pytest.approx(2 / 3, abs=1e-3)
    us = next(r for r in geo["rows"] if r["iso2"] == "US")
    assert us["stories"] == 2
    assert us["mean_tone"] == pytest.approx((-0.5 + 0.6) / 2, abs=1e-3)


def test_markets_are_matched_to_top_tickers_through_poly(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[str] = []

    async def _poly(self: Any, **params: Any) -> FunctionResult:
        seen.append(str(params.get("query")))
        market = {"question": f"Will {params['query']} rise?", "yes_price": 0.62, "volume": 1000.0,
                  "liquidity": 50.0, "end_date": "2027-01-01", "slug": "slug-x"}
        return FunctionResult(code="POLY", instrument=None, data={"status": "ok", "markets": [market]}, sources=[])

    monkeypatch.setattr(poly_module.POLYFunction, "execute", _poly)
    rows = [_row("m1", hours_ago=1, symbols=["NVDA"]), _row("m2", hours_ago=1, symbols=["AMD"])]
    markets = _run(_client(rows), hours="24").data["markets"]
    assert sorted(seen) == ["AMD", "NVDA"]
    assert markets["status"] == "ok"
    assert markets["rows"][0]["implied_yes_pct"] == pytest.approx(62.0)
    assert markets["rows"][0]["keyword"] == markets["keywords"][0]
    assert "not a forecast" in markets["note"]


def test_markets_report_unavailable_instead_of_inventing_odds(monkeypatch: pytest.MonkeyPatch) -> None:
    async def _boom(self: Any, **params: Any) -> FunctionResult:
        raise RuntimeError("gamma down")

    monkeypatch.setattr(poly_module.POLYFunction, "execute", _boom)
    rows = [_row("x1", hours_ago=1, symbols=["NVDA"])]
    markets = _run(_client(rows), hours="24").data["markets"]
    assert markets["status"] == "provider_unavailable"
    assert markets["rows"] == [] and "gamma down" in markets["reason"]


def test_empty_window_has_no_invented_numbers() -> None:
    result = _run(_client([_row("old", hours_ago=200, symbols=["NVDA"])]), hours="24")
    assert result.data["status"] == "empty"
    assert result.data["trending"]["rows"] == []
    assert result.data["older_stories"] == 1
    assert result.data["geography"]["geocoded_share"] is None


def test_awareness_down_reports_provider_unavailable() -> None:
    result = _run(_client(fail=True), hours="24")
    assert result.data["status"] == "provider_unavailable"


def test_truncated_scan_is_disclosed() -> None:
    rows = [_row(f"t{i}", hours_ago=1, symbols=["NVDA"]) for i in range(20)]
    result = _run(_client(rows), hours="24", limit="20")
    assert result.data["coverage_truncated"] is True
    assert "lower bounds" in result.data["coverage_note"]


def test_nsig_seed_is_declared() -> None:
    from showme.manifest.registry import REGISTRY
    from showme.manifest.seeds import load_seeds

    load_seeds()
    assert "NSIG" in REGISTRY
    manifest = REGISTRY.get("NSIG")
    assert {i.name for i in manifest.inputs} == {"hours", "limit"}


def test_module_exposes_pure_helpers() -> None:
    assert nsig_module._signed_tone({"sentiment": "negative", "sentiment_score": 0.3}) == pytest.approx(-0.3)
    assert nsig_module._countries({"countries": ["us", "USA", "de"]}) == ["US", "DE"]


def test_pair_overlap_uses_full_window_counts_beyond_the_trending_board() -> None:
    """AAPL and MSFT rank below 25 fillers, so they are off the board; overlap must still be 2/2."""
    rows = [_row("p1", hours_ago=1, symbols=["AAPL", "MSFT"]), _row("p2", hours_ago=2, symbols=["MSFT", "AAPL"])]
    for i in range(25):
        for k in range(3):
            rows.append(_row(f"f{i}-{k}", hours_ago=1.5, symbols=[f"ZZ{i:02d}"], sentiment="positive", score=0.6))
    result = _run(_client(rows), hours="24")
    board = {r["symbol"] for r in result.data["trending"]["rows"]}
    assert "AAPL" not in board and "MSFT" not in board
    pair = next(s for s in result.data["signals"]["rows"] if s["kind"] == "co_coverage")
    assert pair["symbols"] == ["AAPL", "MSFT"]
    assert pair["strength"] == pytest.approx(1.0)


def test_poly_reported_outage_is_not_shown_as_an_empty_market_list(monkeypatch: pytest.MonkeyPatch) -> None:
    """POLY returns provider_unavailable in its data instead of raising; NSIG must say so."""

    async def _down(self: Any, **params: Any) -> FunctionResult:
        data = {"status": "provider_unavailable", "markets": [], "rows": [], "reason": "Gamma feed unavailable: boom"}
        return FunctionResult(code="POLY", instrument=None, data=data, sources=[])

    monkeypatch.setattr(poly_module.POLYFunction, "execute", _down)
    rows = [_row("x1", hours_ago=1, symbols=["NVDA"])]
    markets = _run(_client(rows), hours="24").data["markets"]
    assert markets["status"] == "provider_unavailable"
    assert markets["rows"] == []
    assert "boom" in markets["reason"]


def test_markets_keep_rows_from_healthy_tickers_when_one_lookup_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    async def _partial(self: Any, **params: Any) -> FunctionResult:
        if params.get("query") == "AMD":
            raise RuntimeError("timeout")
        market = {"question": "Will NVDA rise?", "yes_price": 0.5, "volume": 10.0, "liquidity": 1.0,
                  "end_date": "2027-01-01", "slug": "nv"}
        return FunctionResult(code="POLY", instrument=None, data={"status": "ok", "markets": [market]}, sources=[])

    monkeypatch.setattr(poly_module.POLYFunction, "execute", _partial)
    rows = [_row("m1", hours_ago=1, symbols=["NVDA"]), _row("m2", hours_ago=1, symbols=["AMD"])]
    markets = _run(_client(rows), hours="24").data["markets"]
    assert markets["status"] == "ok"
    assert [r["keyword"] for r in markets["rows"]] == ["NVDA"]
    assert markets["reason"] is None
