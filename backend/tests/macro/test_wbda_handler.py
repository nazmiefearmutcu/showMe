"""WBDA handler contract: indicator and country search, multi-country series, gaps, ranks, year windows.

The World Bank answers are served by the explorer's MockTransport seam; nothing reaches api.worldbank.org.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import json
from pathlib import Path

import httpx
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro.explorer import common
from showme.engine.functions.macro import wbda as wbda_module
from showme.manifest.registry import REGISTRY
from showme.manifest.seeds import load_seeds
from showme.manifest.seeds.wbda_seed import wbda as wbda_manifest

GDP = "NY.GDP.MKTP.CD"


async def _no_pace(host: str, min_gap_s: float) -> None:  # noqa: ARG001
    return None


RECESSIONS_OK = {
    "status": "ok",
    "source": "FRED USREC (NBER-dated recessions)",
    "reason": None,
    "as_of": "2026-06-01",
    "periods": [{"start": "2020-03-01", "end": "2020-04-01"}, {"start": "2007-12-01", "end": "2009-06-01"}],
    "last_period": {"start": "2020-03-01", "end": "2020-04-01"},
}


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    common.clear_cache()
    monkeypatch.setattr(common, "_pace", _no_pace)
    monkeypatch.setattr(common, "_TRANSPORT", None)

    async def _stub_recessions(fred, *, start_date, timeout):  # noqa: ARG001
        return dict(RECESSIONS_OK)

    # USREC is read from keyless FRED CSV; tests never reach the network for it.
    monkeypatch.setattr(wbda_module, "fetch_recessions", _stub_recessions)
    yield
    common.clear_cache()


def _json_response(payload, status: int = 200) -> httpx.Response:
    return httpx.Response(status, content=json.dumps(payload).encode("utf-8"),
                          headers={"content-type": "application/json"})


def _meta(pages: int = 1) -> dict:
    return {"page": 1, "pages": pages, "per_page": "20000", "total": 0}


def _countries_payload() -> list:
    rows = [
        {"id": "USA", "iso2Code": "US", "name": "United States", "region": {"value": "North America"},
         "incomeLevel": {"value": "High income"}},
        {"id": "DEU", "iso2Code": "DE", "name": "Germany", "region": {"value": "Europe & Central Asia"},
         "incomeLevel": {"value": "High income"}},
        {"id": "CHN", "iso2Code": "CN", "name": "China", "region": {"value": "East Asia & Pacific"},
         "incomeLevel": {"value": "Upper middle income"}},
        {"id": "WLD", "iso2Code": "1W", "name": "World", "region": {"value": "Aggregates"},
         "incomeLevel": {"value": "Aggregates"}},
    ]
    return [_meta(), rows]


def _indicator_rows(iso: str, values: dict[str, float | None]) -> list:
    rows = [{"indicator": {"id": GDP, "value": "GDP (current US$)"}, "country": {"id": iso[:2], "value": iso},
             "countryiso3code": iso, "date": year, "value": value, "unit": "", "obs_status": "", "decimal": 0}
            for year, value in sorted(values.items(), reverse=True)]
    return [_meta(), rows]


# Rank peers. In 2023 only USA and CHN report; DEU reports 2022 only. WLD is an aggregate and never ranks.
RANK_ROWS = [
    {"countryiso3code": "USA", "date": "2022", "value": 90},
    {"countryiso3code": "DEU", "date": "2022", "value": 80},
    {"countryiso3code": "CHN", "date": "2022", "value": 110},
    {"countryiso3code": "WLD", "date": "2022", "value": 999},
    {"countryiso3code": "USA", "date": "2023", "value": 100},
    {"countryiso3code": "DEU", "date": "2023", "value": None},
    {"countryiso3code": "CHN", "date": "2023", "value": 120},
    {"countryiso3code": "WLD", "date": "2023", "value": 1000},
]


def _responder(*, deu_fail: bool = False, all_rate_limited: bool = False):
    def responder(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if all_rate_limited and "/indicator/" in path and "/country/all/" not in path:
            return httpx.Response(429)
        if path.endswith("/country/all/indicator/" + GDP):
            return _json_response([_meta(), RANK_ROWS])
        if "/country/USA/indicator/" in path:
            return _json_response(_indicator_rows("USA", {"2022": 90, "2023": 100}))
        if "/country/DEU/indicator/" in path:
            if deu_fail:
                return _json_response([{"message": [{"id": "120", "key": "Invalid value", "value": "The provided parameter value is not valid"}]}])
            return _json_response(_indicator_rows("DEU", {"2022": 80, "2023": None}))
        if "/country/CHN/indicator/" in path:
            return _json_response(_indicator_rows("CHN", {"2022": 110, "2023": 120}))
        if path.endswith("/v2/country"):
            return _json_response(_countries_payload())
        if path.endswith("/v2/indicator"):
            return _json_response([_meta(), [
                {"id": GDP, "name": "GDP (current US$)", "unit": "", "source": {"id": "2", "value": "World Development Indicators"}},
                {"id": "NY.GDP.PCAP.CD", "name": "GDP per capita (current US$)", "unit": "current US$",
                 "source": {"id": "2", "value": "World Development Indicators"}},
                {"id": "SP.POP.TOTL", "name": "Population, total", "unit": "", "source": {"id": "2", "value": "WDI"}},
            ]])
        raise AssertionError(f"unexpected URL {request.url}")
    return responder


def _route(monkeypatch, responder) -> list[httpx.Request]:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return responder(request)

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(handler))
    return seen


def _wbda():
    return FunctionRegistry.get("WBDA")()


def _execute(**params):
    return asyncio.run(_wbda().execute(None, **params))


# ---------------------------------------------------------------- registration


def test_wbda_is_registered_for_lookup_by_code():
    assert FunctionRegistry.get("WBDA") is not None
    assert FunctionRegistry.get("WBDA") is wbda_module.WBDAFunction


def test_wbda_has_a_one_line_description():
    assert wbda_module.WBDAFunction.description
    assert "\n" not in wbda_module.WBDAFunction.description


def test_wbda_seed_is_registered_and_every_input_is_read_by_the_handler():
    load_seeds()
    assert "WBDA" in REGISTRY.codes()
    assert REGISTRY.get("WBDA") is wbda_manifest
    src = Path(wbda_module.__file__).read_text(encoding="utf-8")
    unread = [spec.name for spec in wbda_manifest.inputs if f'"{spec.name}"' not in src]
    assert unread == [], f"seed declares inputs the handler never reads: {unread}"


def test_wbda_seed_years_match_the_handler_presets():
    seed = next(spec for spec in wbda_manifest.inputs if spec.name == "years").options or []
    assert seed == list(wbda_module.YEAR_PRESETS)


# ---------------------------------------------------------------- parsing and windows


def test_parse_countries_normalises_dedupes_and_limits():
    assert wbda_module.parse_countries("usa, deu  usa;CHN") == ["USA", "DEU", "CHN"]
    with pytest.raises(ValueError, match="at most 6"):
        wbda_module.parse_countries("USA,DEU,CHN,JPN,GBR,FRA,ITA")
    with pytest.raises(ValueError, match="not a country code"):
        wbda_module.parse_countries("USA,12-3")
    with pytest.raises(ValueError, match="at least one"):
        wbda_module.parse_countries(" , ")


def test_preset_windows_end_this_year_and_reach_back_n_years():
    today = dt.date(2026, 11, 30)
    # N calendar years ending this year: 5Y is 2022-2026 (five years), not six.
    assert wbda_module.year_window("5", None, None, today) == (2022, 2026)
    assert wbda_module.year_window("10", None, None, today) == (2017, 2026)
    assert wbda_module.year_window("50", None, None, today) == (1977, 2026)


def test_custom_window_is_checked_not_guessed():
    today = dt.date(2026, 11, 30)
    assert wbda_module.year_window("custom", "1990", "2000", today) == (1990, 2000)
    with pytest.raises(ValueError):
        wbda_module.year_window("custom", "2005", "2000", today)
    with pytest.raises(ValueError):
        wbda_module.year_window("custom", "1800", "2000", today)
    with pytest.raises(ValueError):
        wbda_module.year_window("custom", "1960", "2099", today)
    with pytest.raises(ValueError):
        wbda_module.year_window("custom", "x", "2000", today)
    with pytest.raises(ValueError):
        wbda_module.year_window("7", None, None, today)


# ---------------------------------------------------------------- series


def test_series_compares_countries_with_gaps_latest_and_rank(monkeypatch):
    _route(monkeypatch, _responder())
    result = _execute(mode="series", indicator=GDP, countries="USA,DEU", years="10")
    data = result.data
    assert data["data_state"] == "ok"
    assert data["indicator"]["id"] == GDP
    assert data["indicator"]["title"] == "GDP (current US$)"
    assert [s["id"] for s in data["series"]] == ["USA", "DEU"]
    by_iso = {c["iso3"]: c for c in data["countries"]}
    assert by_iso["USA"]["latest"] == {"date": "2023-01-01", "year": 2023, "value": 100}
    # USA is 2 of 2 among countries that report 2023 (WLD is an aggregate and does not rank).
    assert by_iso["USA"]["rank"]["rank"] == 2 and by_iso["USA"]["rank"]["of"] == 2
    # DEU has no 2023 value, so its latest is 2022 and it ranks 3 of 3 that year.
    assert by_iso["DEU"]["latest"]["year"] == 2022
    assert by_iso["DEU"]["rank"]["rank"] == 3 and by_iso["DEU"]["rank"]["of"] == 3
    rows = {row["date"]: row["values"] for row in data["rows"]}
    assert rows["2023-01-01"] == {"USA": 100, "DEU": None}
    assert data["rows"][0]["date"] == "2023-01-01"  # newest first
    assert data["as_of"] == "2023-01-01"
    assert data["source"] == "World Bank Indicators API"
    assert data["window_start"] == f"{dt.date.today().year - 9}-01-01"  # 10 calendar years, this one included


def test_cards_show_the_focus_country_latest_value_and_rank(monkeypatch):
    _route(monkeypatch, _responder())
    data = _execute(mode="series", indicator=GDP, countries="CHN,USA", years="5").data
    latest = next(card for card in data["cards"] if card["key"] == "latest")
    rank = next(card for card in data["cards"] if card["key"] == "rank")
    assert latest["label"] == "Latest, CHN" and latest["value"] == 120
    assert rank["value"] == 1 and rank["of"] == 2


def test_one_failing_country_is_named_and_the_others_still_chart(monkeypatch):
    _route(monkeypatch, _responder(deu_fail=True))
    data = _execute(mode="series", indicator=GDP, countries="USA,DEU").data
    assert data["data_state"] == "ok"
    by_iso = {c["iso3"]: c for c in data["countries"]}
    assert by_iso["DEU"]["data_state"] == "not_found"
    assert by_iso["DEU"]["latest"] is None
    assert [s["id"] for s in data["series"]] == ["USA"]
    assert by_iso["USA"]["data_state"] == "ok"


def test_every_country_rate_limited_is_one_named_state_not_data(monkeypatch):
    _route(monkeypatch, _responder(all_rate_limited=True))
    result = _execute(mode="series", indicator=GDP, countries="USA,CHN")
    assert result.data["data_state"] == "rate_limited"
    assert result.data["series"] == []
    assert result.data["rows"] == []


def test_more_than_six_countries_never_draws_a_partial_chart(monkeypatch):
    seen = _route(monkeypatch, _responder())
    result = _execute(mode="series", indicator=GDP, countries="USA,DEU,CHN,JPN,GBR,FRA,ITA")
    assert result.data["data_state"] == "input_error"
    assert seen == []


def test_bad_indicator_code_and_bad_window_are_input_errors(monkeypatch):
    seen = _route(monkeypatch, _responder())
    assert _execute(mode="series", indicator="bad code!", countries="USA").data["data_state"] == "input_error"
    assert _execute(mode="series", indicator=GDP, countries="USA", years="custom",
                    start_year="2030", end_year="2040").data["data_state"] == "input_error"
    assert seen == []


def test_series_request_uses_the_window_years(monkeypatch):
    seen = _route(monkeypatch, _responder())
    _execute(mode="series", indicator=GDP, countries="USA", years="custom", start_year="2000", end_year="2010")
    country_call = next(r for r in seen if "/country/USA/indicator/" in r.url.path)
    assert country_call.url.params["date"] == "2000:2010"


def test_provider_outage_on_every_country_is_named(monkeypatch):
    _route(monkeypatch, lambda request: httpx.Response(503))
    result = _execute(mode="series", indicator=GDP, countries="USA")
    assert result.data["data_state"] not in ("ok", "empty")
    assert result.data["series"] == []


# ---------------------------------------------------------------- catalogues


def test_indicator_search_names_source_and_unit(monkeypatch):
    _route(monkeypatch, _responder())
    result = _execute(mode="indicators", query="gdp")
    ids = [row["id"] for row in result.data["results"]]
    assert ids == [GDP, "NY.GDP.PCAP.CD"]
    assert all(row["dataset"] == "World Development Indicators" for row in result.data["results"])
    assert result.data["results"][1]["unit"] == "current US$"


def test_indicator_search_needs_two_characters(monkeypatch):
    _route(monkeypatch, lambda request: pytest.fail("must not reach the network"))
    assert _execute(mode="indicators", query="g").data["data_state"] == "input_error"


def test_country_search_lists_countries_with_region_and_aggregates_last(monkeypatch):
    _route(monkeypatch, _responder())
    result = _execute(mode="countries", query="")
    names = [row["name"] for row in result.data["results"]]
    assert names[-1] == "World"
    assert "Germany" in names
    matched = _execute(mode="countries", query="germ").data["results"]
    assert [row["iso3"] for row in matched] == ["DEU"]
    assert matched[0]["region"] == "Europe & Central Asia"


def test_unknown_mode_is_input_error():
    assert _execute(mode="nope").data["data_state"] == "input_error"


# ---------------------------------------------------------------- recession overlay


def test_series_carries_recession_periods_for_the_shading_overlay(monkeypatch):
    _route(monkeypatch, _responder())
    data = _execute(mode="series", indicator=GDP, countries="USA").data
    assert data["recessions"]["status"] == "ok"
    assert data["recessions"]["periods"][0] == {"start": "2020-03-01", "end": "2020-04-01"}
    assert data["recessions"]["as_of"] == "2026-06-01"


def test_unavailable_recession_dates_are_named_and_never_invented(monkeypatch):
    async def unavailable(fred, *, start_date, timeout):  # noqa: ARG001
        return {"status": "unavailable", "source": "FRED USREC", "reason": "USREC unavailable: timeout",
                "as_of": None, "periods": [], "last_period": None}

    monkeypatch.setattr(wbda_module, "fetch_recessions", unavailable)
    _route(monkeypatch, _responder())
    result = _execute(mode="series", indicator=GDP, countries="USA")
    assert result.data["data_state"] == "ok"
    assert result.data["recessions"]["periods"] == []
    assert any("recession dates unavailable" in w for w in result.warnings)



def test_recessions_off_skips_the_usrec_read_and_raises_no_warning(monkeypatch):
    reads: list[str] = []

    async def counting(fred, *, start_date, timeout):  # noqa: ARG001
        reads.append(start_date)
        return dict(RECESSIONS_OK)

    monkeypatch.setattr(wbda_module, "fetch_recessions", counting)
    _route(monkeypatch, _responder())
    result = _execute(mode="series", indicator=GDP, countries="USA", recessions="off")
    assert reads == [], "shading off must not read USREC"
    assert result.data["recessions"]["status"] == "off"
    assert result.data["recessions"]["periods"] == []
    assert not any("recession dates unavailable" in w for w in result.warnings)
