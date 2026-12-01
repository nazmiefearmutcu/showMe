"""Data Explorer provider adapters, offline. Each request goes through the real
request code and an httpx.MockTransport that serves recorded fixtures; any
unexpected URL fails the test. No network is ever touched."""

from __future__ import annotations

import asyncio
import datetime as dt
import json
from pathlib import Path
from typing import Any, Callable

import httpx
import pytest

from showme.engine.data_sources.macro.explorer import (
    bls,
    common,
    dbnomics,
    eurostat,
    fred,
    ilostat,
    owid,
    sdmx_ecb,
    statcan_finder,
    unesco,
    wto,
    worldbank,
)
from showme.engine.data_sources.macro import explorer as dispatch
from showme.engine.data_sources.macro.explorer import ons_statcan_bcb_eia as national
from showme.engine.data_sources.macro.explorer.common import ProviderError

FIX = Path(__file__).parent / "fixtures" / "dexp"


def _fx(name: str) -> bytes:
    return (FIX / name).read_bytes()


def _json_response(payload: Any, status: int = 200) -> httpx.Response:
    return httpx.Response(status, content=json.dumps(payload).encode("utf-8"),
                          headers={"content-type": "application/json"})


def _bytes_response(body: bytes, status: int = 200, content_type: str = "text/csv") -> httpx.Response:
    return httpx.Response(status, content=body, headers={"content-type": content_type})


async def _no_pace(host: str, min_gap_s: float) -> None:  # noqa: ARG001
    return None


@pytest.fixture(autouse=True)
def _offline(monkeypatch):
    common.clear_cache()
    monkeypatch.setattr(common, "_pace", _no_pace)
    for env in ("FRED_API_KEY", "BLS_API_KEY", "EIA_API_KEY"):
        monkeypatch.delenv(env, raising=False)
    monkeypatch.setattr(common, "_TRANSPORT", None)
    yield
    common.clear_cache()


def _serve(monkeypatch, responder: Callable[[httpx.Request], httpx.Response]) -> list[httpx.Request]:
    """Route every request to ``responder`` and record what was asked."""
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return responder(request)

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(handler))
    return seen


def _run(coro):
    return asyncio.run(coro)


# ---------------------------------------------------------------- DBnomics


def test_dbnomics_series_maps_values_gaps_and_provenance(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("dbnomics_series.json"))))
    result = _run(dbnomics.fetch_series("ECB", "ILM", "M.U2.Y.V.M30.X.1.U2.2300.Z01.E"))
    series = result.series
    assert series["id"] == "ECB/ILM/M.U2.Y.V.M30.X.1.U2.2300.Z01.E"
    assert [item["value"] for item in series["observations"]] == [1.5, None, 1.7, None]
    assert series["observations"][0]["date"] == "2024-01-01"
    assert series["frequency"] == "monthly"
    assert series["unit"] == "Percentage points"
    assert result.dropped_rows == 0
    assert result.source.startswith("DBnomics")
    assert seen[0].url.path.endswith("/v22/series/ECB/ILM/M.U2.Y.V.M30.X.1.U2.2300.Z01.E")


def test_dbnomics_search_skips_rows_without_a_dataset_and_passes_provider(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("dbnomics_search.json"))))
    rows = _run(dbnomics.search("gdp", provider="OECD", limit=10))
    assert [row["id"] for row in rows] == ["OECD/QNA/Q.DE.S1", "OECD/QNA/Q.FR.S1"]
    assert seen[0].url.params.get("provider[]") == "OECD"


def test_dbnomics_list_datasets(monkeypatch):
    _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("dbnomics_datasets.json"))))
    rows = _run(dbnomics.list_datasets("ECB"))
    assert [row["code"] for row in rows] == ["ILM", "BOP"]


def test_dbnomics_rejects_provider_code_with_path_characters():
    with pytest.raises(ProviderError) as info:
        _run(dbnomics.list_datasets("../admin"))
    assert info.value.state == "input_error"


def test_dbnomics_missing_series_is_not_found(monkeypatch):
    _serve(monkeypatch, lambda request: _json_response({"series": {"docs": [], "num_found": 0}}))
    with pytest.raises(ProviderError) as info:
        _run(dbnomics.fetch_series("ECB", "ILM", "nope"))
    assert info.value.state == "not_found"


def test_http_429_is_rate_limited_never_stale_numbers(monkeypatch):
    _serve(monkeypatch, lambda request: httpx.Response(429))
    with pytest.raises(ProviderError) as info:
        _run(dbnomics.fetch_series("ECB", "ILM", "X"))
    assert info.value.state == "rate_limited"


def test_unreachable_provider_is_named_not_hidden(monkeypatch):
    def boom(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    monkeypatch.setattr(common, "_TRANSPORT", httpx.MockTransport(boom))
    with pytest.raises(ProviderError) as info:
        _run(dbnomics.list_providers())
    assert info.value.state == "provider_unavailable"


def test_second_fetch_is_served_from_disk_cache(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("dbnomics_series.json"))))
    first = _run(dbnomics.fetch_series("ECB", "ILM", "CACHE1"))
    second = _run(dbnomics.fetch_series("ECB", "ILM", "CACHE1"))
    assert first.from_cache is False
    assert second.from_cache is True
    assert len(seen) == 1


# ---------------------------------------------------------------- ECB SDMX


def test_ecb_sdmx_parses_observations_unit_and_gaps(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("ecb_sdmx.json"))))
    result = _run(sdmx_ecb.fetch_series("FM/B.U2.EUR.4F.KR.DFR.LEV"))
    values = [item["value"] for item in result.series["observations"]]
    assert values == [3.75, 3.5, None]
    assert result.series["unit"] == "Percent per annum"
    assert seen[0].url.params.get("format") == "jsondata"


def test_ecb_key_matching_several_series_is_an_input_error():
    payload = {
        "structure": {"name": "x", "dimensions": {"observation": [
            {"id": "TIME_PERIOD", "values": [{"id": "2024-01-01"}]}]}},
        "dataSets": [{"series": {"0:0": {"observations": {"0": [1]}}, "1:0": {"observations": {"0": [2]}}}}],
    }
    with pytest.raises(ProviderError) as info:
        sdmx_ecb.parse_sdmx_json(payload, "FM/X")
    assert info.value.state == "input_error"


def test_ecb_id_without_key_is_refused():
    with pytest.raises(ProviderError) as info:
        _run(sdmx_ecb.fetch_series("FM"))
    assert info.value.state == "input_error"


# ---------------------------------------------------------------- World Bank


def test_worldbank_indicator_keeps_null_as_gap(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("worldbank_indicator.json"))))
    result = _run(worldbank.fetch_indicator("usa", "NY.GDP.MKTP.CD", start_year=2020, end_year=2024))
    series = result.series
    assert series["title"] == "GDP (current US$) (USA)"
    assert series["frequency"] == "annual"
    assert [item["value"] for item in series["observations"]] == [None, 23315080560000.0, 25464000000000.0]
    assert seen[0].url.params.get("date") == "2020:2024"


def test_worldbank_message_is_reported_as_not_found(monkeypatch):
    message = [{"message": [{"id": "120", "key": "Invalid value", "value": "The indicator was not found."}]}]
    _serve(monkeypatch, lambda request: _json_response(message))
    with pytest.raises(ProviderError) as info:
        _run(worldbank.fetch_indicator("USA", "BAD.CODE", start_year=None, end_year=2024))
    assert info.value.state == "not_found"
    assert "not found" in info.value.message


def test_worldbank_search_matches_every_word(monkeypatch):
    _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("worldbank_catalogue.json"))))
    hits = _run(worldbank.search_indicators("gdp current"))
    assert [hit["id"] for hit in hits] == ["NY.GDP.MKTP.CD"]
    assert hits[0]["dataset"] == "World Development Indicators"


# ---------------------------------------------------------------- Eurostat


def test_eurostat_parses_json_stat_with_gap(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("eurostat_jsonstat.json"))))
    result = _run(eurostat.fetch_dataset("une_rt_m", {"geo": "DE", "unit": "PC_ACT"}))
    assert [item["value"] for item in result.series["observations"]] == [3.1, 3.0, None, None]
    assert result.series["unit"] == "Percentage of active population"
    assert result.series["observations"][0]["date"] == "2024-01-01"
    assert seen[0].url.params.get("geo") == "DE"


def test_eurostat_open_dimension_is_an_input_error():
    payload = json.loads(_fx("eurostat_jsonstat.json"))
    payload["size"][4] = 3
    with pytest.raises(ProviderError) as info:
        eurostat.parse_json_stat(payload)
    assert info.value.state == "input_error"
    assert "geo" in info.value.message


def test_eurostat_filter_parser_accepts_comma_and_rejects_bare_words():
    assert eurostat.parse_filters("geo=DE,unit=PC_ACT") == {"geo": "DE", "unit": "PC_ACT"}
    assert eurostat.parse_filters("") == {}
    with pytest.raises(ProviderError):
        eurostat.parse_filters("geo")


# ---------------------------------------------------------------- BLS


def test_bls_keyless_v1_sorts_skips_annual_average_and_marks_gaps(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("bls_success.json"))))
    # 2015-2024 is ten years, the keyless v1 limit (2014 would ask for eleven and is now shortened).
    result = _run(bls.fetch_series("LNS14000000", start_year=2015, end_year=2024))
    assert [item["date"] for item in result.series["observations"]] == ["2023-12-01", "2024-01-01", "2024-02-01"]
    assert [item["value"] for item in result.series["observations"]] == [None, 3.7, 3.9]
    assert result.series["frequency"] == "monthly"
    assert seen[0].url.path.endswith("/publicAPI/v1/timeseries/data/")
    assert "registrationkey" not in json.loads(seen[0].content)
    assert result.notes == ["seasonal adjustment: SA"]


def test_bls_with_key_uses_v2_and_sends_key_in_body(monkeypatch):
    monkeypatch.setenv("BLS_API_KEY", "bls-test-key")
    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("bls_success.json"))))
    result = _run(bls.fetch_series("LNS14000000", start_year=2014, end_year=2024))
    assert seen[0].url.path.endswith("/publicAPI/v2/timeseries/data/")
    assert json.loads(seen[0].content)["registrationkey"] == "bls-test-key"
    assert result.source.endswith("with key")


def test_bls_quota_message_is_rate_limited(monkeypatch):
    _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("bls_threshold.json"))))
    with pytest.raises(ProviderError) as info:
        _run(bls.fetch_series("LNS14000000", start_year=2014, end_year=2024))
    assert info.value.state == "rate_limited"
    assert "BLS_API_KEY" in info.value.next_action


def test_bls_unknown_survey_prefix_is_refused():
    with pytest.raises(ProviderError) as info:
        bls.validate_series_id("XX12345678")
    assert info.value.state == "input_error"


def test_bls_seasonal_flag_from_third_character():
    assert bls.validate_series_id("CUUR0000SA0")[2] == "NSA"
    assert bls.validate_series_id("CUSR0000SA0")[2] == "SA"


# ---------------------------------------------------------------- FRED


def test_fred_keyless_csv_maps_dot_to_gap_and_says_metadata_is_missing(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _bytes_response(_fx("fred_fredgraph.csv")))
    result = _run(fred.fetch_series("dgs10", start=None))
    assert result.series["id"] == "DGS10"
    assert [item["value"] for item in result.series["observations"]] == [3.95, None, 3.98]
    assert result.series["unit"] is None
    assert "keyless CSV" in result.source
    assert result.notes and "FRED_API_KEY" in result.notes[0]
    assert seen[0].url.params.get("id") == "DGS10"


def test_fred_keyed_path_uses_metadata_and_observations(monkeypatch):
    monkeypatch.setenv("FRED_API_KEY", "fred-test-key")
    meta = {"seriess": [{"id": "UNRATE", "title": "Unemployment Rate", "units_short": "%", "frequency_short": "M"}]}
    obs = {"observations": [{"date": "2024-01-01", "value": "3.7"}, {"date": "2024-02-01", "value": "."}]}

    def responder(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/fred/series"):
            return _json_response(meta)
        return _json_response(obs)

    seen = _serve(monkeypatch, responder)
    result = _run(fred.fetch_series("UNRATE", start="2020-01-01"))
    assert result.series["title"] == "Unemployment Rate"
    assert result.series["unit"] == "%"
    assert result.series["frequency"] == "monthly"
    assert [item["value"] for item in result.series["observations"]] == [3.7, None]
    assert all(request.url.params.get("api_key") == "fred-test-key" for request in seen)


def test_fred_key_never_enters_the_cache_key(monkeypatch):
    monkeypatch.setenv("FRED_API_KEY", "fred-test-key")
    meta = {"seriess": [{"id": "UNRATE", "title": "t", "units_short": "%", "frequency_short": "M"}]}
    obs = {"observations": [{"date": "2024-01-01", "value": "1"}]}
    _serve(monkeypatch, lambda request: _json_response(meta if request.url.path.endswith("/series") else obs))
    _run(fred.fetch_series("UNRATE", start=None))
    for path in common.cache_dir().glob("*.json"):
        assert "fred-test-key" not in path.read_text(encoding="utf-8")


def test_fred_search_without_key_names_the_missing_key():
    with pytest.raises(ProviderError) as info:
        _run(fred.search("unemployment"))
    assert info.value.state == "key_missing"
    assert "FRED_API_KEY" in info.value.message


def test_fred_search_falls_back_to_dbnomics_fed_mirror(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("dbnomics_search.json"))))
    rows, source, notes = _run(dispatch.search("fred", "unemployment"))
    assert source.startswith("DBnomics")
    assert notes and "FRED_API_KEY" in notes[0]
    assert seen[0].url.params.get("provider[]") == "FED"


# ---------------------------------------------------------------- ONS


def test_ons_monthly_block_with_gap_and_unit(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("ons_timeseries.json"))))
    result = _run(national.fetch_ons("ABMI/UKEA"))
    assert result.series["title"].startswith("Gross Domestic Product")
    assert result.series["unit"] == "Index"
    assert result.series["frequency"] == "monthly"
    assert [item["value"] for item in result.series["observations"]] == [101.2, 101.9, None]
    assert seen[0].url.path == "/timeseries/abmi/dataset/ukea/data"
    assert any("2025-02-13" in note for note in result.notes)


# ---------------------------------------------------------------- Statistics Canada


def test_statcan_vector_maps_points_and_gap(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("statcan_vector.json"))))
    result = _run(national.fetch_statcan("v41690973"))
    assert [item["value"] for item in result.series["observations"]] == [160.1, 160.8, None]
    assert seen[0].method == "POST"
    assert json.loads(seen[0].content)[0]["vectorId"] == 41690973


def test_statcan_failure_status_is_provider_unavailable(monkeypatch):
    _serve(monkeypatch, lambda request: _json_response([{"status": "FAILURE", "object": None}]))
    with pytest.raises(ProviderError) as info:
        _run(national.fetch_statcan("41690973"))
    assert info.value.state == "provider_unavailable"


def test_statcan_rejects_non_vector_id():
    with pytest.raises(ProviderError) as info:
        _run(national.fetch_statcan("CPI"))
    assert info.value.state == "input_error"


# ---------------------------------------------------------------- BCB SGS


def test_bcb_comma_decimal_and_date_format(monkeypatch):
    from datetime import date

    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("bcb_sgs.json"))))
    result = _run(national.fetch_bcb("11", start="2024-01-01", today=date(2024, 6, 1)))
    assert [item["value"] for item in result.series["observations"]] == [11.75, 11.75, 11.5]
    assert result.series["observations"][0]["date"] == "2024-01-02"
    assert seen[0].url.params.get("dataInicial") == "01/01/2024"
    assert seen[0].url.params.get("dataFinal") == "01/06/2024"


def test_bcb_window_older_than_ten_years_is_shortened_and_says_so(monkeypatch):
    from datetime import date

    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("bcb_sgs.json"))))
    result = _run(national.fetch_bcb("11", start="1990-01-01", today=date(2024, 6, 1)))
    assert seen[0].url.params.get("dataInicial") == "01/06/2014"
    assert result.notes and "shortened" in result.notes[0]


# ---------------------------------------------------------------- EIA


def test_eia_without_key_is_key_missing_and_names_the_variable(monkeypatch):
    _serve(monkeypatch, lambda request: _json_response({}))
    with pytest.raises(ProviderError) as info:
        _run(national.fetch_eia("RNGWHHD", start=None))
    assert info.value.state == "key_missing"
    assert "EIA_API_KEY" in info.value.message


def test_eia_with_key_returns_series_and_gap(monkeypatch):
    monkeypatch.setenv("EIA_API_KEY", "eia-test-key")
    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("eia_rnghhd.json"))))
    result = _run(national.fetch_eia("rngwhhd", start="2024-01-01"))
    assert result.series["title"] == "Henry Hub Natural Gas Spot Price"
    assert result.series["unit"] == "$/MMBtu"
    assert [item["value"] for item in result.series["observations"]] == [2.55, None, 2.61]
    assert seen[0].url.params.get("facets[series][]") == "RNGWHHD"
    assert seen[0].url.params.get("api_key") == "eia-test-key"


def test_eia_unknown_series_is_refused_before_any_call(monkeypatch):
    monkeypatch.setenv("EIA_API_KEY", "eia-test-key")
    seen = _serve(monkeypatch, lambda request: _json_response({}))
    with pytest.raises(ProviderError) as info:
        _run(national.fetch_eia("NOT_A_SERIES", start=None))
    assert info.value.state == "input_error"
    assert seen == []


# ---------------------------------------------------------------- dispatcher


def test_dispatcher_refuses_unknown_provider():
    with pytest.raises(ProviderError) as info:
        _run(dispatch.fetch("nosuch", "X", start=None))
    assert info.value.state == "input_error"


def test_provider_status_reports_key_presence_not_the_key(monkeypatch):
    monkeypatch.setenv("EIA_API_KEY", "super-secret-value")
    status = {row["code"]: row for row in dispatch.provider_status()}
    assert status["eia"]["key_present"] is True
    assert "super-secret-value" not in json.dumps(status)
    assert status["fred"]["key_present"] is False


# ---------------------------------------------------------------- World Bank country search, rank, 50-year window

W4 = Path(__file__).parent / "fixtures" / "macro_w4"


def _wb_fixture(name: str) -> dict:
    return json.loads((W4 / "wb_countries_rank.json").read_text(encoding="utf-8"))[name]


def _wb_responder(request: httpx.Request) -> httpx.Response:
    path = request.url.path
    if path.endswith("/v2/country"):
        return _json_response(_wb_fixture("countries"))
    if path.endswith("/country/all/indicator/NY.GDP.MKTP.CD"):
        return _json_response(_wb_fixture("rank"))
    return httpx.Response(404)


def test_worldbank_country_search_matches_name_and_iso3_and_puts_aggregates_last(monkeypatch):
    seen = _serve(monkeypatch, _wb_responder)
    everything = _run(worldbank.search_countries(""))
    assert [row["iso3"] for row in everything][:3] == ["DEU", "GBR", "USA"]
    assert [row["aggregate"] for row in everything][-2:] == [True, True]
    german = _run(worldbank.search_countries("germ"))
    assert [row["iso3"] for row in german] == ["DEU"]
    assert _run(worldbank.search_countries("usa"))[0]["region"] == "North America"
    assert seen[0].url.params.get("per_page") == "400"


def test_worldbank_country_catalogue_is_cached(monkeypatch):
    seen = _serve(monkeypatch, _wb_responder)
    _run(worldbank.search_countries("united"))
    _run(worldbank.search_countries("kingdom"))
    assert len([req for req in seen if req.url.path.endswith("/v2/country")]) == 1


def test_explorer_dispatch_serves_the_country_search():
    async def _go():
        return await dispatch.search("worldbank-countries", "kingdom", limit=5)

    rows, source, notes = _run(_go())
    assert [row["iso3"] for row in rows] == ["GBR"]
    assert source == worldbank.SOURCE
    assert notes == []


def test_fifty_year_window_starts_fifty_years_back():
    from showme.engine.functions.macro.dexp import DATE_RANGE_YEARS, window_start

    assert window_start("50Y", dt.date(2026, 11, 29)) == "1976-11-29"
    assert window_start("50y", dt.date(2028, 2, 29)) == "1978-02-28"
    assert DATE_RANGE_YEARS["50Y"] == 50


def test_fifty_year_worldbank_fetch_asks_for_that_year_span(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json_response([
        {"page": 1}, [{"indicator": {"value": "GDP"}, "country": {"value": "United States"},
                       "countryiso3code": "USA", "date": "2024", "value": 1.0, "unit": ""}],
    ]))

    async def _go():
        from showme.engine.functions.macro.dexp import DEXPFunction

        return await DEXPFunction().execute(
            None, mode="fetch", provider="worldbank", series_id="NY.GDP.MKTP.CD",
            country="USA", date_range="50Y",
        )

    result = _run(_go())
    assert result.data["data_state"] == "ok"
    assert result.data["window_start"] == (dt.date.today().replace(year=dt.date.today().year - 50)).isoformat()
    assert seen[0].url.params.get("date").split(":")[0] == str(dt.date.today().year - 50)


def test_worldbank_rank_is_latest_year_among_real_countries_only(monkeypatch):
    _serve(monkeypatch, _wb_responder)
    ranked = _run(worldbank.rank_latest("NY.GDP.MKTP.CD", "usa", start_year=1976, end_year=2026))
    assert ranked["year"] == "2023"
    assert ranked["value"] == 80000
    assert ranked["rank"] == 1
    assert ranked["of"] == 3
    assert ranked["unit"] is None


def test_worldbank_rank_ranks_a_country_below_the_top(monkeypatch):
    _serve(monkeypatch, _wb_responder)
    ranked = _run(worldbank.rank_latest("NY.GDP.MKTP.CD", "DEU", start_year=1976, end_year=2026))
    assert (ranked["year"], ranked["rank"], ranked["of"]) == ("2023", 2, 3)


def test_worldbank_rank_without_the_country_in_the_window_is_empty(monkeypatch):
    _serve(monkeypatch, _wb_responder)
    with pytest.raises(ProviderError) as info:
        _run(worldbank.rank_latest("NY.GDP.MKTP.CD", "WLD", start_year=1976, end_year=2026))
    assert info.value.state == "empty"


def test_worldbank_rank_reads_every_page_of_a_long_answer(monkeypatch):
    full = _wb_fixture("rank")
    rows = full[1]
    half = len(rows) // 2

    def paged(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/country/all/indicator/NY.GDP.MKTP.CD"):
            page = int(request.url.params.get("page", "1"))
            chunk = rows[:half] if page == 1 else rows[half:]
            return _json_response([dict(full[0], pages=2, page=page), chunk])
        return _wb_responder(request)

    seen = _serve(monkeypatch, paged)
    ranked = _run(worldbank.rank_latest("NY.GDP.MKTP.CD", "DEU", start_year=1976, end_year=2026))
    assert (ranked["year"], ranked["rank"], ranked["of"]) == ("2023", 2, 3)
    rank_pages = {req.url.params.get("page") for req in seen if req.url.path.endswith("/NY.GDP.MKTP.CD")}
    assert rank_pages == {None, "2"}


def test_worldbank_rank_refuses_an_answer_with_too_many_pages(monkeypatch):
    full = _wb_fixture("rank")
    too_many = dict(full[0], pages=worldbank.MAX_RANK_PAGES + 1)
    _serve(monkeypatch, lambda request: _json_response([too_many, full[1]]))
    with pytest.raises(ProviderError) as info:
        _run(worldbank.rank_latest("NY.GDP.MKTP.CD", "DEU", start_year=1976, end_year=2026))
    assert info.value.state == "provider_unavailable"


def test_dexp_rank_mode_reports_value_rank_and_as_of(monkeypatch):
    _serve(monkeypatch, _wb_responder)

    async def _go():
        from showme.engine.functions.macro.dexp import DEXPFunction

        return await DEXPFunction().execute(
            None, mode="rank", series_id="NY.GDP.MKTP.CD", country="GBR", date_range="50Y",
        )

    result = _run(_go())
    assert result.data["data_state"] == "ok"
    assert (result.data["rank"], result.data["of"]) == (3, 3)
    assert result.data["latest"]["year"] == "2023"
    assert result.data["as_of"] == "2023-01-01"
    assert result.data["order"] == "highest value is rank 1"


def test_dexp_countries_mode_needs_no_query(monkeypatch):
    _serve(monkeypatch, _wb_responder)

    async def _go():
        from showme.engine.functions.macro.dexp import DEXPFunction

        return await DEXPFunction().execute(None, mode="countries")

    result = _run(_go())
    assert result.data["status"] == "ok"
    assert result.data["results"][0]["iso3"] == "DEU"


# ---------------------------------------------------------------- specialty intl datasets


def _ilostat_responder(request: httpx.Request) -> httpx.Response:
    return _json_response(json.loads(_fx("ilostat_sdmx.json")))


def test_ilostat_sdmx_maps_time_values_and_gap(monkeypatch):
    seen = _serve(monkeypatch, _ilostat_responder)
    result = _run(ilostat.fetch_series(
        "DF_UNE_DEAP_SEX_AGE_RT/A.{area}.SEX_T.AGE_YTHADULT_YGE15",
        country="usa", start_year=2019, end_year=2021,
    ))
    assert [(item["date"], item["value"]) for item in result.series["observations"]] == [
        ("2019-01-01", 5.1), ("2020-01-01", None), ("2021-01-01", 4.8),
    ]
    assert result.series["title"].startswith("Annual · United States · Total")
    assert result.source == ilostat.SOURCE
    # The {area} token takes the country, uppercased and validated, before the request.
    assert seen[0].url.path.endswith("/ILO,DF_UNE_DEAP_SEX_AGE_RT/A.USA.SEX_T.AGE_YTHADULT_YGE15")
    assert seen[0].url.params.get("format") == "jsondata"
    assert seen[0].url.params.get("startPeriod") == "2019"


def test_ilostat_live_sdmx_json_2_0_envelope_is_read(monkeypatch):
    payload = json.loads(_fx("ilostat_sdmx_v2.json"))
    seen = _serve(monkeypatch, lambda request: _json_response(payload))
    result = _run(ilostat.fetch_series(
        "DF_UNE_DEAP_SEX_AGE_RT/{area}.A.UNE_DEAP_RT.SEX_T.AGE_YTHADULT_YGE15",
        country="USA", start_year=2019, end_year=2021,
    ))
    assert [(item["date"], item["value"]) for item in result.series["observations"]] == [
        ("2019-01-01", 5.1), ("2020-01-01", None), ("2021-01-01", 4.8),
    ]
    assert "United States" in result.series["title"]
    assert seen[0].url.path == "/rest/data/ILO,DF_UNE_DEAP_SEX_AGE_RT/USA.A.UNE_DEAP_RT.SEX_T.AGE_YTHADULT_YGE15"
    assert seen[0].url.params.get("format") == "jsondata"


def test_ilo_presets_use_the_live_dimension_order_and_measure_codes():
    from showme.engine.data_sources.macro.explorer import presets

    ilo = {p["key"]: p for p in presets.PRESETS if p["provider"] == "ilostat"}
    assert ilo["ilo-unemployment"]["series_id"] == "DF_UNE_DEAP_SEX_AGE_RT/{area}.A.UNE_DEAP_RT.SEX_T.AGE_YTHADULT_YGE15"
    assert ilo["ilo-lfpr"]["series_id"] == "DF_EAP_DWAP_SEX_AGE_RT/{area}.A.EAP_DWAP_RT.SEX_T.AGE_YTHADULT_YGE15"


def test_ilostat_area_token_without_country_is_an_input_error(monkeypatch):
    seen = _serve(monkeypatch, _ilostat_responder)
    with pytest.raises(ProviderError) as info:
        _run(ilostat.fetch_series("DF_X/A.{area}.T", country=None, start_year=None, end_year=None))
    assert info.value.state == "input_error"
    assert seen == []


def test_ilostat_key_matching_several_series_is_refused(monkeypatch):
    payload = json.loads(_fx("ilostat_sdmx.json"))
    payload["dataSets"][0]["series"]["1:0:0"] = {"observations": {"0": [1.0]}}
    _serve(monkeypatch, lambda request: _json_response(payload))
    with pytest.raises(ProviderError) as info:
        _run(ilostat.fetch_series("DF_UNE_DEAP_SEX_AGE_RT/A.USA", country=None, start_year=None, end_year=None))
    assert info.value.state == "input_error"
    assert "matches 2 series" in info.value.message


def test_ilostat_series_id_needs_dataflow_and_key():
    with pytest.raises(ProviderError) as info:
        _run(ilostat.fetch_series("DF_ONLY", country="USA", start_year=None, end_year=None))
    assert info.value.state == "input_error"


def test_unesco_records_filter_by_indicator_and_country_and_drop_bad_years(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("unesco_records.json"))))
    result = _run(unesco.fetch_series("CR.1", country="USA", start_year=2019, end_year=2021))
    # FRA rows are excluded; the "n/a" year is dropped and counted; the 2020 gap is null.
    assert [(item["date"], item["value"]) for item in result.series["observations"]] == [
        ("2019-01-01", 91.2), ("2020-01-01", None),
    ]
    assert result.dropped_rows == 1
    assert result.series["frequency"] == "annual"
    assert seen[0].url.params.get("geoUnit") == "USA"
    assert seen[0].url.params.get("indicator") == "CR.1"


def test_unesco_reads_the_live_geounit_field(monkeypatch):
    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("unesco_records.json"))))
    result = _run(unesco.fetch_series("CR.1", country="USA", start_year=None, end_year=None))
    assert len(result.series["observations"]) == 2
    assert seen[0].url.params.get("geoUnit") == "USA"


def test_unesco_needs_a_country_before_any_call(monkeypatch):
    seen = _serve(monkeypatch, lambda request: pytest.fail("no network without a country"))
    with pytest.raises(ProviderError) as info:
        _run(unesco.fetch_series("CR.1", country=None, start_year=None, end_year=None))
    assert info.value.state == "input_error"
    assert seen == []


def test_unesco_no_matching_rows_is_empty_not_zero(monkeypatch):
    _serve(monkeypatch, lambda request: _json_response({"records": []}))
    with pytest.raises(ProviderError) as info:
        _run(unesco.fetch_series("CR.1", country="USA", start_year=None, end_year=None))
    assert info.value.state == "empty"


def test_owid_grapher_csv_selects_entity_and_keeps_gaps(monkeypatch):
    text = _fx("owid_life_expectancy.csv").decode("utf-8")
    seen = _serve(monkeypatch, lambda request: _bytes_response(text.encode("utf-8")))
    result = _run(owid.fetch_series("life-expectancy", country="USA", start_year=None, end_year=None))
    assert [(item["date"], item["value"]) for item in result.series["observations"]] == [
        ("2019-01-01", 78.8), ("2020-01-01", None), ("2021-01-01", 76.4),
    ]
    assert result.series["title"] == "Life expectancy at birth (USA)"
    assert seen[0].url.path == "/grapher/life-expectancy.csv"
    assert seen[0].url.params.get("country") == "~USA"


def test_owid_default_entity_is_world(monkeypatch):
    text = _fx("owid_life_expectancy.csv").decode("utf-8")
    seen = _serve(monkeypatch, lambda request: _bytes_response(text.encode("utf-8")))
    result = _run(owid.fetch_series("life-expectancy", country=None, start_year=None, end_year=None))
    assert result.series["id"] == "life-expectancy/OWID_WRL"
    assert result.series["observations"] == [{"date": "2019-01-01", "value": 72.6}]
    assert seen[0].url.params.get("country") == "~OWID_WRL"


def test_owid_start_year_filters_observations(monkeypatch):
    text = _fx("owid_life_expectancy.csv").decode("utf-8")
    _serve(monkeypatch, lambda request: _bytes_response(text.encode("utf-8")))
    result = _run(owid.fetch_series("life-expectancy", country="USA", start_year=2020, end_year=None))
    assert [(item["date"], item["value"]) for item in result.series["observations"]] == [
        ("2020-01-01", None), ("2021-01-01", 76.4),
    ]


def test_owid_end_year_filters_observations(monkeypatch):
    text = _fx("owid_life_expectancy.csv").decode("utf-8")
    _serve(monkeypatch, lambda request: _bytes_response(text.encode("utf-8")))
    result = _run(owid.fetch_series("life-expectancy", country="USA", start_year=None, end_year=2020))
    assert [item["date"] for item in result.series["observations"]] == ["2019-01-01", "2020-01-01"]


def test_owid_unknown_entity_is_empty(monkeypatch):
    text = _fx("owid_life_expectancy.csv").decode("utf-8")
    _serve(monkeypatch, lambda request: _bytes_response(text.encode("utf-8")))
    with pytest.raises(ProviderError) as info:
        _run(owid.fetch_series("life-expectancy", country="ZZZ", start_year=None, end_year=None))
    assert info.value.state == "empty"


def test_wto_without_key_is_key_missing_and_never_calls_the_network(monkeypatch):
    monkeypatch.delenv(wto.KEY_ENV, raising=False)
    seen = _serve(monkeypatch, lambda request: pytest.fail("WTO must not be called without a key"))
    with pytest.raises(ProviderError) as info:
        _run(wto.fetch_series("HS_M_0010/840", start_year=2019, end_year=2021))
    assert info.value.state == "key_missing"
    assert "WTO_API_KEY" in info.value.next_action
    assert seen == []


def test_wto_with_key_sends_it_as_header_only_and_maps_gaps(monkeypatch):
    monkeypatch.setenv(wto.KEY_ENV, "wto-test-key-value")
    payload = json.loads(_fx("wto_timeseries.json"))
    seen = _serve(monkeypatch, lambda request: _json_response(payload))
    result = _run(wto.fetch_series("HS_M_0010/840", start_year=2019, end_year=2021))
    assert [item["value"] for item in result.series["observations"]] == [1645.2, None, 2064.9]
    assert result.series["unit"] == "USD million"
    request = seen[0]
    assert request.headers.get("Ocp-Apim-Subscription-Key") == "wto-test-key-value"
    assert "wto-test-key-value" not in str(request.url)
    assert request.url.params.get("i") == "HS_M_0010"


def test_wto_reporter_must_be_numeric_m49(monkeypatch):
    monkeypatch.setenv(wto.KEY_ENV, "wto-test-key-value")
    seen = _serve(monkeypatch, lambda request: pytest.fail("invalid id must not reach the network"))
    with pytest.raises(ProviderError) as info:
        _run(wto.fetch_series("HS_M_0010/USA", start_year=None, end_year=None))
    assert info.value.state == "input_error"
    assert seen == []


def test_dispatch_routes_new_providers_and_lists_wto_key(monkeypatch):
    monkeypatch.delenv(wto.KEY_ENV, raising=False)
    status = {row["code"]: row for row in dispatch.provider_status()}
    assert status["wto"]["key_required"] is True
    assert status["wto"]["key_present"] is False
    for code in ("ilostat", "unesco", "owid", "wto"):
        assert code in dispatch.PROVIDER_CODES
    with pytest.raises(ProviderError) as info:
        _run(dispatch.fetch("wto", "HS_M_0010/840", start=None))
    assert info.value.state == "key_missing"


def test_every_preset_names_a_served_provider_and_the_new_groups_exist():
    codes = set(dispatch.PROVIDER_CODES)
    groups = {preset["group"] for preset in dispatch.PRESETS}
    assert {"ILO labour", "UNESCO education", "OWID", "WB health"} <= groups
    for preset in dispatch.PRESETS:
        assert preset["provider"] in codes
        assert preset["series_id"]
    health = [p for p in dispatch.PRESETS if p["group"] == "WB health"]
    assert health and all(p["series_id"].startswith("SH.") or p["series_id"].startswith("SP.") for p in health)
    assert all(p["provider"] == "worldbank" for p in health)


# ---------------------------------------------------------------- finish pass: macro05 presets (offline)


def test_eurostat_population_preset_fetches_one_value_per_dimension(monkeypatch):
    from showme.engine.data_sources.macro.explorer import find as find_preset

    preset = find_preset("es-population")
    assert preset is not None and preset["series_id"] == "demo_pjan"
    filters = eurostat.parse_filters(preset["options"]["filters"])
    assert filters == {"freq": "A", "unit": "NR", "sex": "T", "age": "TOTAL", "geo": "EU27_2020"}
    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("eurostat_population.json"))))
    result = _run(eurostat.fetch_dataset(preset["series_id"], filters))
    assert seen[0].url.params.get("geo") == "EU27_2020"
    assert seen[0].url.params.get("freq") == "A"
    values = [item["value"] for item in result.series["observations"]]
    assert values[-1] == 451284558
    assert None in values and 0 not in values, "missing years are gaps (null), never zeros"


def test_eurostat_unemployment_preset_uses_current_euro_area_code():
    from showme.engine.data_sources.macro.explorer import find as find_preset

    preset = find_preset("es-unemployment")
    filters = eurostat.parse_filters(preset["options"]["filters"])
    assert filters["geo"] == "EA21"
    assert preset["series_id"] == "une_rt_m"


@pytest.mark.parametrize("key", ["ecb-gdp-growth", "ecb-unemployment"])
def test_new_ecb_presets_parse_through_sdmx_json(key):
    from showme.engine.data_sources.macro.explorer import find as find_preset

    preset = find_preset(key)
    flow, sep, sdmx_key = preset["series_id"].partition("/")
    assert sep and flow in {"MNA", "LFSI"} and sdmx_key
    assert preset["unit"] == "%"
    series, dropped = sdmx_ecb.parse_sdmx_json(json.loads(_fx("ecb_sdmx.json")), preset["series_id"])
    assert series["observations"]
    assert series["source"] == sdmx_ecb.SOURCE


@pytest.mark.parametrize("key", ["statcan-gdp", "statcan-gdp-provincial", "statcan-labour-force", "statcan-housing-starts"])
def test_statcan_new_presets_use_vector_ids(key):
    import re as _re
    from showme.engine.data_sources.macro.explorer import find as find_preset

    preset = find_preset(key)
    assert _re.fullmatch(r"v\d+", preset["series_id"])
    for vector in (preset.get("options") or {}).get("province_vectors", {}).values():
        assert _re.fullmatch(r"v\d+", vector)


@pytest.mark.parametrize(
    ("key", "expected_regions"),
    [("statcan-gdp-provincial", 14), ("statcan-labour-force", 11), ("statcan-housing-starts", 11)],
)
def test_statcan_province_presets_map_canada_and_every_province(key, expected_regions):
    from showme.engine.data_sources.macro.explorer import find as find_preset

    preset = find_preset(key)
    vectors = preset["options"]["province_vectors"]
    assert len(vectors) == expected_regions
    assert vectors["Canada"] == preset["series_id"]
    assert len(set(vectors.values())) == expected_regions, "each region must have its own vector"


def test_statcan_province_vector_fetches_the_chosen_province(monkeypatch):
    from showme.engine.data_sources.macro.explorer import find as find_preset

    preset = find_preset("statcan-labour-force")
    ontario = preset["options"]["province_vectors"]["Ontario"]
    seen = _serve(monkeypatch, lambda request: _json_response(json.loads(_fx("statcan_vector.json"))))
    _run(national.fetch_statcan(ontario))
    assert json.loads(seen[0].content)[0]["vectorId"] == 2063944


# ---------------------------------------------------------------- Statistics Canada vector finder


_ONTARIO_COORD = "2.1.0.0.0.0.0.0.0.0"
_AGRI_COORD = "1.2.0.0.0.0.0.0.0.0"


def _cube_responder(request: httpx.Request) -> httpx.Response:
    """Serve the table metadata fixture; resolve only the Ontario coordinate to a vector."""
    if request.url.path.endswith("/getCubeMetadata"):
        return _json_response(json.loads(_fx("statcan_cube.json")))
    if request.url.path.endswith("/getSeriesInfoFromCubePidCoord"):
        coordinate = json.loads(request.content)[0]["coordinate"]
        if coordinate == _ONTARIO_COORD:
            return _json_response([{"status": "SUCCESS", "object": {"vectorId": 65201211, "coordinate": coordinate}}])
        return _json_response([{"status": "FAILURE", "object": None}])
    raise AssertionError(f"unexpected URL {request.url}")


def test_statcan_table_number_parses_to_product_id():
    assert statcan_finder.parse_table("36-10-0104 Ontario") == (36100104, "Ontario")
    assert statcan_finder.parse_table("36100104 gdp") == (36100104, "gdp")
    assert statcan_finder.parse_table("ontario gdp") is None
    assert statcan_finder.table_number(36100104) == "36-10-0104"


def test_statcan_finder_resolves_matching_member_to_vector(monkeypatch):
    seen = _serve(monkeypatch, _cube_responder)
    rows, notes = _run(statcan_finder.find_vectors("36-10-0104 Ontario"))
    assert [row["id"] for row in rows] == ["v65201211"]
    row = rows[0]
    assert row["provider"] == "statcan" and row["series_id"] == "v65201211"
    assert row["dataset"] == "36-10-0104"
    assert row["title"].endswith("Geography = Ontario")
    assert row["coordinate"] == _ONTARIO_COORD
    assert any("first member" in note for note in notes)
    cube_calls = [r for r in seen if r.url.path.endswith("/getCubeMetadata")]
    assert len(cube_calls) == 1 and json.loads(cube_calls[0].content) == [{"productId": 36100104}]


def test_statcan_finder_drops_unresolved_coordinates_and_says_so(monkeypatch):
    _serve(monkeypatch, _cube_responder)
    rows, notes = _run(statcan_finder.find_vectors("36-10-0104 agriculture"))
    assert rows == []
    assert any("left out" in note for note in notes)


def test_statcan_finder_reports_no_matching_member(monkeypatch):
    _serve(monkeypatch, _cube_responder)
    rows, notes = _run(statcan_finder.find_vectors("36-10-0104 atlantis"))
    assert rows == []
    assert any("No member" in note for note in notes)


def test_statcan_finder_needs_a_table_number_and_a_word(monkeypatch):
    _serve(monkeypatch, _cube_responder)
    with pytest.raises(ProviderError) as no_table:
        _run(statcan_finder.find_vectors("ontario gdp"))
    assert no_table.value.state == "input_error"
    with pytest.raises(ProviderError) as no_word:
        _run(statcan_finder.find_vectors("36-10-0104"))
    assert no_word.value.state == "input_error"


def test_statcan_unknown_table_is_not_found(monkeypatch):
    _serve(monkeypatch, lambda request: _json_response([{"status": "FAILURE", "object": None}]))
    with pytest.raises(ProviderError) as info:
        _run(statcan_finder.find_vectors("99-99-9999 Ontario"))
    assert info.value.state == "not_found"


def test_statcan_search_goes_through_the_dispatcher(monkeypatch):
    _serve(monkeypatch, _cube_responder)
    rows, source, notes = _run(dispatch.search("statcan", "36-10-0104 Ontario"))
    assert [row["series_id"] for row in rows] == ["v65201211"]
    assert source == statcan_finder.SOURCE
    provider = next(item for item in dispatch.PROVIDERS if item["code"] == "statcan")
    assert provider["searchable"] is True
