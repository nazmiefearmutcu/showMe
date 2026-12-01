"""WITS tariff client, GTAI WITS source and sector filter, and TRDF WITS block (geo01).

No network: WITS is reached through httpx.MockTransport and the GTA call is stubbed. The WITS
answer below is a hand-written fixture in the documented dataset shape; replace it with a recorded
live answer once the WITS endpoint has been verified against the live documentation.
"""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro import wits_adapter as wits
from showme.engine.data_sources.trade import gta
from showme.engine.functions.macro import trdf as trdf_mod
from showme.engine.functions.trade.gtai import GTAIFunction

WITS_USA_2023 = {
    "dataset": [
        {"partner": "CHN", "product": "all", "indicator": "AHS-SMPL-AVRG", "year": 2023, "value": 16.2},
        {"partner": "DEU", "product": "all", "indicator": "AHS-SMPL-AVRG", "year": 2023, "value": 3.1},
        {"partner": "MEX", "product": "all", "indicator": "AHS-SMPL-AVRG", "year": 2023, "value": None},
        {"partner": "CAN", "product": "all", "indicator": "AHS-SMPL-AVRG", "year": 2023, "value": "not a number"},
    ]
}


def _run(coro):
    return asyncio.run(coro)


@pytest.fixture(autouse=True)
def _isolated_wits_cache(tmp_path, monkeypatch):
    monkeypatch.setattr(wits, "cache_dir", lambda: tmp_path / "wits-cache")
    monkeypatch.setattr(wits, "MIN_GAP_S", 0)
    monkeypatch.setattr(wits, "_paused_until", {})


def _client(handler) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


# WITS client -----------------------------------------------------------------------------


def test_parse_rows_drops_missing_and_non_numeric_values_instead_of_zeroing():
    rows = wits.parse_rows(WITS_USA_2023)
    assert [r["partner"] for r in rows] == ["CHN", "DEU"]
    assert rows[0]["value"] == 16.2


def test_parse_rows_rejects_an_unexpected_top_level_shape():
    with pytest.raises(wits.WitsError):
        wits.parse_rows("not a payload")


def test_build_url_names_reporter_year_partner_product_and_indicator():
    url = wits.build_url("USA", 2023, "all", "all", wits.INDICATORS["mfn_simple"])
    assert "/reporter/USA/year/2023/partner/all/product/all/indicator/AHS-SMPL-AVRG" in url
    assert url.endswith("?format=JSON")


def test_fetch_tariffs_returns_rows_and_caches_the_successful_answer():
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        return httpx.Response(200, json=WITS_USA_2023)

    async def go():
        async with _client(handler) as client:
            return await wits.fetch_tariffs("USA", 2023, "all", "all", client=client)

    rows = _run(go())
    assert [r["partner"] for r in rows] == ["CHN", "DEU"]
    # Second call is served from the disk cache, so no second HTTP request.
    rows_again = _run(wits.fetch_tariffs("USA", 2023, "all", "all", client=_client(handler)))
    assert len(calls) == 1
    assert rows_again == rows


def test_http_failure_raises_a_named_wits_error_and_is_not_cached():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, text="down")

    async def go():
        async with _client(handler) as client:
            await wits.fetch_tariffs("USA", 2023, "all", "all", client=client)

    with pytest.raises(wits.WitsError, match="HTTP 503"):
        _run(go())
    assert not wits.cache_dir().exists() or not any(wits.cache_dir().glob("wits-*.json"))


def test_non_json_body_is_a_named_failure():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text="<html>not json</html>")

    async def go():
        async with _client(handler) as client:
            await wits.fetch_tariffs("USA", 2023, "all", "all", client=client)

    with pytest.raises(wits.WitsError, match="non-JSON"):
        _run(go())


def test_a_failed_answer_is_not_retried_during_the_pause():
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        return httpx.Response(503, text="down")

    with pytest.raises(wits.WitsError, match="HTTP 503"):
        _run(wits.fetch_tariffs("USA", 2023, "all", "all", client=_client(handler)))
    with pytest.raises(wits.WitsError, match="not retried"):
        _run(wits.fetch_tariffs("USA", 2023, "all", "all", client=_client(handler)))
    assert len(calls) == 1


def test_a_successful_answer_with_no_rows_is_cached_so_it_is_not_refetched():
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        return httpx.Response(200, json={"dataset": []})

    assert _run(wits.fetch_tariffs("USA", 2023, "all", "all", client=_client(handler))) == []
    assert _run(wits.fetch_tariffs("USA", 2023, "all", "all", client=_client(handler))) == []
    assert len(calls) == 1


def test_unreachable_host_is_a_named_failure():
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("no route", request=request)

    async def go():
        async with _client(handler) as client:
            await wits.fetch_tariffs("USA", 2023, "all", "all", client=client)

    with pytest.raises(wits.WitsError, match="unreachable"):
        _run(go())


# GTAI: sector filter and WITS source ------------------------------------------------------


def test_gtai_is_registered_so_the_app_can_resolve_it():
    assert FunctionRegistry.get("GTAI") is not None
    assert FunctionRegistry.get("TRDF") is not None


def test_gtai_wits_source_returns_partner_tariff_rows_with_sector(monkeypatch):
    seen: dict = {}

    async def fake_fetch(reporter, year, partner, product="all", indicator=None, **_):
        seen.update(reporter=reporter, year=year, product=product)
        return wits.parse_rows(WITS_USA_2023)

    monkeypatch.setattr(wits, "fetch_tariffs", fake_fetch)
    result = _run(GTAIFunction().execute(source="wits", country="usa", year=2023, sector="8"))
    assert seen == {"reporter": "USA", "year": 2023, "product": "08"}
    assert result.data["status"] == "ok"
    assert result.data["sources"][0]["id"] == "wits_tariffs"
    assert result.data["rows"][0]["affected"] == "CHN"
    assert result.data["rows"][0]["tariff_pct"] == 16.2
    assert result.data["rows"][0]["sector"] == "08"
    assert result.metadata["data_mode"] == "live"


def test_gtai_wits_requires_an_iso3_reporter_and_says_so(monkeypatch):
    async def must_not_call(*a, **k):
        raise AssertionError("WITS must not be called without an ISO3 reporter")

    monkeypatch.setattr(wits, "fetch_tariffs", must_not_call)
    result = _run(GTAIFunction().execute(source="wits", country="United States"))
    assert result.data["status"] == "input_error"
    assert "ISO3" in result.data["reason"]
    assert result.metadata["live"] is False


def test_gtai_wits_failure_is_provider_unavailable_with_no_rows(monkeypatch):
    async def down(*a, **k):
        raise wits.WitsError("WITS HTTP 503")

    monkeypatch.setattr(wits, "fetch_tariffs", down)
    result = _run(GTAIFunction().execute(source="wits", country="USA"))
    assert result.data["status"] == "provider_unavailable"
    assert result.data["rows"] == []
    assert result.data["reason"] == "WITS HTTP 503"


def test_gtai_rejects_a_sector_that_is_not_a_hs_chapter(monkeypatch):
    result = _run(GTAIFunction().execute(sector="steel"))
    assert result.data["status"] == "input_error"
    assert "2-digit HS chapter" in result.data["reason"]


@pytest.mark.parametrize("sector", ["00", "0", "100"])
def test_gtai_rejects_sector_codes_outside_the_hs_chapter_range(sector):
    result = _run(GTAIFunction().execute(sector=sector))
    assert result.data["status"] == "input_error"


def test_gtai_rejects_an_unknown_source():
    result = _run(GTAIFunction().execute(source="ftp"))
    assert result.data["status"] == "input_error"


def test_gtai_gta_sector_filter_keeps_only_matching_rows(monkeypatch):
    monkeypatch.setenv("GTA_API_KEY", "test-key-not-real")

    async def fake_fetch(*, days, limit=200, client=None):
        return [
            {"country": "China", "intervention_type": "Tariff", "sector": "Chapter 85 electronics", "date_announced": "2026-10-01"},
            {"country": "China", "intervention_type": "Subsidy", "sector": "Chapter 10 cereals", "date_announced": "2026-10-02"},
        ]

    monkeypatch.setattr(gta, "fetch_interventions", fake_fetch)
    result = _run(GTAIFunction().execute(source="gta", sector="85"))
    assert result.data["status"] == "ok"
    assert [r["intervention_type"] for r in result.data["rows"]] == ["Tariff"]
    assert result.data["filters"]["sector"] == "85"


def test_gtai_gta_without_key_still_reports_key_missing_for_sector_query(monkeypatch):
    monkeypatch.delenv("GTA_API_KEY", raising=False)
    result = _run(GTAIFunction().execute(sector="85"))
    assert result.data["status"] == "key_missing"
    assert result.data["rows"] == []


# TRDF: WITS block -------------------------------------------------------------------------


def test_trdf_wits_block_matches_tariffs_to_partners_by_iso3(monkeypatch):
    async def fake_fetch(reporter, year, partner, product="all", indicator=None, **_):
        return wits.parse_rows(WITS_USA_2023)

    monkeypatch.setattr(wits, "fetch_tariffs", fake_fetch)
    partners = [
        {"iso3": "CHN", "partner_code": 156},
        {"iso3": "MEX", "partner_code": 484},
        {"iso3": None, "partner_code": 999},
    ]
    block = _run(trdf_mod._wits_tariffs({"iso3": "USA"}, 2023, partners, want=True))
    assert block["status"] == "ok"
    assert partners[0]["tariff_pct"] == 16.2
    assert partners[1]["tariff_pct"] is None  # present in WITS but no value: a gap
    assert partners[2]["tariff_pct"] is None  # no ISO3 to match: a gap
    assert block["indicator"] == wits.INDICATORS["mfn_simple"]


def test_trdf_wits_unavailable_leaves_every_tariff_null(monkeypatch):
    async def down(*a, **k):
        raise wits.WitsError("WITS unreachable: ConnectError")

    monkeypatch.setattr(wits, "fetch_tariffs", down)
    partners = [{"iso3": "CHN"}]
    block = _run(trdf_mod._wits_tariffs({"iso3": "USA"}, 2023, partners, want=True))
    assert block["status"] == "provider_unavailable"
    assert block["rows"] == []
    assert partners[0]["tariff_pct"] is None


def test_trdf_wits_can_be_switched_off_without_a_call(monkeypatch):
    async def must_not_call(*a, **k):
        raise AssertionError("WITS must not be called when switched off")

    monkeypatch.setattr(wits, "fetch_tariffs", must_not_call)
    partners = [{"iso3": "CHN"}]
    block = _run(trdf_mod._wits_tariffs({"iso3": "USA"}, 2023, partners, want=False))
    assert block["status"] == "not_requested"
    assert partners[0]["tariff_pct"] is None


def test_trdf_wits_rows_that_match_no_ranked_partner_are_no_data_not_ok(monkeypatch):
    # WITS keys partners by numeric M49 code here, so no ISO3 partner can match. The block must say
    # so instead of reporting ok with a column of dashes.
    async def numeric_keys(*a, **k):
        return wits.parse_rows({"dataset": [{"partner": "842", "value": 16.2}]})

    monkeypatch.setattr(wits, "fetch_tariffs", numeric_keys)
    partners = [{"iso3": "CHN"}, {"iso3": "DEU"}]
    block = _run(trdf_mod._wits_tariffs({"iso3": "USA"}, 2023, partners, want=True))
    assert block["status"] == "no_data"
    assert "did not match" in block["reason"]
    assert [p["tariff_pct"] for p in partners] == [None, None]


def test_wits_fixture_is_json_serialisable_like_a_real_answer():
    # Guards the fixture shape used above against accidental edits.
    assert json.loads(json.dumps(WITS_USA_2023)) == WITS_USA_2023
