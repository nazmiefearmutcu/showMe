"""v2sent — market regime, positioning, per-symbol sentiment card and social symbols[].

Fakes are built from the real Awareness v2 payloads saved in
``tests/fixtures/awareness_v2/sentiment_v2_samples.json`` (trimmed copies of the live
``/sentiment/regime``, ``/sentiment/positioning``, ``/sentiment/symbol/NVDA`` and
``/sentiment/social`` responses). Everything runs offline through ``httpx.MockTransport``.
"""

from __future__ import annotations

import asyncio
import copy
import json
from pathlib import Path
from typing import Any

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.engine.core.base_function import FunctionDeps
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.awareness import AwarenessClient
from showme.engine.data_sources.awareness.sentiment import number, positioning_section, regime_section, symbol_card
from showme.engine.functions.news.msent import MSENTFunction
from showme.engine.functions.news.sosc import SOSCFunction
from showme.server_routes import AppDeps
from showme.server_routes import market_gauge as market_gauge_route

PREFIX = "/v1/markets"
SAMPLES = json.loads(
    (Path(__file__).parent / "fixtures" / "awareness_v2" / "sentiment_v2_samples.json").read_text(encoding="utf-8")
)
ENTITY = {"count": 3, "mean": -0.2, "weighted_mean": -0.25, "headlines": [], "series": [], "gdelt_tone": []}
MARKET = {
    "cnn": {"score": 40.0, "rating": "fear", "as_of": "2026-11-28T00:00:00+00:00"},
    "crypto": None,
    "vix": None,
    "social": None,
    "sources": {},
}


def _envelope(data: Any, *, notes: list[str] | None = None) -> dict[str, Any]:
    return {"data": data, "meta": {"generated_at": "2026-11-28T23:50:00+00:00", "providers": [], "notes": notes or []}}


def _client(routes: dict[str, Any]) -> AwarenessClient:
    """``routes`` maps a path to a JSON body (status 200) or an int status code."""

    def handler(request: httpx.Request) -> httpx.Response:
        target = routes.get(request.url.path)
        if target is None:
            return httpx.Response(404, json={"detail": f"no route {request.url.path}"})
        if isinstance(target, int):
            return httpx.Response(target, json={"detail": "upstream"})
        return httpx.Response(200, json=target)

    return AwarenessClient("http://aw.test", transport=httpx.MockTransport(handler), autostart=False)


def _real(key: str) -> dict[str, Any]:
    return copy.deepcopy(SAMPLES[key])


def _msent_out(routes: dict[str, Any]) -> Any:
    fn = MSENTFunction(FunctionDeps())
    fn._awareness = _client({f"{PREFIX}/sentiment/market": _envelope(MARKET), **routes})
    return asyncio.run(fn.execute())


def _sosc_out(routes: dict[str, Any], symbol: str = "NVDA") -> Any:
    fn = SOSCFunction(FunctionDeps())
    fn._awareness = _client({
        f"{PREFIX}/sentiment/entity/{symbol}": _envelope(ENTITY),
        f"{PREFIX}/sentiment/social": _real("social"),
        **routes,
    })
    return asyncio.run(fn.execute(instrument=Instrument(symbol=symbol, asset_class=AssetClass.EQUITY)))


# --- shared number handling ------------------------------------------------------------


def test_number_accepts_finite_numbers_only() -> None:
    assert number(0) == 0.0
    assert number(-0.143) == -0.143
    assert number(True) is None
    assert number("Bullish") is None
    assert number(None) is None
    assert number(float("inf")) is None


# --- market regime (MSENT) -------------------------------------------------------------


def test_msent_regime_from_real_sample_keeps_components_and_provenance() -> None:
    out = _msent_out({f"{PREFIX}/sentiment/regime": _real("regime"), f"{PREFIX}/sentiment/positioning": _real("positioning")})

    regime = out.data["regime"]
    assert regime["status"] == "ok"
    assert regime["reason"] is None
    market = regime["market"]
    assert market["score"] == 11.2
    assert market["label"] == "extreme fear"
    assert market["components_used"] == 2
    assert len(market["components"]) == 9
    cnn = next(c for c in market["components"] if c["key"] == "cnn_fng")
    assert cnn["provider"] == "sent.cnn_fng"
    assert cnn["used"] is True and cnn["score"] == 14.6 and cnn["percentile_1y"] == 14.6
    assert cnn["as_of"] == "2026-11-27T23:59:59+00:00"


def test_msent_regime_unused_component_keeps_value_and_reason_but_no_score() -> None:
    out = _msent_out({f"{PREFIX}/sentiment/regime": _real("regime"), f"{PREFIX}/sentiment/positioning": _real("positioning")})

    pc = next(c for c in out.data["regime"]["market"]["components"] if c["key"] == "pc_equity")
    assert pc["used"] is False
    assert pc["score"] is None
    assert pc["value"] == 0.58
    assert pc["reason"] == "not enough history for a percentile (< 20 observations)"
    skew = next(c for c in out.data["regime"]["market"]["components"] if c["key"] == "skew")
    assert skew["value"] is None and skew["as_of"] is None
    assert skew["reason"] == "no data collected"


def test_msent_regime_reports_btc_and_eth_blocks() -> None:
    out = _msent_out({f"{PREFIX}/sentiment/regime": _real("regime"), f"{PREFIX}/sentiment/positioning": _real("positioning")})

    crypto = out.data["regime"]["crypto"]
    assert set(crypto) == {"BTC", "ETH"}
    assert crypto["BTC"]["score"] == 54.2 and crypto["BTC"]["label"] == "neutral"
    assert crypto["ETH"]["score"] == 62.3 and crypto["ETH"]["label"] == "greed"
    assert crypto["BTC"]["components_used"] == 5 and crypto["BTC"]["components_total"] == 6


def test_msent_regime_missing_is_reported_with_reason_not_a_zero_score() -> None:
    out = _msent_out({f"{PREFIX}/sentiment/positioning": _real("positioning")})

    assert out.data["status"] == "ok"
    regime = out.data["regime"]
    assert regime["status"] == "provider_unavailable"
    assert regime["market"] is None
    assert regime["crypto"] == {}
    assert "HTTP 404" in regime["reason"]
    assert any(w.startswith("awareness regime:") for w in out.warnings)


def test_regime_without_market_score_is_empty_not_zero() -> None:
    body = {"market": {"score": None, "label": None, "components_used": 0, "components": []}, "crypto": {}}
    shaped = regime_section(_envelope_response(body))

    assert shaped["status"] == "empty"
    assert shaped["market"]["score"] is None
    assert shaped["reason"] == "Awareness returned no market regime score"


def _envelope_response(data: Any, notes: list[str] | None = None) -> Any:
    from showme.engine.data_sources.awareness import AwarenessResponse

    return AwarenessResponse(data=data, meta={"notes": notes or []})


# --- positioning (MSENT) ---------------------------------------------------------------


def test_positioning_from_real_sample_has_rows_per_category() -> None:
    out = _msent_out({f"{PREFIX}/sentiment/regime": _real("regime"), f"{PREFIX}/sentiment/positioning": _real("positioning")})

    positioning = out.data["positioning"]
    assert positioning["status"] == "ok"
    sections = positioning["sections"]
    assert set(sections) == {"cot", "put_call", "short_volume", "crypto_derivatives"}
    assert sections["cot"]["available"] is True and sections["cot"]["rows"][0]["market"] == "6A"
    assert sections["short_volume"]["rows"][0]["symbol"] == "NVDA"
    assert sections["put_call"]["rows"][0]["provider"] == "cboe"


def test_positioning_empty_category_is_unavailable_with_reason_not_zero() -> None:
    body = _real("positioning")
    body["data"]["put_call"] = []
    body["data"]["short_volume"] = []
    out = _msent_out({f"{PREFIX}/sentiment/regime": _real("regime"), f"{PREFIX}/sentiment/positioning": body})

    put_call = out.data["positioning"]["sections"]["put_call"]
    assert put_call["available"] is False
    assert put_call["rows"] == []
    assert put_call["reason"] == "Awareness returned no CBOE put/call ratio rows"
    assert out.data["positioning"]["sections"]["cot"]["available"] is True


def test_positioning_all_empty_is_empty_with_reason() -> None:
    shaped = positioning_section(_envelope_response({"cot": [], "put_call": [], "short_volume": [], "crypto_derivatives": []}))

    assert shaped["status"] == "empty"
    assert shaped["reason"] == "Awareness returned no positioning rows"
    assert all(s["available"] is False for s in shaped["sections"].values())


def test_positioning_unavailable_keeps_the_market_gauges() -> None:
    out = _msent_out({f"{PREFIX}/sentiment/positioning": 503, f"{PREFIX}/sentiment/regime": _real("regime")})

    assert out.data["status"] == "ok"
    assert out.data["cnn"]["score"] == 40.0
    assert out.data["positioning"]["status"] == "provider_unavailable"
    assert "HTTP 503" in out.data["positioning"]["reason"]
    assert out.data["regime"]["status"] == "ok"


def test_market_down_still_returns_regime_block_in_unavailable_result() -> None:
    fn = MSENTFunction(FunctionDeps())
    fn._awareness = _client({
        f"{PREFIX}/sentiment/market": 503,
        f"{PREFIX}/sentiment/regime": _real("regime"),
        f"{PREFIX}/sentiment/positioning": _real("positioning"),
    })
    out = asyncio.run(fn.execute())

    assert out.data["status"] == "provider_unavailable"
    assert out.data["regime"]["status"] == "ok"
    assert out.data["positioning"]["status"] == "ok"


# --- per-symbol card (SOSC) -----------------------------------------------------------


def test_symbol_card_composite_and_sections_from_real_sample() -> None:
    out = _sosc_out({f"{PREFIX}/sentiment/symbol/NVDA": _real("symbol")})

    card = out.data["symbol_card"]
    assert card["status"] == "ok"
    assert card["composite"]["score"] == -0.143
    assert card["composite"]["label"] == "neutral"
    assert card["composite"]["used"] == ["news", "social"]
    assert card["variants"] == ["NVDA"]
    assert card["available_sections"] == 4
    sections = card["sections"]
    assert sections["short_volume"]["available"] is True
    assert sections["short_volume"]["provider"] == "sent.finra_shvol"
    assert sections["short_volume"]["as_of"] == "2026-11-27T21:00:00+00:00"
    assert sections["attention"]["data"]["views_7d_avg"] == 39413.0


def test_symbol_card_unavailable_section_keeps_its_reason() -> None:
    out = _sosc_out({f"{PREFIX}/sentiment/symbol/NVDA": _real("symbol")})

    insider = out.data["symbol_card"]["sections"]["insider"]
    assert insider["available"] is False
    assert insider["reason"].startswith("no open-market Form 4 transactions in 90 days")


def test_symbol_card_section_absent_from_payload_is_reported_not_invented() -> None:
    out = _sosc_out({f"{PREFIX}/sentiment/symbol/NVDA": _real("symbol")})

    positioning = out.data["symbol_card"]["sections"]["positioning"]
    assert positioning == {
        "available": False,
        "reason": "Awareness did not return this section",
        "provider": None,
        "as_of": None,
        "data": {},
    }


def test_symbol_card_down_keeps_news_numbers_and_warns() -> None:
    out = _sosc_out({f"{PREFIX}/sentiment/symbol/NVDA": 500})

    assert out.data["status"] == "ok"
    assert out.data["news"]["count"] == 3
    card = out.data["symbol_card"]
    assert card["status"] == "provider_unavailable"
    assert card["composite"] is None and card["sections"] == {}
    assert any(w.startswith("symbol card unavailable:") for w in out.warnings)


def test_symbol_card_without_any_signal_is_empty_with_reason() -> None:
    body = {"symbol": "XYZ", "composite": {"score": None, "label": None, "used": []}, "sections": {}}
    shaped = symbol_card(_envelope_response(body))

    assert shaped["status"] == "empty"
    assert shaped["composite"]["score"] is None
    assert shaped["composite"]["reason"] == "no available directional signal for this symbol"


# --- social symbols[] (SOSC social block) -----------------------------------------------


def test_social_symbols_row_exposes_signal_and_provider_blocks() -> None:
    out = _sosc_out({f"{PREFIX}/sentiment/symbol/AAPL": _real("symbol")}, symbol="AAPL")

    social = out.data["social"]
    assert social["signal"] == 0.168
    assert social["providers"]["wsb"]["sentiment"] == 0.084
    assert social["providers"]["wsb"]["label"] == "Bullish"
    assert social["polarity_from"] == ["wsb"]
    assert social["bullish_score"] == 0.084
    assert social["rank"] == 14
    assert social["mention_change_pct"] == -38.1  # (13 - 21) / 21, derived from Awareness's two counts
    assert social["mention_change_source"] == "derived"
    # WSB polarity is dated 2026-11-27 (sent.tradestie); the chip must not present it with the ApeWisdom date.
    assert social["providers"]["wsb"]["as_of"] == "2026-11-27T00:00:00+00:00"
    assert social["providers"]["wsb"]["provider"] == "sent.tradestie"
    assert social["polarity_as_of"] == "2026-11-27T00:00:00+00:00"
    assert social["mention_as_of"] == "2026-11-28T23:00:00+00:00"
    assert social["as_of"] == "2026-11-27T00:00:00+00:00"


def test_social_provider_change_is_marked_provider_not_derived() -> None:
    from showme.engine.services.awareness_social import build_social_chip

    chip = build_social_chip(
        "XYZ",
        {
            "kind": "symbols",
            "entry": {
                "as_of": "2026-11-28T23:00:00+00:00",
                "apewisdom": {"rank": 3, "mentions": 50, "mentions_24h_ago": 40, "change_24h": 12.5},
            },
        },
    )

    assert chip["providers"]["apewisdom"]["change_24h"] == 12.5
    assert chip["providers"]["apewisdom"]["change_24h_source"] == "provider"
    assert chip["polarity_as_of"] is None
    assert chip["as_of"] == "2026-11-28T23:00:00+00:00"


def test_social_null_label_with_zero_score_is_not_a_polarity() -> None:
    out = _sosc_out({f"{PREFIX}/sentiment/symbol/NVDA": _real("symbol")}, symbol="NVDA")

    social = out.data["social"]
    assert "wsb" not in social["polarity_from"]
    assert social["providers"]["wsb"]["sentiment"] is None
    assert social["providers"]["wsb"]["score"] == 0.0
    assert social["signal"] == 0.0  # Awareness's own combined signal, passed through as given


def test_social_bearish_label_uses_provider_score() -> None:
    out = _sosc_out({f"{PREFIX}/sentiment/symbol/MSFT": _real("symbol")}, symbol="MSFT")

    social = out.data["social"]
    assert social["polarity_from"] == ["wsb"]
    assert social["bullish_score"] == -0.102
    assert social["mood"] == "mixed"  # inside the +/-0.18 band
    assert social["signal"] == -0.204


# --- positioning and regime shaping straight from the functions -------------------------


def test_regime_section_from_real_sample_is_ok() -> None:
    from showme.engine.data_sources.awareness import AwarenessResponse

    payload = _real("regime")
    shaped = regime_section(AwarenessResponse(data=payload["data"], meta=payload["meta"]))

    assert shaped["status"] == "ok"
    assert shaped["market"]["score"] == 11.2
    assert shaped["notes"][0] == "only 2 fresh market components; the index is indicative"
    assert shaped["generated_at"] == "2026-11-28T23:50:32.770058+00:00"


# --- Welcome gauge route ----------------------------------------------------------------


def _gauge_app(client: AwarenessClient, monkeypatch: Any) -> TestClient:
    monkeypatch.setattr(market_gauge_route, "get_awareness_client", lambda: client)
    app = FastAPI()
    market_gauge_route.register(app, AppDeps())
    return TestClient(app)


def test_market_gauge_carries_regime_with_components_and_provenance(monkeypatch: Any) -> None:
    client = _client({
        f"{PREFIX}/sentiment/market": _envelope(MARKET),
        f"{PREFIX}/sentiment/regime": _real("regime"),
    })
    body = _gauge_app(client, monkeypatch).get("/api/sentiment/market-gauge").json()

    assert body["ok"] is True and body["score"] == 40.0
    regime = body["regime"]
    assert regime["ok"] is True
    assert regime["score"] == 11.2 and regime["label"] == "extreme fear"
    assert regime["components_used"] == 2 and len(regime["components"]) == 9
    assert regime["components"][0]["provider"] == "sent.cnn_fng"
    assert regime["crypto"]["BTC"]["score"] == 54.2
    assert regime["source"].startswith("Awareness market regime")


def test_market_gauge_regime_failure_keeps_the_fear_and_greed_gauge(monkeypatch: Any) -> None:
    client = _client({f"{PREFIX}/sentiment/market": _envelope(MARKET), f"{PREFIX}/sentiment/regime": 500})
    body = _gauge_app(client, monkeypatch).get("/api/sentiment/market-gauge").json()

    assert body["ok"] is True and body["score"] == 40.0
    assert body["regime"]["ok"] is False
    assert "HTTP 500" in body["regime"]["reason"]
