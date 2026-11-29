"""DES overview blocks: key stats, short interest, ownership, verdicts, sector KPIs, filings.

Pins the honesty rules for Phase A: missing provider fields are omitted or reported as
unavailable (never zero-filled), every verdict lists its inputs and thresholds, and the
SEC filings call is mocked. No network.
"""

from __future__ import annotations

import asyncio
from typing import Any

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.core.refdata import ReferenceData
from showme.engine.functions.equity.des import DESFunction
from showme.engine.functions.equity.des_overview import (
    VERDICT_THRESHOLDS,
    build_filings,
    build_key_stats,
    build_ownership,
    build_sector_metrics,
    build_short_interest,
    build_verdicts,
    sector_kind,
)

AS_OF = "2026-11-29T00:00:00+00:00"


def _verdict(verdicts: list[dict[str, Any]], dimension: str) -> dict[str, Any]:
    return next(v for v in verdicts if v["dimension"] == dimension)


def _items(block: dict[str, Any]) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for group in block["groups"]:
        for item in group["items"]:
            out[item["key"]] = item
    return out


# ---------------------------------------------------------------- registration

def test_des_is_registered_so_the_app_can_route_it() -> None:
    assert FunctionRegistry.get("DES") is not None


# ---------------------------------------------------------------- key stats

def test_key_stats_keep_only_returned_fields_with_units() -> None:
    raw = {
        "trailingPE": 28.5,
        "priceToBook": 40.0,
        "profitMargins": 0.25,
        "revenueGrowth": 0.08,
        "debtToEquity": 150.0,
        "currentRatio": 1.1,
        "trailingAnnualDividendYield": 0.0045,
        "exDividendDate": 1_731_000_000,
        "averageVolume": 0,  # zero is a placeholder for volume
    }
    block = build_key_stats(raw, as_of=AS_OF)
    items = _items(block)

    assert items["trailingPE"]["value"] == 28.5 and items["trailingPE"]["unit"] == "x"
    assert items["profitMargins"]["unit"] == "pct"
    assert items["debtToEquity"]["value"] == 1.5  # percent-form converted to a ratio
    assert items["dividendYield"]["value"] == 0.0045
    assert items["exDividendDate"]["unit"] == "date"
    assert items["exDividendDate"]["value"].startswith("2024-11-")
    # Fields the provider did not return are omitted, never rendered as zero or dash.
    assert "forwardPE" not in items
    assert "averageVolume" not in items
    assert "enterpriseValue" not in items
    assert block["source"] == "yfinance" and block["as_of"] == AS_OF


def test_key_stats_drops_empty_groups() -> None:
    block = build_key_stats({"trailingPE": 12.0}, as_of=AS_OF)
    assert [g["id"] for g in block["groups"]] == ["valuation"]


def test_dividend_yield_falls_back_to_percent_form() -> None:
    block = build_key_stats({"dividendYield": 2.5}, as_of=AS_OF)
    assert _items(block)["dividendYield"]["value"] == 0.025


# ---------------------------------------------------------------- short interest

def test_short_interest_unavailable_when_provider_has_no_fields() -> None:
    block = build_short_interest({"trailingPE": 10.0}, as_of=AS_OF)
    assert block["status"] == "unavailable"
    assert "did not return" in block["reason"]


def test_short_interest_reports_settlement_date_and_provider_days_to_cover() -> None:
    raw = {
        "shortPercentOfFloat": 0.082,
        "sharesShort": 12_000_000,
        "shortRatio": 3.4,
        "dateShortInterest": 1_732_838_400,
    }
    block = build_short_interest(raw, as_of=AS_OF)
    assert block["status"] == "ok"
    assert block["short_percent_of_float"] == 0.082
    assert block["days_to_cover"] == 3.4
    assert block["days_to_cover_basis"] == "provider"
    assert block["settlement_date"] is not None
    assert block["settlement_date_note"] is None


def test_short_interest_values_without_settlement_date_are_withheld() -> None:
    # Honesty rule: a short-interest value that cannot be dated is not shown.
    raw = {"sharesShort": 5_000_000, "averageVolume": 1_000_000}
    block = build_short_interest(raw, as_of=AS_OF)
    assert block["status"] == "unavailable"
    assert "withheld" in block["reason"]
    assert "days_to_cover" not in block


def test_short_interest_days_to_cover_is_computed_and_labelled_when_provider_omits_it() -> None:
    raw = {"sharesShort": 5_000_000, "averageVolume": 1_000_000, "dateShortInterest": 1_732_838_400}
    block = build_short_interest(raw, as_of=AS_OF)
    assert block["days_to_cover"] == 5.0
    assert block["days_to_cover_basis"].startswith("computed")
    assert block["settlement_date"] is not None
    assert block["settlement_date_note"] is None


# ---------------------------------------------------------------- ownership

def test_ownership_splits_insiders_institutions_and_remainder() -> None:
    block = build_ownership(
        {"heldPercentInsiders": 0.05, "heldPercentInstitutions": 0.60, "floatShares": 900, "sharesOutstanding": 1000},
        as_of=AS_OF,
    )
    assert block is not None
    assert block["insiders_pct"] == 0.05
    assert block["institutions_pct"] == 0.60
    assert abs(block["other_pct"] - 0.35) < 1e-12
    assert block["float_pct_of_shares_out"] == 0.9


def test_ownership_is_none_without_provider_percentages() -> None:
    assert build_ownership({"trailingPE": 9.0}, as_of=AS_OF) is None


def test_ownership_drops_out_of_range_values() -> None:
    block = build_ownership({"heldPercentInsiders": 1.7, "heldPercentInstitutions": 0.4}, as_of=AS_OF)
    assert block is not None
    assert block["insiders_pct"] is None
    assert block["other_pct"] is None


# ---------------------------------------------------------------- verdicts

def test_every_verdict_lists_inputs_and_thresholds() -> None:
    verdicts = build_verdicts({"revenueGrowth": 0.2, "earningsGrowth": 0.3})
    assert [v["dimension"] for v in verdicts] == [
        "growth", "profitability", "financial_health", "valuation", "risk", "sentiment",
    ]
    for verdict in verdicts:
        assert "inputs" in verdict and "rules" in verdict
    growth = _verdict(verdicts, "growth")
    assert growth["verdict"] == "STRONG"
    assert growth["tone"] == "positive"
    assert all("threshold" in rule for rule in growth["rules"])
    assert {i["key"] for i in growth["inputs"]} == {"revenueGrowth", "earningsGrowth"}


def test_missing_inputs_give_not_enough_data_not_a_verdict() -> None:
    verdicts = build_verdicts({})
    for verdict in verdicts:
        assert verdict["verdict"] is None
        assert verdict["tone"] == "neutral"
        assert "Not enough data" in verdict["reason"]


def test_growth_contracting_and_mixed() -> None:
    assert _verdict(build_verdicts({"revenueGrowth": -0.04, "earningsGrowth": -0.1}), "growth")["verdict"] == "CONTRACTING"
    assert _verdict(build_verdicts({"revenueGrowth": 0.2, "earningsGrowth": -0.01}), "growth")["verdict"] == "MIXED"


def test_profitability_loss_making_and_excellent() -> None:
    loss = _verdict(build_verdicts({"profitMargins": -0.02, "returnOnEquity": 0.05}), "profitability")
    assert loss["verdict"] == "LOSS-MAKING"
    top = _verdict(build_verdicts({"profitMargins": 0.25, "returnOnEquity": 0.3}), "profitability")
    assert top["verdict"] == "EXCELLENT"
    thin = _verdict(build_verdicts({"profitMargins": 0.03}), "profitability")
    assert thin["verdict"] == "THIN"


def test_profitability_uses_roe_only_and_says_so() -> None:
    verdict = _verdict(build_verdicts({"returnOnEquity": 0.2}), "profitability")
    assert verdict["verdict"] == "SOLID"
    assert "no net margin" in verdict["reason"]


def test_financial_health_burning_cash_leveraged_tight_sound() -> None:
    assert _verdict(build_verdicts({"freeCashflow": -1e6}), "financial_health")["verdict"] == "BURNING CASH"
    assert _verdict(build_verdicts({"debtToEquity": 250.0, "freeCashflow": 5e6}), "financial_health")["verdict"] == "LEVERAGED"
    assert _verdict(build_verdicts({"currentRatio": 0.8, "debtToEquity": 50.0}), "financial_health")["verdict"] == "TIGHT LIQUIDITY"
    assert _verdict(build_verdicts({"debtToEquity": 40.0, "currentRatio": 2.0}), "financial_health")["verdict"] == "SOUND"


def test_valuation_bands_and_negative_earnings() -> None:
    assert _verdict(build_verdicts({"trailingPE": 12.0}), "valuation")["verdict"] == "CHEAP"
    assert _verdict(build_verdicts({"trailingPE": 20.0}), "valuation")["verdict"] == "FAIR"
    assert _verdict(build_verdicts({"trailingPE": 30.0}), "valuation")["verdict"] == "STRETCHED"
    assert _verdict(build_verdicts({"trailingPE": 60.0}), "valuation")["verdict"] == "EXPENSIVE"
    neg = _verdict(build_verdicts({"trailingPE": -4.0}), "valuation")
    assert neg["verdict"] == "NEGATIVE EARNINGS"
    fwd = _verdict(build_verdicts({"forwardPE": 18.0}), "valuation")
    assert fwd["verdict"] == "FAIR"
    assert "forward" in fwd["reason"]


def test_risk_bands_and_heavy_short_interest_raises_the_read() -> None:
    assert _verdict(build_verdicts({"beta": 0.5}), "risk")["verdict"] == "LOW"
    assert _verdict(build_verdicts({"beta": 1.0}), "risk")["verdict"] == "MODERATE"
    assert _verdict(build_verdicts({"beta": 1.8}), "risk")["verdict"] == "HIGH"
    bumped = _verdict(build_verdicts({"beta": 0.5, "shortPercentOfFloat": 0.15}), "risk")
    assert bumped["verdict"] == "ELEVATED"
    assert "short interest" in bumped["reason"]


def test_sentiment_uses_analyst_mean_and_flags_thin_coverage() -> None:
    bull = _verdict(build_verdicts({"recommendationMean": 1.8, "numberOfAnalystOpinions": 12}), "sentiment")
    assert bull["verdict"] == "BULLISH"
    thin = _verdict(build_verdicts({"recommendationMean": 2.9, "numberOfAnalystOpinions": 1}), "sentiment")
    assert thin["verdict"] == "NEUTRAL"
    assert "thin" in thin["reason"]
    bear = _verdict(build_verdicts({"recommendationMean": 4.2}), "sentiment")
    assert bear["verdict"] == "NEGATIVE"


def test_thresholds_are_the_documented_single_source() -> None:
    assert VERDICT_THRESHOLDS["growth_strong"] == 0.15
    assert VERDICT_THRESHOLDS["short_heavy"] == 0.10


# ---------------------------------------------------------------- sector metrics

def test_sector_kind_routes_banks_insurers_reits_and_software() -> None:
    assert sector_kind("Financial Services", "Banks—Regional") == "banks"
    assert sector_kind("Financial Services", "Insurance—Life") == "insurance"
    assert sector_kind("Real Estate", "REIT—Office") == "reit"
    assert sector_kind("Technology", "Software—Application") == "software"
    assert sector_kind("Healthcare", "Biotechnology") is None


def test_bank_block_shows_reported_kpis_and_omits_nim_and_efficiency() -> None:
    block = build_sector_metrics(
        {"priceToBook": 1.3, "returnOnEquity": 0.14},
        sector="Financial Services", industry="Banks—Regional", as_of=AS_OF,
    )
    assert block is not None
    keys = [m["key"] for m in block["metrics"]]
    assert keys == ["priceToBook", "returnOnEquity"]
    assert "netInterestMargin" not in keys and "efficiencyRatio" not in keys


def test_reit_without_ffo_gets_no_card() -> None:
    assert build_sector_metrics(
        {"priceToBook": 2.0, "dividendYield": 0.04},
        sector="Real Estate", industry="REIT—Retail", as_of=AS_OF,
    ) is None


def test_software_rule_of_40_is_computed_from_both_inputs() -> None:
    block = build_sector_metrics(
        {"revenueGrowth": 0.25, "ebitdaMargins": 0.2, "enterpriseToRevenue": 9.0},
        sector="Technology", industry="Software—Application", as_of=AS_OF,
    )
    assert block is not None
    rule = next(m for m in block["metrics"] if m["key"] == "rule_of_40")
    assert abs(rule["value"] - 0.45) < 1e-12
    assert rule["passes"] is True
    assert rule["basis"] == "computed"
    assert len(rule["inputs"]) == 2


def test_software_without_inputs_has_no_block() -> None:
    assert build_sector_metrics({}, sector="Technology", industry="Software—Application", as_of=AS_OF) is None


# ---------------------------------------------------------------- filings

def test_filings_are_grouped_with_index_links() -> None:
    rows = [
        {"form": "10-K", "filingDate": "2026-02-10", "reportDate": "2025-12-31", "accession": "0000320193-26-000010", "primaryDocDescription": "10-K"},
        {"form": "10-Q", "filingDate": "2026-05-01", "reportDate": "2026-03-31", "accession": "0000320193-26-000050"},
        {"form": "DEF 14A", "filingDate": "2026-01-05", "reportDate": None, "accession": "0000320193-26-000002"},
        {"form": "S-3", "filingDate": "2025-11-01", "reportDate": None, "accession": "0000320193-25-000099"},
        {"form": "8-K", "filingDate": "2026-04-01", "reportDate": None, "accession": "0000320193-26-000070"},
    ]
    block = build_filings(rows, cik="320193", as_of=AS_OF)
    assert block["status"] == "ok"
    ids = [g["id"] for g in block["groups"]]
    assert ids == ["annual", "quarterly", "proxy", "registration"]  # 8-K is not a periodic class
    annual = block["groups"][0]["rows"][0]
    assert annual["form"] == "10-K"
    assert annual["period_end"] == "2025-12-31"
    assert annual["url"] == "https://www.sec.gov/Archives/edgar/data/320193/000032019326000010/"


def test_filings_empty_when_only_current_reports_exist() -> None:
    block = build_filings([{"form": "8-K", "accession": "x"}], cik="1", as_of=AS_OF)
    assert block["status"] == "empty"
    assert block["groups"] == []


# ---------------------------------------------------------------- end to end

class _Provider:
    def __init__(self, payload: Any) -> None:
        self._payload = payload

    async def fetch(self, request: Any) -> Any:  # noqa: ARG002
        return self._payload


class _FakeFinra:
    """Stands in for FINRAShortInterest: one listed symbol, dated settlement."""

    def __init__(self, result: dict[str, Any] | None = None) -> None:
        self._result = result or {
            "status": "ok",
            "symbol": "BANK",
            "settlement_date": "2026-11-13",
            "source": "FINRA consolidated short interest",
            "source_url": "https://cdn.finra.org/equity/otcmarket/biweekly/shrt20261113.csv",
            "shares_short": 50_000,
            "shares_short_prior": 40_000,
            "average_daily_volume": 25_000,
            "days_to_cover_published": None,
            "reason": None,
        }

    async def short_interest_for(self, symbol: str, *, today: Any = None) -> dict[str, Any]:  # noqa: ARG002
        return dict(self._result)


class _FakeSEC:
    def __init__(self, *, cik: str | None = "320193", rows: list[dict[str, Any]] | None = None, fail: bool = False) -> None:
        self._cik = cik
        self._rows = rows or []
        self._fail = fail
        self.calls: list[str] = []

    async def cik_for(self, ticker: str) -> str | None:
        self.calls.append(f"cik:{ticker}")
        if self._fail:
            raise RuntimeError("sec down")
        return self._cik

    async def recent_filings(self, cik: str, *, form: str | None = None, limit: int = 40) -> list[dict[str, Any]]:  # noqa: ARG002
        self.calls.append(f"filings:{cik}:{limit}")
        return self._rows


def _bank_instrument() -> Instrument:
    return Instrument(symbol="BANK", asset_class=AssetClass.EQUITY, exchange="NYQ", currency="USD", name="Bank Corp")


def _bank_rd() -> ReferenceData:
    raw = {
        "shortName": "Bank Corp",
        "trailingPE": 11.5,
        "priceToBook": 1.2,
        "returnOnEquity": 0.13,
        "profitMargins": 0.22,
        "revenueGrowth": 0.06,
        "earningsGrowth": 0.09,
        "beta": 0.9,
        "heldPercentInsiders": 0.01,
        "heldPercentInstitutions": 0.7,
        "shortPercentOfFloat": 0.02,
        "sharesOutstanding": 1_000_000,
        "floatShares": 800_000,
        "averageVolume": 500_000,
    }
    return ReferenceData(
        symbol="BANK",
        name="Bank Corp",
        source="yfinance",
        sector="Financial Services",
        industry="Banks—Regional",
        market_cap=5e9,
        extras={"raw": raw},
    )


def test_des_execute_attaches_overview_blocks_and_filings() -> None:
    fn = DESFunction()
    sec = _FakeSEC(rows=[{"form": "10-K", "filingDate": "2026-02-10", "reportDate": "2025-12-31", "accession": "000000000126000001"}])
    fn.deps = FunctionDeps(yfinance=_Provider(_bank_rd()), sec_edgar=sec, finra_short_interest=_FakeFinra())

    result = asyncio.run(fn.execute(_bank_instrument()))
    data = result.data
    assert data["key_stats"]["groups"][0]["id"] == "valuation"
    assert _items(data["key_stats"])["trailingPE"]["value"] == 11.5
    assert data["short_interest"]["status"] == "ok"
    assert data["short_interest"]["source"] == "FINRA consolidated short interest"
    assert data["short_interest"]["settlement_date"] == "2026-11-13"
    assert data["ownership"]["institutions_pct"] == 0.7
    assert [v["dimension"] for v in data["verdicts"]] == [
        "growth", "profitability", "financial_health", "valuation", "risk", "sentiment",
    ]
    assert data["sector_metrics"]["kind"] == "banks"
    assert data["filings"]["status"] == "ok"
    assert data["filings"]["groups"][0]["id"] == "annual"
    # Raw provider blob is still stripped from the wire payload.
    assert "raw" not in (data.get("extras") or {})


def test_des_filings_unavailable_state_when_sec_fails() -> None:
    fn = DESFunction()
    fn.deps = FunctionDeps(yfinance=_Provider(_bank_rd()), sec_edgar=_FakeSEC(fail=True))

    data = asyncio.run(fn.execute(_bank_instrument())).data
    assert data["filings"]["status"] == "unavailable"
    assert "did not answer" in data["filings"]["reason"]
    assert data["filings"]["groups"] == []


def test_des_without_sec_registrant_says_so() -> None:
    fn = DESFunction()
    fn.deps = FunctionDeps(yfinance=_Provider(_bank_rd()), sec_edgar=_FakeSEC(cik=None))

    data = asyncio.run(fn.execute(_bank_instrument())).data
    assert data["filings"]["status"] == "unavailable"
    assert "CIK" in data["filings"]["reason"]


def test_des_ownership_and_sector_blocks_omitted_when_provider_lacks_them() -> None:
    rd = ReferenceData(
        symbol="BANK",
        name="Bank Corp",
        source="yfinance",
        sector="Healthcare",
        industry="Biotechnology",
        market_cap=1e9,
        extras={"raw": {"trailingPE": 20.0}},
    )
    fn = DESFunction()
    fn.deps = FunctionDeps(yfinance=_Provider(rd), sec_edgar=_FakeSEC(rows=[]))

    data = asyncio.run(fn.execute(_bank_instrument())).data
    assert "ownership" not in data
    assert "sector_metrics" not in data
    assert data["short_interest"]["status"] == "unavailable"
    assert _verdict(data["verdicts"], "valuation")["verdict"] == "FAIR"


def test_des_index_skips_overview_blocks() -> None:
    rd = ReferenceData(symbol="^GSPC", name="S&P 500", source="yfinance", extras={"raw": {"trailingPE": 20.0}})
    fn = DESFunction()
    fn.deps = FunctionDeps(yfinance=_Provider(rd))
    instrument = Instrument(symbol="^GSPC", asset_class=AssetClass.INDEX, exchange="SNP", currency="USD", name="S&P 500")

    data = asyncio.run(fn.execute(instrument)).data
    assert "verdicts" not in data
    assert "key_stats" not in data


# ---------------------------------------------------------------- FINRA settlement file

from datetime import date as _date
from pathlib import Path as _Path

import httpx

from showme.engine.data_sources.equity import finra_short_interest as finra_mod

_FINRA_FIX = _Path(__file__).parent / "fixtures" / "finra" / "shrt20251215_excerpt.csv"
_FINRA_URL = "https://cdn.finra.org/equity/otcmarket/biweekly/shrt20251215.csv"


def _finra_transport():
    """Serves the recorded settlement file for 2025-12-15 and 404 for every other date."""
    body = _FINRA_FIX.read_bytes()

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/shrt20251215.csv"):
            return httpx.Response(200, content=body)
        return httpx.Response(404)

    return httpx.MockTransport(handler)


def test_finra_file_parses_the_recorded_layout_and_keeps_only_dated_rows():
    rows = finra_mod.parse_short_interest_file(_FINRA_FIX.read_text(encoding="utf-8"))
    by_symbol = {r["symbol"]: r for r in rows}
    assert by_symbol["DAY"]["settlement_date"] == "2025-12-15"
    assert by_symbol["DAY"]["shares_short"] == 10_057_863
    assert by_symbol["DAY"]["shares_short_prior"] == 5_463_315
    assert by_symbol["DAY"]["average_daily_volume"] == 4_488_883
    assert by_symbol["DAY"]["days_to_cover"] == 2.24
    assert set(by_symbol) == {"A", "AAPL", "DAY", "MSFT", "BRKB"}


def test_finra_symbol_matching_ignores_share_class_punctuation():
    assert finra_mod.normalize_symbol("BRK-B") == "BRKB"
    assert finra_mod.normalize_symbol("brk.b") == "BRKB"


def test_finra_candidate_settlement_dates_are_weekdays_on_or_before_today_newest_first():
    dates = finra_mod.candidate_settlement_dates(_date(2025, 12, 20))
    assert dates[0] == _date(2025, 12, 15)  # settlement dates fall on the 15th and month end, not any day
    assert _date(2025, 12, 15) in dates
    assert all(d.weekday() < 5 and d <= _date(2025, 12, 20) for d in dates)
    assert dates == sorted(dates, reverse=True)


def test_finra_lookup_reports_settlement_date_source_and_published_days_to_cover():
    source = finra_mod.FINRAShortInterest(transport=_finra_transport())
    result = asyncio.run(source.short_interest_for("DAY", today=_date(2025, 12, 20)))
    assert result["status"] == "ok"
    assert result["settlement_date"] == "2025-12-15"
    assert result["source_url"] == _FINRA_URL
    assert result["shares_short"] == 10_057_863
    assert result["days_to_cover_published"] == 2.24


def test_finra_lookup_for_a_symbol_the_file_does_not_list_is_not_listed_not_zero():
    source = finra_mod.FINRAShortInterest(transport=_finra_transport())
    result = asyncio.run(source.short_interest_for("ZZZZ", today=_date(2025, 12, 20)))
    assert result["status"] == "not_listed"
    assert result["settlement_date"] == "2025-12-15"
    assert result["shares_short"] is None
    assert "not listed" in result["reason"]


def test_finra_lookup_when_the_cdn_cannot_be_reached_says_unavailable():
    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("no route", request=request)

    source = finra_mod.FINRAShortInterest(transport=httpx.MockTransport(boom))
    result = asyncio.run(source.short_interest_for("DAY", today=_date(2025, 12, 20)))
    assert result["status"] == "unavailable"
    assert result["settlement_date"] is None
    assert "finra_short_interest" in result["reason"]


def _finra_ok(**over):
    base = {
        "status": "ok", "symbol": "DAY", "settlement_date": "2025-12-15",
        "source": "FINRA consolidated short interest", "source_url": _FINRA_URL,
        "shares_short": 10_000_000, "shares_short_prior": 5_000_000,
        "average_daily_volume": 4_000_000, "days_to_cover_published": 2.5, "reason": None,
    }
    return base | over


def test_short_interest_from_finra_uses_its_settlement_date_as_the_as_of_and_the_float_for_percent():
    raw = {"floatShares": 40_000_000}
    block = build_short_interest(raw, as_of="2025-12-20T00:00:00+00:00", finra=_finra_ok())
    assert block["status"] == "ok"
    assert block["source"] == "FINRA consolidated short interest"
    assert block["settlement_date"] == "2025-12-15"
    assert block["short_percent_of_float"] == 0.25  # 10M shares short / 40M float
    assert block["days_to_cover"] == 2.5 and block["days_to_cover_basis"].startswith("FINRA published")
    assert block["shares_short_prior_month"] == 5_000_000
    assert block["is_stale"] is False and block["age_days"] == 5


def test_stale_finra_settlement_date_is_flagged_and_still_dated():
    block = build_short_interest({"floatShares": 40_000_000}, as_of=AS_OF, finra=_finra_ok())
    assert block["status"] == "ok"
    assert block["settlement_date"] == "2025-12-15"  # never shown without it
    assert block["is_stale"] is True
    assert block["stale_after_days"] == 45
    assert block["age_days"] > 45


def test_finra_days_to_cover_is_computed_and_labelled_when_not_published():
    finra = _finra_ok(days_to_cover_published=None)
    block = build_short_interest({"floatShares": 40_000_000}, as_of="2025-12-20T00:00:00+00:00", finra=finra)
    assert block["days_to_cover"] == 2.5  # 10M short / 4M average daily volume
    assert block["days_to_cover_basis"].startswith("computed")


def test_finra_percent_is_withheld_when_float_is_missing_or_shorts_exceed_it():
    no_float = build_short_interest({}, as_of=AS_OF, finra=_finra_ok())
    assert no_float["short_percent_of_float"] is None
    assert "float" in no_float["short_percent_note"]
    over = build_short_interest({"floatShares": 5_000_000}, as_of=AS_OF, finra=_finra_ok())
    assert over["short_percent_of_float"] is None
    assert "exceed" in over["short_percent_note"]


def test_missing_symbol_in_finra_falls_back_to_a_dated_provider_value_and_says_so():
    not_listed = {"status": "not_listed", "settlement_date": "2025-12-15", "reason": "ZZZ is not listed"}
    raw = {"shortPercentOfFloat": 0.05, "dateShortInterest": 1_732_838_400, "sharesShort": 2_000_000}
    block = build_short_interest(raw, as_of=AS_OF, finra=not_listed)
    assert block["status"] == "ok"
    assert block["source"] == "yfinance (fallback)"
    assert block["settlement_date"] is not None
    assert block["primary_source"]["status"] == "not_listed"


def test_missing_symbol_with_no_dated_fallback_is_unavailable_not_zero():
    not_listed = {"status": "not_listed", "settlement_date": "2025-12-15", "reason": "ZZZ is not listed"}
    block = build_short_interest({"sharesShort": 2_000_000}, as_of=AS_OF, finra=not_listed)
    assert block["status"] == "unavailable"
    assert block.get("short_percent_of_float") is None
    assert block["primary_source"]["status"] == "not_listed"


class _FinraDown:
    async def short_interest_for(self, symbol: str, *, today: Any = None) -> dict[str, Any]:  # noqa: ARG002
        raise RuntimeError("cdn timeout")


def test_des_names_the_finra_source_when_it_does_not_answer_and_no_fallback_is_dated():
    rd = _bank_rd()
    rd.extras["raw"].pop("shortPercentOfFloat", None)
    rd.extras["raw"].pop("sharesShort", None)
    fn = DESFunction()
    fn.deps = FunctionDeps(yfinance=_Provider(rd), sec_edgar=_FakeSEC(rows=[]), finra_short_interest=_FinraDown())
    block = asyncio.run(fn.execute(_bank_instrument())).data["short_interest"]
    assert block["status"] == "unavailable"
    assert "did not answer" in block["primary_source"]["reason"]
