"""Research parity phase B: TECH rating, RV implied price and sentiment composite,
FORM4 10b5-1 / owned-after, DCF growth fade and reverse DCF.

No network: every provider is an in-memory fake (yfinance, SEC, Awareness).
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_data_source import DataKind
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.equity.sec_edgar_adapter import SECEdgarAdapter
from showme.engine.functions.chart.tech import TECHFunction
from showme.engine.functions.chart.tech_rating import INDICATOR_RULES, technical_votes
from showme.engine.functions.equity import form4 as form4_mod
from showme.engine.functions.equity import rv as rv_mod
from showme.engine.functions.equity.dcf import DCFFunction, _reverse_dcf, _value_per_share
from showme.engine.functions.equity.form4 import FORM4Function
from showme.engine.functions.equity.form4_xml import parse_form4_xml, plan_sales_summary
from showme.engine.functions.equity.rv import RVFunction, _implied_price_block
from showme.engine.functions.equity.sentiment_composite import MIN_HEADLINES, compose_sentiment

AAPL = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)


# ── registration (the wave-1 lesson: a class that is not registered answers "unknown function")


@pytest.mark.parametrize("code", ["TECH", "RV", "FORM4", "DCF"])
def test_phase_b_functions_are_registered(code: str) -> None:
    assert FunctionRegistry.get(code) is not None


# ── TECH aggregate rating


def _all_bullish() -> dict[str, Any]:
    return {
        "close": 110.0, "sma_fast": 100.0, "sma_slow": 95.0, "ema": 101.0,
        "rsi": 25.0, "macd": 2.0, "macd_signal": 1.0, "stoch_k": 10.0,
        "adx": 40.0, "plus_di": 30.0, "minus_di": 10.0,
        "bb_upper": 120.0, "bb_lower": 100.0,
        "ichimoku_span_a": 90.0, "ichimoku_span_b": 92.0,
        "obv": 5.0, "obv_ema": 4.0,
    }


def test_technical_votes_all_bullish_is_strong_buy() -> None:
    out = technical_votes(_all_bullish())
    assert out["counted"] == len(INDICATOR_RULES) == out["total"] == 10
    # Bollinger %B at 0.5 is the one neutral vote; the other nine are buys.
    assert out["buy"] == 9 and out["sell"] == 0 and out["neutral"] == 1
    assert out["rating"] == "STRONG BUY"
    assert out["score"] == 0.9
    assert out["missing_inputs"] == []


def test_technical_votes_all_bearish_is_strong_sell() -> None:
    inputs = {
        "close": 90.0, "sma_fast": 100.0, "sma_slow": 95.0, "ema": 101.0,
        "rsi": 80.0, "macd": 1.0, "macd_signal": 2.0, "stoch_k": 90.0,
        "adx": 40.0, "plus_di": 10.0, "minus_di": 30.0,
        "bb_upper": 120.0, "bb_lower": 80.0,
        "ichimoku_span_a": 100.0, "ichimoku_span_b": 102.0,
        "obv": 3.0, "obv_ema": 4.0,
    }
    out = technical_votes(inputs)
    assert out["sell"] == 9 and out["neutral"] == 1
    assert out["rating"] == "STRONG SELL"


def test_adx_below_trend_threshold_is_neutral_not_directional() -> None:
    inputs = _all_bullish()
    inputs["adx"] = 10.0
    out = technical_votes(inputs)
    by_key = {row["key"]: row["signal"] for row in out["indicators"]}
    assert by_key["adx_trend"] == "neutral"


def test_oscillator_thresholds_follow_the_documented_rule() -> None:
    inputs = _all_bullish()
    inputs["rsi"] = 75.0  # overbought -> sell
    inputs["stoch_k"] = 50.0  # between the bands -> neutral
    inputs["bb_upper"], inputs["bb_lower"] = 120.0, 100.0
    inputs["close"] = 105.0  # %B = 0.25 -> neutral
    by_key = {row["key"]: row["signal"] for row in technical_votes(inputs)["indicators"]}
    assert by_key["rsi"] == "sell"
    assert by_key["stoch"] == "neutral"
    assert by_key["bb_percent"] == "neutral"


def test_missing_inputs_are_not_counted_as_neutral() -> None:
    out = technical_votes({"close": 110.0, "sma_fast": 100.0})
    assert out["counted"] == 1
    assert out["neutral"] == 0
    assert out["rating"] is None  # below the minimum vote count
    assert "RSI" in out["missing_inputs"]


def _uptrend_frame(n: int = 320) -> pd.DataFrame:
    idx = pd.date_range("2025-01-01", periods=n, freq="D", tz="UTC")
    close = 100.0 + np.arange(n) * 0.5 + np.sin(np.arange(n) / 3.0)
    return pd.DataFrame({
        "open": close - 0.2, "high": close + 1.0, "low": close - 1.0,
        "close": close, "volume": np.full(n, 1_000_000.0),
    }, index=idx)


class _TechYF:
    async def fetch(self, request: Any) -> pd.DataFrame:
        assert request.kind == DataKind.OHLCV
        return _uptrend_frame()


def test_tech_execute_returns_rating_over_all_indicators() -> None:
    fn = TECHFunction(FunctionDeps(yfinance=_TechYF()))
    res = asyncio.run(fn.execute(AAPL, studies="RSI"))  # the view filter must not change the verdict
    rating = res.data["technical_rating"]
    assert rating is not None
    assert rating["counted"] == rating["buy"] + rating["neutral"] + rating["sell"]
    assert rating["total"] == 10
    assert rating["rating"] in {"STRONG BUY", "BUY", "NEUTRAL", "SELL", "STRONG SELL"}
    # A steady uptrend: price sits above its averages.
    by_key = {row["key"]: row["signal"] for row in rating["indicators"]}
    assert by_key["close_vs_sma_fast"] == "buy"
    assert by_key["close_vs_ema"] == "buy"


# ── RV implied price


def test_implied_price_pe_scales_the_price_by_the_peer_median() -> None:
    target = {"price": 100.0, "pe": 25.0}
    block = _implied_price_block(target, {"pe": 30.0}, ["MSFT", "GOOG", "AMZN"])
    pe_item = next(i for i in block["items"] if i["key"] == "pe")
    assert pe_item["implied_price"] == pytest.approx(120.0)
    assert block["peer_set"] == ["MSFT", "GOOG", "AMZN"]
    assert block["average"] == pytest.approx(120.0)


def test_implied_price_ev_ebitda_goes_through_net_debt_and_shares() -> None:
    target = {
        "price": 100.0, "ev_ebitda": 10.0, "enterprise_value": 1000.0,
        "marketCap": 800.0, "shares_outstanding": 10.0,
    }
    block = _implied_price_block(target, {"ev_ebitda": 12.0}, ["A", "B", "C"])
    item = next(i for i in block["items"] if i["key"] == "ev_ebitda")
    # EBITDA = 1000 / 10 = 100; net debt = 1000 - 800 = 200; (12 x 100 - 200) / 10 = 100
    assert item["implied_price"] == pytest.approx(100.0)


def test_implied_price_skips_a_multiple_when_the_target_value_is_non_positive() -> None:
    target = {"price": 100.0, "pe": -5.0, "pb": 3.0}
    block = _implied_price_block(target, {"pe": 30.0, "pb": 6.0}, ["A", "B", "C"])
    assert [i["key"] for i in block["items"]] == ["pb"]
    skipped = {s["multiple"]: s["reason"] for s in block["skipped"]}
    assert "P/E" in skipped and "non-positive" in skipped["P/E"]


def test_implied_price_without_a_quote_is_empty_with_reasons() -> None:
    block = _implied_price_block({"pe": 25.0}, {"pe": 30.0}, ["A", "B", "C"])
    assert block["items"] == [] and block["average"] is None
    assert all(s["reason"] == "target share price missing" for s in block["skipped"])


class _RvYF:
    def __init__(self, by_symbol: dict[str, dict[str, Any]], bars: pd.DataFrame | None) -> None:
        self._by = by_symbol
        self._bars = bars

    async def fetch(self, request: Any) -> Any:
        if request.kind == DataKind.OHLCV:
            if self._bars is None:
                raise ConnectionError("no bars")
            return self._bars
        raw = self._by.get(request.instrument.symbol, {})
        return SimpleNamespace(market_cap=raw.get("marketCap"), extras={"raw": dict(raw)})


def _rv_raw(pe: float, pb: float, price: float = 100.0, **extra: Any) -> dict[str, Any]:
    raw = {"trailingPE": pe, "priceToBook": pb, "marketCap": 1.0e11, "currentPrice": price,
           "priceToSalesTrailing12Months": 5.0, "enterpriseToEbitda": 10.0,
           "enterpriseValue": 1.1e11, "sharesOutstanding": 1.0e9,
           "recommendationMean": 2.0, "numberOfAnalystOpinions": 30}
    raw.update(extra)
    return raw


class _Awareness:
    def __init__(self, count: int) -> None:
        self._count = count

    async def get(self, path: str, params: Any = None) -> Any:
        if path.startswith("/sentiment/entity/"):
            headlines = [
                {"id": f"h{i}", "title": f"H{i}", "publisher_name": "Reuters", "url": None,
                 "published_at": "2026-11-28T10:00:00+00:00",
                 "sentiment": {"label": "positive" if i % 2 == 0 else "negative",
                               "score": 0.4 if i % 2 == 0 else -0.4, "model": "finbert:x"},
                 "quality_label": "standard"}
                for i in range(min(self._count, 5))
            ]
            return SimpleNamespace(
                data={"headlines": headlines, "count": self._count, "mean": 0.1,
                      "weighted_mean": 0.2},
                generated_at="2026-11-28T10:00:00+00:00",
            )
        return SimpleNamespace(
            data={"stocks": [{"ticker": "AAPL", "mention_change_pct": 25.0}]},
            generated_at=None,
        )


def _bars() -> pd.DataFrame:
    closes = [100.0] * 20 + [110.0] * 20
    return pd.DataFrame({"close": closes})


def _run_rv(monkeypatch, *, count: int, bars: pd.DataFrame | None = None) -> Any:
    monkeypatch.setattr(rv_mod, "get_awareness_client", lambda: _Awareness(count))
    by_symbol = {
        "AAPL": _rv_raw(25.0, 3.0),
        "MSFT": _rv_raw(20.0, 4.0),
        "GOOG": _rv_raw(30.0, 6.0),
        "AMZN": _rv_raw(40.0, 8.0),
    }
    fn = RVFunction(SimpleNamespace(yfinance=_RvYF(by_symbol, bars), finnhub=None))
    return asyncio.run(fn.execute(AAPL, peers=["MSFT", "GOOG", "AMZN"]))


def test_rv_reports_implied_price_at_peer_median_pe(monkeypatch) -> None:
    res = _run_rv(monkeypatch, count=6, bars=_bars())
    block = res.data["implied_price"]
    pe_item = next(i for i in block["items"] if i["key"] == "pe")
    # Peer P/E median of 20, 30, 40 is 30; the target trades at 25 on a 100 price: 100 x 30 / 25.
    assert pe_item["implied_price"] == pytest.approx(120.0)
    assert block["peer_set"] == ["MSFT", "GOOG", "AMZN"]


# ── sentiment composite


def test_compose_sentiment_below_threshold_has_no_score() -> None:
    out = compose_sentiment(
        news_mean=0.5, news_weighted_mean=0.5, headline_count=MIN_HEADLINES - 1, headlines=[],
        return_21d_pct=5.0, recommendation_mean=2.0, analyst_count=10, mention_change_pct=None,
    )
    assert out["status"] == "insufficient_coverage"
    assert out["score"] is None and out["confidence_pct"] is None
    news = next(c for c in out["components"] if c["key"] == "news")
    assert news["value"] == 0.5  # the component is still shown, the blend is not


def test_compose_sentiment_blends_available_sources_with_shown_weights() -> None:
    out = compose_sentiment(
        news_mean=0.3, news_weighted_mean=0.4, headline_count=10, headlines=[
            {"sentiment": "positive"}, {"sentiment": "negative"}, {"sentiment": "neutral"},
        ],
        return_21d_pct=5.0, recommendation_mean=2.0, analyst_count=10, mention_change_pct=None,
    )
    assert out["status"] == "ok"
    # news 0.4 (w .5), momentum 0.5 (w .2), analyst 0.5 (w .2); social absent.
    assert out["score"] == pytest.approx((0.5 * 0.4 + 0.2 * 0.5 + 0.2 * 0.5) / 0.9, abs=1e-4)
    assert out["label"] == "bullish"
    # confidence = min(1, 10/20) x 0.9 of base weight present = 45%
    assert out["confidence_pct"] == pytest.approx(45.0)
    weights = {c["key"]: c["effective_weight"] for c in out["components"]}
    assert weights["social"] is None
    assert sum(w for w in weights.values() if w is not None) == pytest.approx(1.0, abs=1e-3)
    assert out["tally"] == {"bullish": 1, "neutral": 1, "bearish": 1}


def test_rv_sentiment_block_is_ok_with_enough_headlines(monkeypatch) -> None:
    res = _run_rv(monkeypatch, count=6, bars=_bars())
    sentiment = res.data["sentiment"]
    assert sentiment["status"] == "ok"
    assert sentiment["return_21d_pct"] == pytest.approx(10.0)
    assert sentiment["components"][0]["source"].startswith("Awareness headlines")
    assert "awareness:sentiment" in res.sources


def test_rv_sentiment_headlines_carry_the_scoring_tier_per_row(monkeypatch) -> None:
    res = _run_rv(monkeypatch, count=6, bars=_bars())
    rows = res.data["sentiment"]["headlines"]
    assert len(rows) == 5
    for row in rows:
        # every row has the tier key; the tier is named from the model id, never guessed
        assert "scoring_tier" in row
        assert row["scoring_tier"] == "Tier 1 · FinBERT"
        assert {"title", "publisher_name", "published_at", "sentiment", "sentiment_score"} <= row.keys()


def test_headline_rows_without_a_model_have_no_tier_not_a_guess() -> None:
    from showme.engine.services.sentiment import scoring_tier

    assert scoring_tier(None) is None
    assert scoring_tier("") is None
    assert scoring_tier("vader:0.4") == "Tier 2 · VADER"
    assert scoring_tier("keyword") == "Tier 3 · keyword heuristic"
    assert scoring_tier("acme-llm:v2") == "Provider model (acme-llm)"
    # the "empty" marker score_text writes for blank text is no scorer, so no tier
    assert scoring_tier("empty") is None
    from showme.engine.functions.equity.sentiment_composite import headline_row

    row = headline_row({"title": "x", "sentiment": "positive", "sentiment_score": 0.3})
    assert row["scoring_tier"] is None  # a provider that reports no model leaves the tier empty
    assert row["title"] == "x" and row["sentiment"] == "positive"


def test_rv_sentiment_reports_missing_momentum_instead_of_guessing(monkeypatch) -> None:
    res = _run_rv(monkeypatch, count=6, bars=None)
    sentiment = res.data["sentiment"]
    momentum = next(c for c in sentiment["components"] if c["key"] == "momentum")
    assert momentum["value"] is None
    assert sentiment["return_21d_pct"] is None
    assert any("Price history unavailable" in note for note in sentiment["notes"])


# ── FORM4: 10b5-1 flag, owned after, plan share


SAMPLE_XML = """<?xml version="1.0"?>
<ownershipDocument>
  <issuer><issuerCik>0000320193</issuerCik><issuerTradingSymbol>AAPL</issuerTradingSymbol></issuer>
  <reportingOwner>
    <reportingOwnerId><rptOwnerCik>1</rptOwnerCik><rptOwnerName>DOE JANE</rptOwnerName></reportingOwnerId>
    <reportingOwnerRelationship><isOfficer>1</isOfficer><officerTitle>CFO</officerTitle></reportingOwnerRelationship>
  </reportingOwner>
  <nonDerivativeTable>
    <nonDerivativeTransaction>
      <securityTitle><value>Common Stock</value></securityTitle>
      <transactionDate><value>2026-09-28</value></transactionDate>
      <transactionCoding><transactionCode>S</transactionCode></transactionCoding>
      <transactionAmounts>
        <transactionShares><value>1000</value></transactionShares>
        <transactionPricePerShare><value>200.5</value></transactionPricePerShare>
        <transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>
      </transactionAmounts>
      <postTransactionAmounts><sharesOwnedFollowingTransaction><value>4000</value></sharesOwnedFollowingTransaction></postTransactionAmounts>
      <aff10b5One>1</aff10b5One>
    </nonDerivativeTransaction>
    <nonDerivativeTransaction>
      <securityTitle><value>Common Stock</value></securityTitle>
      <transactionDate><value>2026-09-29</value></transactionDate>
      <transactionCoding><transactionCode>S</transactionCode></transactionCoding>
      <transactionAmounts>
        <transactionShares><value>500</value></transactionShares>
        <transactionPricePerShare><value>100</value></transactionPricePerShare>
        <transactionAcquiredDisposedCode><value>D</value></transactionAcquiredDisposedCode>
      </transactionAmounts>
      <postTransactionAmounts><sharesOwnedFollowingTransaction><value>3500</value></sharesOwnedFollowingTransaction></postTransactionAmounts>
    </nonDerivativeTransaction>
  </nonDerivativeTable>
</ownershipDocument>
"""


def test_parse_form4_xml_reads_flag_owned_after_and_owner() -> None:
    parsed = parse_form4_xml(SAMPLE_XML)
    assert parsed["reporting_owner"] == "DOE JANE"
    assert parsed["officer_title"] == "CFO"
    first, second = parsed["transactions"]
    assert first["transaction_type"] == "sell"
    assert first["shares_owned_after"] == 4000.0
    assert first["aff_10b5_1"] is True
    # No aff10b5One element: the flag stays unknown, never False.
    assert second["aff_10b5_1"] is None
    assert second["shares_owned_after"] == 3500.0


def test_plan_share_is_null_when_a_sale_has_no_flag() -> None:
    rows = parse_form4_xml(SAMPLE_XML)["transactions"]
    summary = plan_sales_summary(rows)
    assert summary["sales_count"] == 2
    assert summary["sales_value"] == pytest.approx(250500.0)
    assert summary["sales_value_10b5_1"] == pytest.approx(200500.0)
    assert summary["flag_unknown_count"] == 1
    assert summary["plan_share_pct"] is None


def test_plan_share_is_computed_when_every_sale_is_flagged() -> None:
    xml = SAMPLE_XML.replace(
        "<postTransactionAmounts><sharesOwnedFollowingTransaction><value>3500</value>",
        "<aff10b5One>0</aff10b5One><postTransactionAmounts><sharesOwnedFollowingTransaction><value>3500</value>",
    )
    summary = plan_sales_summary(parse_form4_xml(xml)["transactions"])
    assert summary["plan_share_pct"] == pytest.approx(80.0, abs=0.05)


def test_parse_form4_xml_rejects_other_documents() -> None:
    with pytest.raises(ValueError):
        parse_form4_xml("<html><body>not a form</body></html>")


class _SecFake:
    async def cik_for(self, ticker: str) -> str:
        return "0000320193"

    async def form4_filings(self, ticker: str, *, limit: int = 40) -> list[dict[str, Any]]:
        return [{
            "accession": "0001234567-26-000001", "filingDate": "2026-09-30", "form": "4",
            "primaryDocument": "xslF345X03/wk-form4.xml", "url": None,
        }]

    async def form4_xml(self, cik: str, accession: str, primary_document: str) -> str:
        assert primary_document == "xslF345X03/wk-form4.xml"
        return SAMPLE_XML


def test_form4_execute_adds_xml_transactions_and_plan_summary() -> None:
    fn = FORM4Function(FunctionDeps(sec_edgar=_SecFake()))
    res = asyncio.run(fn.execute(AAPL))
    assert len(res.data["transactions"]) == 2
    first = res.data["transactions"][0]
    assert first["aff_10b5_1"] is True
    assert first["shares_owned_after"] == 4000.0
    assert first["source_mode"] == "sec_form4_xml"
    assert res.data["plan_sales"]["plan_share_pct"] is None
    assert res.data["xml_notes"] == []


class _SecBroken(_SecFake):
    async def form4_xml(self, cik: str, accession: str, primary_document: str) -> str:
        raise ConnectionError("sec down")


def test_form4_execute_reports_unreadable_xml_without_rows() -> None:
    fn = FORM4Function(FunctionDeps(sec_edgar=_SecBroken()))
    res = asyncio.run(fn.execute(AAPL))
    assert res.data["transactions"] == []
    assert res.data["plan_sales"] is None
    assert any("could not be read" in note for note in res.data["xml_notes"])


def test_form4_xml_url_uses_the_raw_document_basename() -> None:
    assert form4_mod._xml_url("0000320193", "0001234567-26-000001", "xslF345X03/wk-form4.xml") == (
        "https://www.sec.gov/Archives/edgar/data/320193/000123456726000001/wk-form4.xml"
    )


def test_sec_adapter_fetches_only_the_xml_basename(monkeypatch) -> None:
    adapter = SECEdgarAdapter()
    seen: list[str] = []

    async def fake_text(url: str) -> str:
        seen.append(url)
        return SAMPLE_XML

    monkeypatch.setattr(adapter, "_get_text", fake_text)
    text = asyncio.run(adapter.form4_xml("0000320193", "0001234567-26-000001", "xslF345X03/wk-form4.xml"))
    assert text == SAMPLE_XML
    assert seen == ["https://www.sec.gov/Archives/edgar/data/320193/000123456726000001/wk-form4.xml"]


# ── DCF growth fade and reverse DCF


def _dcf_run(**params: Any) -> Any:
    class _Yf:
        async def fetch(self, request: Any) -> Any:
            return SimpleNamespace(
                extras={"raw": {"freeCashflow": 1.0e10, "currentPrice": 100.0}},
                shares_outstanding=1.0e9,
            )

    fn = DCFFunction(FunctionDeps(yfinance=_Yf()))
    return asyncio.run(fn.execute(AAPL, wacc=0.10, **params))


def test_growth_fade_off_keeps_the_two_stage_value() -> None:
    default = _dcf_run()
    explicit_off = _dcf_run(growth_fade=False)
    assert default.data["fair_value_per_share"] == pytest.approx(explicit_off.data["fair_value_per_share"])


def test_growth_fade_on_changes_the_value_and_glides_to_terminal() -> None:
    off = _dcf_run(growth_fade=False)
    on = _dcf_run(growth_fade=True, growth_high=0.20)
    assert on.data["fair_value_per_share"] != pytest.approx(off.data["fair_value_per_share"])
    rows = on.data["rows"]
    assert rows[-1]["growth"] == pytest.approx(0.025)
    assert rows[0]["growth"] > rows[-1]["growth"]
    assert on.data["growth_fade"] is True


def test_terminal_value_share_is_pv_terminal_over_total() -> None:
    out = _dcf_run()
    pv_tv = out.data["pv_terminal"]
    pv_explicit = out.data["pv_explicit"]
    assert out.data["terminal_value_share"] == pytest.approx(pv_tv / (pv_explicit + pv_tv))
    assert 0.0 < out.data["terminal_value_share"] < 1.0


def test_reverse_dcf_recovers_the_growth_that_produced_a_price() -> None:
    args = {"fcfe": 1.0e10, "years": 10, "g_terminal": 0.025, "wacc": 0.10,
            "shares": 1.0e9, "fade": False}
    price, _ = _value_per_share(0.12, **args)
    out = _reverse_dcf(market_price=price, **args)
    assert out["status"] == "ok"
    assert out["implied_growth_high"] == pytest.approx(0.12, abs=1e-6)
    assert 0.0 < out["terminal_value_share"] < 1.0


def test_reverse_dcf_reports_out_of_bounds_instead_of_clamping() -> None:
    args = {"fcfe": 1.0e10, "years": 10, "g_terminal": 0.025, "wacc": 0.10,
            "shares": 1.0e9, "fade": False}
    out = _reverse_dcf(market_price=1.0e9, **args)
    assert out["status"] == "outside_bounds"
    assert out["implied_growth_high"] is None
    assert out["bounds"] == [-0.2, 0.6]


def test_reverse_dcf_needs_a_price() -> None:
    out = _reverse_dcf(fcfe=1.0e10, years=10, g_terminal=0.025, wacc=0.10,
                       shares=1.0e9, market_price=None, fade=False)
    assert out["status"] == "no_price"


def test_dcf_execute_solves_reverse_dcf_from_the_provider_price() -> None:
    out = _dcf_run()
    reverse = out.data["reverse_dcf"]
    # The provider quote is 100; the model value at that price is far from 100, so the
    # solver answers with a growth figure or an explicit bounds state, never a null status.
    assert reverse["status"] in {"ok", "outside_bounds"}
    assert reverse["market_price"] == 100.0


def test_plan_share_is_null_when_a_sale_has_no_price() -> None:
    # An unpriced sale cannot be weighted; dropping it would change the denominator.
    rows = [
        {"transaction_type": "sell", "code": "S", "value": 1000.0, "aff_10b5_1": True},
        {"transaction_type": "sell", "code": "S", "value": None, "aff_10b5_1": True},
    ]
    summary = plan_sales_summary(rows)
    assert summary["unpriced_sales_count"] == 1
    assert summary["plan_share_pct"] is None
    assert summary["sales_count"] == 1


class _AwarenessNoCount(_Awareness):
    async def get(self, path: str, params: Any = None) -> Any:
        res = await super().get(path, params)
        if path.startswith("/sentiment/entity/"):
            body = {k: v for k, v in res.data.items() if k != "count"}
            return SimpleNamespace(data=body, generated_at=res.generated_at)
        return res


def test_rv_missing_awareness_count_falls_back_to_received_headlines(monkeypatch) -> None:
    # A count the provider omits is not zero: the headlines received are the count.
    monkeypatch.setattr(rv_mod, "get_awareness_client", lambda: _AwarenessNoCount(6))
    by_symbol = {
        "AAPL": _rv_raw(25.0, 3.0),
        "MSFT": _rv_raw(20.0, 4.0),
        "GOOG": _rv_raw(30.0, 6.0),
        "AMZN": _rv_raw(40.0, 8.0),
    }
    fn = RVFunction(SimpleNamespace(yfinance=_RvYF(by_symbol, _bars()), finnhub=None))
    res = asyncio.run(fn.execute(AAPL, peers=["MSFT", "GOOG", "AMZN"]))
    sentiment = res.data["sentiment"]
    assert sentiment["headline_count"] == 5
    assert sentiment["status"] == "ok"
