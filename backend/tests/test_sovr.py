"""SOVR — Sovereign Monitor. The network is always mocked (FRED, ECB and Wikipedia).

Covers the spread arithmetic and the 62-day pairing rule, gaps instead of zeros, the ratings
wikitext parser (dash cells, templates, references, unknown scale values), the CDS unavailable
state, the live=false path and registration.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro import govdata_adapter as gd
from showme.engine.data_sources.macro import sovereign_adapter as sov
from showme.engine.functions.macro.sovr import BENCHMARKS, SOVRFunction, _normalise_countries


@pytest.fixture(autouse=True)
def _isolated_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gd, "CACHE_DIR", tmp_path / "cache")


@pytest.fixture(autouse=True)
def _no_live_curves(monkeypatch: pytest.MonkeyPatch) -> None:
    """The sovereign curve sources (added with the SOVR curves view) never reach the network in tests."""
    from showme.engine.data_sources.macro import sovereign_curve_adapter as cv

    async def offline(*_args: Any, **_kwargs: Any) -> tuple[None, str]:
        return None, "offline test"

    for name in ("fetch_us_curve", "fetch_ecb_aaa_curve", "fetch_jgb_curve", "fetch_boc_curve"):
        monkeypatch.setattr(cv, name, offline)


def _series_map() -> dict[str, list[tuple[str, float]]]:
    """Monthly observations keyed by FRED series id. Dates are fixed fixtures, not market data."""
    return {
        "IRLTLT01USM156N": [("2026-08-01", 4.10), ("2026-09-01", 4.20)],
        "IRLTLT01DEM156N": [("2026-08-01", 2.50), ("2026-09-01", 2.60)],
        "IRLTLT01JPM156N": [("2026-09-01", 1.40)],
        "IRLTLT01CNM156N": [("2026-01-01", 2.00)],  # stale: more than 62 days behind the others
        "IRLTLT01GBM156N": [("2026-09-01", 4.50)],
        "IRLTLT01FRM156N": [("2026-09-01", 3.10)],
    }


def _install_fakes(monkeypatch: pytest.MonkeyPatch, series: dict[str, list[tuple[str, float]]] | None = None,
                   ratings_page: dict[str, Any] | None = None, ratings_error: str | None = None,
                   ecb: list[tuple[str, float]] | None = None, calls: list[str] | None = None) -> None:
    table = series if series is not None else _series_map()

    async def fake_fred(series_id: str, lookback_days: int) -> tuple[Any, str | None]:
        if calls is not None:
            calls.append(series_id)
        if series_id in table:
            return table[series_id], None
        return None, f"FRED has no observations for {series_id}"

    async def fake_ecb(last_n: int) -> tuple[Any, str | None]:
        return (ecb, None) if ecb is not None else (None, "ECB HTTP 503")

    async def fake_ratings() -> tuple[Any, str | None]:
        if ratings_error is not None:
            return None, ratings_error
        return ratings_page, None

    monkeypatch.setattr(sov, "fetch_fred_series", fake_fred)
    monkeypatch.setattr(sov, "fetch_ecb_aaa_10y", fake_ecb)
    monkeypatch.setattr(sov, "fetch_ratings_page", fake_ratings)


RATINGS_WIKITEXT = """
Some intro text.
{| class="wikitable sortable"
|+ Sovereign ratings
|-
! Country !! S&P !! Moody's !! Fitch !! DBRS
|-
| [[United States]] || {{sort|13|AA+}} || Aaa || AA+ || AAA
|-
| [[Germany]]<ref>Source note</ref> || AAA || Aaa || AAA || AAA
|-
| style="text-align:left" | [[Japan]] || A+ (stable) || A1 || A || —
|-
| Turkey || BB- || Ba3 || BB- || not rated here either way
|-
| Atlantis || AA || Aa1 || AA || AA
|}
"""


def test_gov_sovr_are_registered() -> None:
    assert FunctionRegistry.get("SOVR") is SOVRFunction
    assert SOVRFunction.description


def test_ratings_table_parser_reads_grades_and_gaps() -> None:
    rows, error = sov.parse_rating_table(RATINGS_WIKITEXT)
    assert error is None
    by_name = {r["country"]: r for r in rows}
    assert by_name["United States"]["sp"] == "AA+"
    assert by_name["United States"]["moodys"] == "Aaa"
    assert by_name["Germany"]["sp"] == "AAA"          # the reference tag is removed, the grade kept
    assert by_name["Japan"]["sp"] == "A+"             # trailing words dropped
    assert by_name["Japan"]["dbrs"] is None           # a dash is a gap
    assert by_name["Turkey"]["dbrs"] is None          # prose is not a grade
    assert by_name["Turkey"]["moodys"] == "Ba3"


def test_ratings_parser_rejects_unrecognised_layout() -> None:
    rows, error = sov.parse_rating_table("{| class=x\n|-\n| a || b\n|}")
    assert rows == []
    assert error is not None


def test_country_name_matching_uses_aliases() -> None:
    assert sov.match_country("Türkiye") == "TUR"
    assert sov.match_country("The United States") == "USA"
    assert sov.match_country("Atlantis") is None


def test_ecb_csv_skips_blank_observations() -> None:
    text = "KEY,TIME_PERIOD,OBS_VALUE\nX,2026-09-28,3.11\nX,2026-09-29,\nX,2026-09-30,3.09\n"
    assert sov.parse_ecb_csv(text) == [("2026-09-28", 3.11), ("2026-09-30", 3.09)]


def test_default_set_computes_yields_and_spreads(monkeypatch: pytest.MonkeyPatch) -> None:
    _install_fakes(monkeypatch, ratings_page={"title": "t", "revid": 42, "wikitext": RATINGS_WIKITEXT,
                                              "retrieved": "2026-11-29"}, ecb=[("2026-09-01", 2.9)])
    result = asyncio.run(SOVRFunction().execute())
    data = result.data
    assert data["status"] in ("ok", "partial")
    by_iso = {r["iso3"]: r for r in data["countries"]}
    usa = by_iso["USA"]
    assert usa["yield_10y_pct"] == pytest.approx(4.2)
    assert usa["yield_as_of"] == "2026-09-01"
    assert usa["spreads_bp"]["DEU"] == pytest.approx(160.0)   # (4.20 - 2.60) * 100 basis points
    deu = by_iso["DEU"]
    assert deu["spreads_bp"]["DEU"] is None                   # a country is not compared with itself
    assert deu["spreads_bp"]["USA"] == pytest.approx(-160.0)
    # China's last observation is months older than the others: the spread is null, not a number.
    assert by_iso["USA"]["spreads_bp"]["CHN"] is None
    assert data["benchmarks"][-1]["iso3"] == "EA-AAA"
    assert data["benchmarks"][-1]["yield_10y_pct"] == pytest.approx(2.9)


def test_countries_without_a_series_are_gaps_with_reason(monkeypatch: pytest.MonkeyPatch) -> None:
    _install_fakes(monkeypatch, ratings_page=None, ratings_error="unreachable (ConnectError)")
    result = asyncio.run(SOVRFunction().execute(countries="USA,TUR"))
    data = result.data
    tur = next(r for r in data["countries"] if r["iso3"] == "TUR")
    assert tur["yield_10y_pct"] is None
    assert tur["yield_gap_reason"].startswith("FRED has no observations")
    usa = next(r for r in data["countries"] if r["iso3"] == "USA")
    assert usa["yield_10y_pct"] == pytest.approx(4.2)
    assert data["status"] == "partial"
    assert data["reason"].startswith("1 of 2 countries")


def test_all_yields_missing_is_provider_unavailable(monkeypatch: pytest.MonkeyPatch) -> None:
    _install_fakes(monkeypatch, series={}, ratings_error="unreachable (ReadTimeout)")
    result = asyncio.run(SOVRFunction().execute(countries=["USA"]))
    data = result.data
    assert data["status"] == "provider_unavailable"
    assert data["countries"][0]["yield_10y_pct"] is None
    assert data["as_of"] is None
    assert result.sources == []


def test_ratings_unavailable_leaves_rating_null_and_says_why(monkeypatch: pytest.MonkeyPatch) -> None:
    _install_fakes(monkeypatch, ratings_error="HTTP 500")
    data = asyncio.run(SOVRFunction().execute(countries="USA")).data
    assert data["countries"][0]["rating"] is None
    assert data["ratings"]["status"] == "unavailable"
    assert "HTTP 500" in data["ratings"]["reason"]


def test_ratings_for_countries_outside_selection_are_ignored(monkeypatch: pytest.MonkeyPatch) -> None:
    _install_fakes(monkeypatch, ratings_page={"title": "t", "revid": 1, "wikitext": RATINGS_WIKITEXT,
                                              "retrieved": "2026-11-29"})
    data = asyncio.run(SOVRFunction().execute(countries="CAN")).data
    assert data["ratings"]["status"] == "no_match"
    assert data["countries"][0]["rating"] is None


def test_cds_is_always_unavailable_and_never_a_number(monkeypatch: pytest.MonkeyPatch) -> None:
    _install_fakes(monkeypatch, ratings_page={"title": "t", "revid": 1, "wikitext": RATINGS_WIKITEXT,
                                              "retrieved": "2026-11-29"})
    data = asyncio.run(SOVRFunction().execute(countries="DEU")).data
    row = data["countries"][0]
    assert row["cds_bp"] is None
    assert row["cds_status"] == "unavailable"
    assert data["cds"]["status"] == "unavailable"
    assert "not a market quote" in data["cds"]["reason"]


def test_history_points_are_epoch_ms_and_capped(monkeypatch: pytest.MonkeyPatch) -> None:
    long_series = {"IRLTLT01USM156N": [(f"2025-{m:02d}-01", 4.0 + m / 100) for m in range(1, 13)]
                   + [(f"2026-{m:02d}-01", 4.2) for m in range(1, 4)]}
    _install_fakes(monkeypatch, series=long_series, ratings_error="x")
    data = asyncio.run(SOVRFunction().execute(countries="USA", history_months=12)).data
    points = data["history"][0]["points"]
    assert len(points) == 12
    assert isinstance(points[0]["t"], int)
    assert points[-1]["v"] == pytest.approx(4.2)


def test_live_off_requests_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[str] = []
    _install_fakes(monkeypatch, calls=calls)
    result = asyncio.run(SOVRFunction().execute(live=False))
    assert calls == []
    assert result.data["status"] == "not_requested"
    assert all(r["yield_10y_pct"] is None for r in result.data["countries"])
    assert result.metadata["live"] is False


def test_unknown_countries_are_ignored_with_warning() -> None:
    selected, warnings = _normalise_countries("usa, ZZZ, deu, USA")
    assert selected == ["USA", "DEU"]
    assert any("ZZZ" in w for w in warnings)
    all_codes, warn_all = _normalise_countries(None)
    assert len(all_codes) == len(sov.COUNTRIES)
    assert warn_all == []


def test_benchmarks_are_always_fetched_for_spreads(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[str] = []
    _install_fakes(monkeypatch, calls=calls, ratings_error="x")
    asyncio.run(SOVRFunction().execute(countries="FRA"))
    for series_id in ("IRLTLT01FRM156N", "IRLTLT01DEM156N", "IRLTLT01USM156N", "IRLTLT01JPM156N", "IRLTLT01CNM156N"):
        assert series_id in calls
    assert set(BENCHMARKS) == {"DEU", "USA", "JPN", "CHN"}


def test_sovr_answers_within_budget_and_names_late_sources(monkeypatch):
    # Cold FRED cache: a slow country must not time out the whole pane.
    import asyncio as _asyncio

    import showme.engine.functions.macro.sovr as sovr_mod

    monkeypatch.setattr(sovr_mod, "SOURCE_BUDGET_S", 0.3)

    async def slow_series(series_id, lookback_days):
        if series_id.startswith("IRLTLT01DE"):
            return [("2026-10-01", 2.5), ("2026-11-01", 2.6)], None
        await _asyncio.sleep(3)
        return [("2026-11-01", 4.0)], None

    async def no_ecb(months):
        return None, "ECB skipped in test"

    async def no_ratings():
        return None, "ratings skipped in test"

    monkeypatch.setattr(sovr_mod.sov, "fetch_fred_series", slow_series)
    monkeypatch.setattr(sovr_mod.sov, "fetch_ecb_aaa_10y", no_ecb)
    monkeypatch.setattr(sovr_mod.sov, "fetch_ratings_page", no_ratings)

    async def run():
        fn = sovr_mod.SOVRFunction()
        return await fn.execute(countries="DEU,ITA")

    res = _asyncio.run(run())
    rows = {r["iso3"]: r for r in res.data["countries"]}
    assert rows["DEU"]["yield_10y_pct"] == 2.6
    assert rows["ITA"]["yield_10y_pct"] is None
    assert "no answer within" in (rows["ITA"]["yield_gap_reason"] or "")


def test_sovr_cold_cache_is_loading_with_a_retry_hint(monkeypatch):
    import asyncio as _asyncio

    import showme.engine.functions.macro.sovr as sovr_mod

    monkeypatch.setattr(sovr_mod, "SOURCE_BUDGET_S", 0.2)

    async def slow_series(series_id, lookback_days):
        await _asyncio.sleep(3)
        return [("2026-11-01", 4.0)], None

    async def no_ecb(months):
        return None, "ECB skipped in test"

    async def no_ratings():
        return None, "ratings skipped in test"

    monkeypatch.setattr(sovr_mod.sov, "fetch_fred_series", slow_series)
    monkeypatch.setattr(sovr_mod.sov, "fetch_ecb_aaa_10y", no_ecb)
    monkeypatch.setattr(sovr_mod.sov, "fetch_ratings_page", no_ratings)

    res = _asyncio.run(sovr_mod.SOVRFunction().execute(countries="DEU,ITA"))
    assert res.data["status"] == "loading"
    assert res.data["retry_after_s"] == sovr_mod.RETRY_AFTER_S
    assert res.metadata["data_mode"] == "unavailable"
    assert "still loading" in res.data["reason"]
