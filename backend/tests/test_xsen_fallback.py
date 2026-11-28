"""XSEN / symbol-chip social fallback reads Awareness only (fakes, no network).

Pins the route contract after the social-sentiment consolidation:

* X scraping is default-off (``SHOWME_ALLOW_SCRAPED_X``); the pane payload
  says so in ``warning`` and ``scraped_x_enabled`` is False;
* a ticker query is answered from Awareness social data with provider names;
* a free-text query never rides the Awareness fallback;
* when Awareness has no signal the route fails closed (no invented verdict);
* the dashboard chip is Awareness-backed and reports Awareness outages.
"""

from __future__ import annotations

import os
from typing import Any

import pytest
from fastapi.testclient import TestClient

from showme import server
from showme.engine.services import awareness_social

_SYMBOLS_PAYLOAD: dict[str, Any] = {
    "stocks": [],
    "crypto": [],
    "symbols": [
        {
            "symbol": "AAPL",
            "wsb": {"comments": 30, "sentiment": 0.2, "score": 150},
            "stocktwits": {"bull_share": 0.7, "messages": 40},
            "apewisdom": {"rank": 3, "mentions": 120, "change_24h": 12.5},
            "as_of": "2026-11-29T10:00:00+00:00",
        }
    ],
}

_RANK_ONLY_PAYLOAD: dict[str, Any] = {
    "stocks": [
        {"ticker": "NVDA", "rank": 5, "mentions": 300, "mention_change_pct": -4.0, "as_of": "2026-11-29"}
    ],
    "crypto": [],
    "reddit_24h": [],
}


@pytest.fixture
def app(tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch):
    home = tmp_path_factory.mktemp("xsen-awareness-home")
    monkeypatch.setenv("SHOWME_HOME", str(home))
    monkeypatch.delenv("SHOWME_ALLOW_SCRAPED_X", raising=False)
    return server.build_app(engine_root=None)


@pytest.fixture
def client(app):
    with TestClient(app) as c:
        yield c


@pytest.fixture(autouse=True)
def _reset_state():
    from showme import x_analysis

    x_analysis._reset_x_chain_breaker()
    awareness_social._cache.update(expires=0.0, data=None, error=None)
    yield
    x_analysis._reset_x_chain_breaker()
    awareness_social._cache.update(expires=0.0, data=None, error=None)


def _stub_social(monkeypatch: pytest.MonkeyPatch, data: dict | None, error: str | None = None) -> list[int]:
    calls: list[int] = []

    async def fake_fetch():
        calls.append(1)
        return data, error

    monkeypatch.setattr(awareness_social, "fetch_social_snapshot", fake_fetch)
    return calls


def _raise_missing(query, limit, since, until, lang):
    raise FileNotFoundError("X sentiment model not found")


def test_x_scraping_is_off_by_default(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    from showme import x_analysis

    monkeypatch.setattr(
        x_analysis.XAnalyzer.instance(),
        "analyze_topic",
        lambda *a, **k: pytest.fail("X scraper must not run by default"),
    )
    assert x_analysis._x_chain_available() is False
    health = client.get("/api/x/health").json()
    assert health["scraper"]["scraped_x_enabled"] is False
    assert "SHOWME_ALLOW_SCRAPED_X" in health["scraper"]["warning"]


def test_ticker_query_uses_awareness_when_x_is_off(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    calls = _stub_social(monkeypatch, _SYMBOLS_PAYLOAD)
    r = client.post("/api/x/analyze", json={"query": "AAPL"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert calls == [1]
    assert body["source"] == "awareness"
    assert body["device"] == "awareness"
    assert body["scraped_x_enabled"] is False
    assert body["mood"] == "bullish"
    assert body["polarity_from"] == ["wsb", "stocktwits"]
    assert body["providers"]["stocktwits"]["bull_share"] == 0.7
    assert body["providers"]["wsb"]["sentiment"] == 0.2
    assert body["providers"]["apewisdom"]["rank"] == 3
    assert body["distributions"]["sentiment_pct"] == {"bullish": 70.0, "bearish": 30.0}
    assert "SHOWME_ALLOW_SCRAPED_X" not in body["warning"]
    assert "Awareness" in body["warning"] or "provider" in body["warning"]


def test_free_text_never_rides_the_awareness_fallback(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    calls = _stub_social(monkeypatch, _SYMBOLS_PAYLOAD)
    r = client.post("/api/x/analyze", json={"query": "solar stocks"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert calls == []
    assert body["post_count"] == 0
    assert body["scraped_x_enabled"] is False
    assert "SHOWME_ALLOW_SCRAPED_X" in body["warning"]


def test_ticker_with_only_rank_data_reports_mentions_without_polarity(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    _stub_social(monkeypatch, _RANK_ONLY_PAYLOAD)
    r = client.post("/api/x/analyze", json={"query": "NVDA"})
    body = r.json()
    assert body["source"] == "awareness"
    assert body["mood"] == "unavailable"
    assert body["bullish_score"] is None
    assert body["mentions"] == 300
    assert body["providers"]["apewisdom"]["rank"] == 5
    assert "mention data only" in body["warning"]


def test_ticker_during_awareness_outage_reports_the_error_not_x_off(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    _stub_social(monkeypatch, None, "connection refused")
    body = client.post("/api/x/analyze", json={"query": "TSLA"}).json()
    assert body["ok"] is False
    assert "awareness unavailable" in body["error"]
    assert "connection refused" in body["error"]
    assert "X scraping is off" not in (body.get("warning") or "")


def test_ticker_with_no_awareness_signal_fails_closed(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_social(monkeypatch, None, "connection refused")
    r = client.post("/api/x/analyze", json={"query": "TSLA"})
    body = r.json()
    assert body["post_count"] == 0
    assert body.get("bullish_score") is None
    assert body["scraped_x_enabled"] is False


def test_missing_model_with_x_enabled_falls_back_to_awareness(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from showme import x_analysis

    monkeypatch.setenv("SHOWME_ALLOW_SCRAPED_X", "1")
    monkeypatch.setattr(x_analysis.XAnalyzer.instance(), "analyze_topic", _raise_missing)
    _stub_social(monkeypatch, _SYMBOLS_PAYLOAD)
    r = client.post("/api/x/analyze", json={"query": "AAPL"})
    assert r.status_code == 200, r.text
    assert r.json()["source"] == "awareness"


def test_missing_model_free_text_keeps_503(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    from showme import x_analysis

    monkeypatch.setenv("SHOWME_ALLOW_SCRAPED_X", "1")
    monkeypatch.setattr(x_analysis.XAnalyzer.instance(), "analyze_topic", _raise_missing)
    _stub_social(monkeypatch, _SYMBOLS_PAYLOAD)
    r = client.post("/api/x/analyze", json={"query": "solar stocks"})
    assert r.status_code == 503


def test_symbol_chip_route_is_awareness_backed(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_social(monkeypatch, _SYMBOLS_PAYLOAD)
    body = client.get("/api/x/symbol_chip", params={"symbol": "AAPL"}).json()
    assert body["source"] == "awareness"
    assert body["mood"] == "bullish"
    assert "warming" not in body


def test_symbol_chip_route_reports_awareness_outage(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    _stub_social(monkeypatch, None, "awareness unreachable")
    body = client.get("/api/x/symbol_chip", params={"symbol": "AAPL"}).json()
    assert body["mood"] == "unavailable"
    assert body["ok"] is False
    assert "awareness unavailable" in body["error"]


def test_no_stocktwits_or_impersonation_module_remains() -> None:
    with pytest.raises(ImportError):
        __import__("showme.engine.services.stocktwits_sentiment")
    with pytest.raises(ImportError):
        __import__("showme.engine.data_sources.alt.stocktwits_adapter")
    root = os.path.join(os.path.dirname(server.__file__))
    offenders = []
    for dirpath, _dirs, files in os.walk(root):
        for name in files:
            if not name.endswith(".py"):
                continue
            path = os.path.join(dirpath, name)
            with open(path, encoding="utf-8", errors="ignore") as fh:
                if "impersonate=" in fh.read():
                    offenders.append(path)
    assert offenders == []
