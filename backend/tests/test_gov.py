"""GOV — Open Government Data. Every network call is mocked; the disk cache is redirected to tmp_path.

Covers CKAN dataset/organisation normalisation, portal validation, resource preview parsing,
Fiscal Data gaps, Census sentinels and key handling, the Congress needs_key state, honest
provider failures, the cache, and registration.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro import govdata_adapter as gd
from showme.engine.functions.macro.gov import GOVFunction, _bill_url, _ordinal


@pytest.fixture(autouse=True)
def _isolated_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gd, "CACHE_DIR", tmp_path / "cache")
    monkeypatch.delenv(gd.CONGRESS_KEY_ENV, raising=False)
    monkeypatch.delenv(gd.CENSUS_KEY_ENV, raising=False)


def _run(**params: Any) -> dict[str, Any]:
    result = asyncio.run(GOVFunction().execute(**params))
    return result.data


def _run_full(**params: Any):  # type: ignore[no-untyped-def]
    return asyncio.run(GOVFunction().execute(**params))


def _no_network(monkeypatch: pytest.MonkeyPatch) -> None:
    async def boom(*_a: Any, **_k: Any) -> Any:
        raise AssertionError("network must not be called in this test")

    monkeypatch.setattr(gd, "_get_json", boom)
    monkeypatch.setattr(gd, "_stream_text", boom)


def test_gov_is_registered() -> None:
    assert FunctionRegistry.get("GOV") is GOVFunction
    assert GOVFunction.description


CKAN_SEARCH = {
    "success": True,
    "result": {
        "count": 2,
        "results": [
            {
                "id": "ds-1",
                "name": "air-quality-2025",
                "title": "Air quality 2025",
                "organization": {"name": "epa", "title": "Environmental Protection Agency"},
                "metadata_modified": "2026-10-01T12:00:00",
                "tags": [{"name": "air"}, {"name": "environment"}],
                "notes": "Hourly readings.",
                "resources": [
                    {"id": "r1", "name": "Readings", "format": "csv", "size": 2048,
                     "url": "https://data.example.gov/readings.csv", "last_modified": "2026-10-01"},
                    {"id": "r2", "name": "Metadata", "format": "JSON", "url": "https://data.example.gov/meta.json"},
                ],
            },
            {"id": "ds-2", "name": "empty-one", "title": "Empty one", "resources": []},
        ],
    },
}


def test_ckan_search_normalises_datasets_resources_and_links(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: dict[str, Any] = {}

    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        seen["url"] = url
        seen["params"] = params
        return CKAN_SEARCH, None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="ckan", portal="data_gov_uk", query="air quality", rows=5)

    assert data["status"] == "ok"
    assert seen["url"] == "https://ckan.publishing.service.gov.uk/api/3/action/package_search"
    assert seen["params"]["q"] == "air quality"
    assert seen["params"]["rows"] == 5
    first, second = data["datasets"]
    assert first["title"] == "Air quality 2025"
    assert first["organization"] == "Environmental Protection Agency"
    assert first["formats"] == ["CSV", "JSON"]
    assert first["resource_count"] == 2
    assert first["resources"][0]["size_bytes"] == 2048
    assert first["resources"][1]["size_bytes"] is None  # a missing size is a gap, not zero
    assert first["url"] == "https://www.data.gov.uk/dataset/air-quality-2025"
    assert second["organization"] is None
    assert second["formats"] == []
    assert data["count"] == 2


def test_ckan_empty_search_is_no_data_not_rows(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        return {"success": True, "result": {"count": 0, "results": []}}, None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="ckan", portal="hdx", query="zzz-nothing")
    assert data["status"] == "no_data"
    assert data["datasets"] == []
    assert "zzz-nothing" in data["reason"]
    assert data["source"].endswith("Humanitarian Data Exchange (HDX)")


def test_ckan_portal_failure_is_provider_unavailable_without_url(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        return None, "unreachable (ConnectError)"

    monkeypatch.setattr(gd, "_get_json", fake_get)
    result = _run_full(source="ckan", portal="open_canada")
    assert result.data["status"] == "provider_unavailable"
    assert "ConnectError" in result.data["reason"]
    assert "http" not in result.data["reason"].lower()
    assert result.sources == []


def test_custom_portal_requires_https_base() -> None:
    data = _run(source="ckan", portal="custom", base_url="http://insecure.example.org")
    assert data["status"] == "input_error"
    assert "https" in data["reason"]


def test_custom_portal_appends_action_path(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: dict[str, Any] = {}

    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        seen["url"] = url
        return {"success": True, "result": {"count": 0, "results": []}}, None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    _run(source="ckan", portal="custom", base_url="https://ckan.example.org/", query="x")
    assert seen["url"] == "https://ckan.example.org/api/3/action/package_search"


def test_unknown_portal_and_view_are_input_errors() -> None:
    assert _run(source="ckan", portal="atlantis")["status"] == "input_error"
    assert _run(source="ckan", view="widgets")["status"] == "input_error"


def test_unknown_source_is_input_error() -> None:
    data = _run(source="eurostat")
    assert data["status"] == "input_error"


def test_organisations_view_lists_publishers(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        assert url.endswith("/organization_list")
        return {"success": True, "result": [
            {"name": "hdx-team", "title": "HDX Team", "package_count": 12, "description": "x"},
            {"name": "unknown", "title": None},
        ]}, None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="ckan", portal="hdx", view="organizations")
    assert data["status"] == "ok"
    assert data["organizations"][0]["package_count"] == 12
    assert data["organizations"][1]["package_count"] is None


CSV_BODY = "country,year,value\nUS,2024,1.5\nDE,2024,\nFR,2024,2.25\nTRUNC"


def test_resource_preview_parses_csv_rows(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_stream(url: str) -> tuple[str, bool, None]:
        return "country,year,value\nUS,2024,1.5\nDE,2024,\nFR,2024,2.25\n", False, None

    monkeypatch.setattr(gd, "_stream_text", fake_stream)
    data = _run(source="ckan", resource_url="https://data.example.org/a.csv")
    assert data["status"] == "ok"
    preview = data["preview"]
    assert preview["format"] == "CSV"
    assert preview["columns"] == ["country", "year", "value"]
    assert preview["row_count_seen"] == 3
    assert preview["rows"][1]["value"] is None  # empty cell is a gap
    assert preview["truncated"] is False


def test_truncated_csv_drops_partial_last_line(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_stream(url: str) -> tuple[str, bool, None]:
        return CSV_BODY, True, None

    monkeypatch.setattr(gd, "_stream_text", fake_stream)
    data = _run(source="ckan", resource_url="https://data.example.org/big.csv")
    preview = data["preview"]
    assert preview["truncated"] is True
    assert preview["row_count_seen"] == 3  # the cut-off TRUNC line is not counted as a row


def test_json_resource_preview_builds_columns(monkeypatch: pytest.MonkeyPatch) -> None:
    body = json.dumps([{"iso": "KEN", "score": 3}, {"iso": "SOM", "score": None, "tags": ["a", "b"]}])

    async def fake_stream(url: str) -> tuple[str, bool, None]:
        return body, False, None

    monkeypatch.setattr(gd, "_stream_text", fake_stream)
    data = _run(source="ckan", resource_url="https://data.example.org/x.json")
    preview = data["preview"]
    assert preview["format"] == "JSON"
    assert preview["columns"] == ["iso", "score", "tags"]
    assert preview["rows"][1]["score"] is None
    assert preview["rows"][1]["tags"] == '["a", "b"]'


def test_unreadable_resource_is_reported_not_invented(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_stream(url: str) -> tuple[str, bool, None]:
        return "<html>not a table</html>", False, None

    monkeypatch.setattr(gd, "_stream_text", fake_stream)
    result = _run_full(source="ckan", resource_url="https://data.example.org/page.html")
    assert result.data["status"] == "provider_unavailable"
    assert "raw download" in result.data["reason"]


def test_resource_url_must_be_http() -> None:
    # The scheme guard runs before any socket is opened, so no network mock is needed.
    text, truncated, error = asyncio.run(gd._stream_text("file:///etc/passwd"))
    assert text is None and error == "resource URL must be http or https"


def test_treasury_rows_gaps_and_latest_date(monkeypatch: pytest.MonkeyPatch) -> None:
    payload = {"data": [
        {"record_date": "2026-11-27", "security_desc": "Treasury Bills", "avg_interest_rate_amt": "4.12"},
        {"record_date": "2026-11-27", "security_desc": "Treasury Notes", "avg_interest_rate_amt": None},
        {"record_date": "2026-10-31", "security_desc": "Treasury Bills", "avg_interest_rate_amt": "4.05"},
    ]}

    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        assert url.endswith("/avg_interest_rates")
        assert params["page[size]"] == 60
        return payload, None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="treasury", dataset="avg_interest_rates")
    assert data["status"] == "ok"
    assert data["as_of"] == "2026-11-27"
    assert data["rows"][0]["avg_interest_rate_amt"] == pytest.approx(4.12)
    assert data["rows"][1]["avg_interest_rate_amt"] is None
    assert data["rows"][0]["group"] == "Treasury Bills"
    assert data["unit"] == "%"


def test_treasury_unknown_dataset_and_unreachable(monkeypatch: pytest.MonkeyPatch) -> None:
    assert _run(source="treasury", dataset="nope")["status"] == "input_error"

    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        return None, "HTTP 503"

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="treasury", dataset="debt_to_the_penny")
    assert data["status"] == "provider_unavailable"
    assert "HTTP 503" in data["reason"]


def test_census_sentinels_become_gaps_and_key_stays_private(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(gd.CENSUS_KEY_ENV, "SECRET-CENSUS-KEY")
    seen: dict[str, Any] = {}
    payload = [
        ["NAME", "B01003_001E", "state"],
        ["Alabama", "5100000", "01"],
        ["Alaska", "-666666666", "02"],
        ["Arizona", "7400000", "04"],
    ]

    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        if url.endswith("/variables/B01003_001E.json"):
            return {"label": "Estimate!!Total population"}, None
        seen["params"] = params
        return payload, None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    result = _run_full(source="census", year=2023, variable="B01003_001E")
    data = result.data
    assert data["status"] == "ok"
    assert seen["params"]["key"] == "SECRET-CENSUS-KEY"
    assert [s["name"] for s in data["states"]] == ["Arizona", "Alabama", "Alaska"]
    assert data["states"][-1]["value"] is None
    assert data["variable_label"] == "Estimate!!Total population"
    assert data["as_of"] == "ACS 5-year 2023"
    assert "SECRET-CENSUS-KEY" not in json.dumps(result.to_dict())


def test_census_without_key_is_labelled_keyless(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        if url.endswith(".json"):
            return None, "HTTP 404"
        assert "key" not in (params or {})
        return [["NAME", "B19013_001E", "state"], ["Ohio", "61000", "39"]], None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="census", variable="B19013_001E")
    assert data["status"] == "ok"
    assert "keyless" in data["key_note"]
    assert data["variable_label"] == "Median household income"  # curated fallback when the label lookup fails


def test_census_all_suppressed_is_no_data(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        if url.endswith(".json"):
            return {"label": "x"}, None
        return [["NAME", "B25001_001E", "state"], ["Guam", "-222222222", "66"]], None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="census", variable="B25001_001E")
    assert data["status"] == "no_data"
    assert "suppressed" in data["reason"]


def test_census_bad_variable_is_input_error() -> None:
    assert _run(source="census", variable="B99999_001E")["status"] == "input_error"


def test_congress_without_key_is_needs_key_and_makes_no_call(monkeypatch: pytest.MonkeyPatch) -> None:
    _no_network(monkeypatch)
    result = _run_full(source="congress")
    assert result.data["status"] == "needs_key"
    assert "CONGRESS_API_KEY" in result.data["reason"]
    assert "bills" not in result.data
    assert result.sources == []


def test_congress_bills_normalised_with_type_summary(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(gd.CONGRESS_KEY_ENV, "CONGRESS-SECRET")
    seen: dict[str, Any] = {}
    payload = {
        "bills": [
            {"congress": 119, "type": "HR", "number": "1234", "title": "A bill",
             "originChamber": "House", "latestAction": {"actionDate": "2026-11-20", "text": "Referred."},
             "updateDate": "2026-11-21"},
            {"congress": 119, "type": "S", "number": "77", "title": "Another",
             "latestAction": {}},
            {"congress": 119, "type": "HR", "number": "9", "title": "Third"},
        ],
        "pagination": {"count": 4312},
    }

    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        seen["params"] = dict(params or {})
        return payload, None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    result = _run_full(source="congress", limit=3)
    data = result.data
    assert data["status"] == "ok"
    assert seen["params"]["api_key"] == "CONGRESS-SECRET"
    assert seen["params"]["limit"] == 3
    first = data["bills"][0]
    assert first["url"] == "https://www.congress.gov/bill/119th-congress/house-bill/1234"
    assert first["latest_action_date"] == "2026-11-20"
    assert data["bills"][1]["latest_action_date"] is None
    assert data["type_summary"] == [{"type": "HR", "count": 2}, {"type": "S", "count": 1}]
    assert data["total_count"] == 4312
    assert "CONGRESS-SECRET" not in json.dumps(result.to_dict())


def test_congress_failure_is_provider_unavailable(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(gd.CONGRESS_KEY_ENV, "k")

    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        return None, "HTTP 403"

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="congress")
    assert data["status"] == "provider_unavailable"
    assert "HTTP 403" in data["reason"]


def test_bill_url_ordinals_and_unknown_type() -> None:
    assert _ordinal(1) == "1st"
    assert _ordinal(2) == "2nd"
    assert _ordinal(3) == "3rd"
    assert _ordinal(11) == "11th"
    assert _ordinal(119) == "119th"
    assert _bill_url(118, "S", "5") == "https://www.congress.gov/bill/118th-congress/senate-bill/5"
    assert _bill_url(118, "ZZ", "5") is None


def test_second_identical_call_is_served_from_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = {"n": 0}

    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        calls["n"] += 1
        return CKAN_SEARCH, None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    first = _run_full(source="ckan", portal="data_gov_uk", query="cached")
    assert first.metadata["cache_hit"] is False
    async def must_not_call(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        raise AssertionError("cache miss: network was called")

    monkeypatch.setattr(gd, "_get_json", must_not_call)
    second = _run_full(source="ckan", portal="data_gov_uk", query="cached")
    assert second.metadata["cache_hit"] is True
    assert second.data["datasets"][0]["title"] == "Air quality 2025"
    assert calls["n"] == 1


def test_failed_answers_are_never_cached(monkeypatch: pytest.MonkeyPatch) -> None:
    async def down(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        return None, "unreachable (ReadTimeout)"

    monkeypatch.setattr(gd, "_get_json", down)
    assert _run(source="ckan", portal="data_gov_uk", query="retry-me")["status"] == "provider_unavailable"

    async def up(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        return CKAN_SEARCH, None

    monkeypatch.setattr(gd, "_get_json", up)
    assert _run(source="ckan", portal="data_gov_uk", query="retry-me")["status"] == "ok"


def test_ckan_resource_links_must_be_http_or_https(monkeypatch: pytest.MonkeyPatch) -> None:
    """A portal can publish a javascript: resource link; the UI must never receive it as an href."""
    pkg = {
        "id": "p1",
        "name": "ds",
        "title": "DS",
        "resources": [
            {"id": "r1", "name": "bad", "format": "CSV", "url": "javascript:alert(1)"},
            {"id": "r2", "name": "good", "format": "CSV", "url": "https://data.example.org/a.csv"},
        ],
    }

    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        return {"success": True, "result": {"count": 1, "results": [pkg]}}, None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="ckan", portal="data_gov_uk", query="ds")
    resources = data["datasets"][0]["resources"]
    assert resources[0]["url"] is None
    assert resources[1]["url"] == "https://data.example.org/a.csv"


def test_treasury_text_fields_stay_text_and_amounts_stay_numeric(monkeypatch: pytest.MonkeyPatch) -> None:
    payload = {"data": [
        {"record_date": "2026-11-27", "security_desc": "Treasury Bills",
         "security_type_desc": "Marketable", "avg_interest_rate_amt": "4.12"},
    ]}

    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        return payload, None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="treasury", dataset="avg_interest_rates")
    assert data["rows"][0]["security_type_desc"] == "Marketable"
    assert data["rows"][0]["avg_interest_rate_amt"] == pytest.approx(4.12)


def test_duplicate_csv_headers_keep_every_column(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_stream(url: str) -> tuple[str, bool, None]:
        return "a,a,b\n1,2,3\n", False, None

    monkeypatch.setattr(gd, "_stream_text", fake_stream)
    data = _run(source="ckan", portal="data_gov_uk", resource_url="https://data.example.org/dup.csv")
    preview = data["preview"]
    assert preview["columns"] == ["a", "a_2", "b"]
    assert preview["rows"][0] == {"a": "1", "a_2": "2", "b": "3"}


def test_data_gov_uses_the_new_catalog_search_not_the_retired_ckan_api(monkeypatch, tmp_path):
    # data.gov's CKAN action API answers 404 since the 2026 catalog rewrite.
    import asyncio as _asyncio

    from showme.engine.data_sources.macro import govdata_adapter as gd
    from showme.engine.functions.macro.gov import GOVFunction

    monkeypatch.setattr(gd, "CACHE_DIR", tmp_path)
    calls = []

    async def fake_get_json(url, params=None):
        calls.append(url)
        if url == gd.DATAGOV_SEARCH_URL:
            return {"after": "x", "results": [{
                "identifier": "abc", "slug": "quarterly-gdp", "title": "Quarterly GDP",
                "organization": {"name": "Bureau of Economic Analysis", "slug": "bea"},
                "keyword": ["gdp", "economy"], "description": "GDP by quarter.",
                "dcat": {"modified": "2026-10-01", "distribution": [
                    {"title": "CSV", "format": "CSV", "downloadURL": "https://example.gov/gdp.csv"},
                    {"title": "Docs", "mediaType": "text/html", "accessURL": "https://example.gov/docs"},
                ]},
            }]}, None
        if url == gd.DATAGOV_ORGS_URL:
            return {"organizations": [
                {"slug": "small", "name": "Small Office", "dataset_count": 3, "organization_type": "Federal Government"},
                {"slug": "census", "name": "Census Bureau", "dataset_count": 900, "organization_type": "Federal Government"},
            ], "total": 2}, None
        return None, "HTTP 404"

    monkeypatch.setattr(gd, "_get_json", fake_get_json)

    async def run():
        fn = GOVFunction()
        search = await fn.execute(source="ckan", portal="data_gov", query="gdp", rows=5)
        orgs = await fn.execute(source="ckan", portal="data_gov", view="organizations", rows=5)
        return search, orgs

    search, orgs = _asyncio.run(run())
    assert all("/api/3/action" not in c for c in calls)
    ds = search.data["datasets"][0]
    assert search.data["status"] == "ok"
    assert ds["title"] == "Quarterly GDP" and ds["organization"] == "Bureau of Economic Analysis"
    assert ds["url"] == "https://catalog.data.gov/dataset/quarterly-gdp"
    assert ds["formats"] == ["CSV", "HTML"]
    assert ds["resources"][0]["url"] == "https://example.gov/gdp.csv"
    assert [o["title"] for o in orgs.data["organizations"]] == ["Census Bureau", "Small Office"]


# ── Census presets: County Business Patterns and keyless trade ───────────


def test_cbp_states_gaps_labels_and_sector_params(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: dict[str, Any] = {}
    payload = [
        ["NAME", "ESTAB", "state", "NAICS2017"],
        ["Alabama", "10342", "01", "72"],
        ["Alaska", "N", "02", "72"],
        ["Arizona", "21000", "04", "72"],
    ]

    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        if url.endswith("/cbp/variables/ESTAB.json"):
            seen["label_url"] = url
            return {"label": "Number of establishments"}, None
        seen["url"] = url
        seen["params"] = params
        return payload, None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="census", preset="business", naics="72", metric="ESTAB", year=2022)
    assert data["status"] == "ok"
    assert seen["url"].endswith("/2022/cbp")
    assert seen["params"]["NAICS2017"] == "72"
    assert seen["params"]["get"] == "NAME,ESTAB"
    assert seen["label_url"].endswith("/2022/cbp/variables/ESTAB.json")
    assert data["source_key"] == "census_cbp"
    assert data["as_of"] == "County Business Patterns 2022"
    assert data["naics_label"] == "Accommodation and food services"
    assert data["variable_label"] == "Number of establishments · NAICS 72 Accommodation and food services"
    assert [s["name"] for s in data["states"]] == ["Arizona", "Alabama", "Alaska"]
    assert data["states"][-1]["value"] is None


def test_cbp_bad_sector_or_metric_is_input_error_and_no_call(monkeypatch: pytest.MonkeyPatch) -> None:
    _no_network(monkeypatch)
    bad_naics = _run(source="census", preset="business", naics="99")
    assert bad_naics["status"] == "input_error"
    bad_metric = _run(source="census", preset="business", naics="72", metric="REVENUE")
    assert bad_metric["status"] == "input_error"


def test_cbp_year_is_clamped_to_the_published_range(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: dict[str, Any] = {}

    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        if url.endswith(".json"):
            return None, "HTTP 404"
        seen["url"] = url
        return [["NAME", "EMP", "state", "NAICS2017"], ["Ohio", "5000", "39", "62"]], None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="census", preset="business", naics="62", metric="EMP", year=2024)
    assert seen["url"].endswith("/2022/cbp")
    assert data["year"] == 2022
    assert data["states"][0]["value"] == 5000.0


def test_cbp_failure_is_provider_unavailable(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        return None, "unreachable (ConnectError)"

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="census", preset="business", naics="23", metric="PAYANN")
    assert data["status"] == "provider_unavailable"
    assert "states" not in data
    assert "ConnectError" in str(data["reason"])


def test_trade_keeps_total_rows_and_computes_balance(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[dict[str, Any]] = []
    exports = [
        ["ALL_VAL_MO", "CTY_CODE", "CTY_NAME", "E_COMMODITY", "time"],
        ["300000000000", "0000", "ALL COUNTRIES", "TOTAL FOR ALL COMMODITIES", "2026-06"],
        ["999", "0000", "ALL COUNTRIES", "84 MACHINERY", "2026-06"],
        ["310000000000", "0000", "ALL COUNTRIES", "TOTAL FOR ALL COMMODITIES", "2026-07"],
    ]
    imports = [
        ["GEN_VAL_MO", "CTY_CODE", "CTY_NAME", "I_COMMODITY", "time"],
        ["330000000000", "0000", "ALL COUNTRIES", "TOTAL FOR ALL COMMODITIES", "2026-06"],
        ["N", "0000", "ALL COUNTRIES", "TOTAL FOR ALL COMMODITIES", "2026-07"],
    ]

    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        seen.append({"url": url, "params": dict(params or {})})
        return (exports if url.endswith("/exports/hs") else imports), None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="census", preset="trade", months=6)
    assert data["status"] == "ok"
    assert data["source_key"] == "census_trade"
    assert data["unit"] == "USD"
    by_period = {r["period"]: r for r in data["rows"]}
    assert by_period["2026-06"]["exports"] == 300000000000.0
    assert by_period["2026-06"]["imports"] == 330000000000.0
    assert by_period["2026-06"]["balance"] == -30000000000.0
    # A suppressed import month is a gap: no balance, never zero.
    assert by_period["2026-07"]["imports"] is None
    assert by_period["2026-07"]["balance"] is None
    assert data["as_of"] == "Trade through 2026-07"
    export_call = next(c for c in seen if c["url"].endswith("/exports/hs"))
    assert export_call["url"].startswith(gd.TRADE_BASE)
    assert export_call["params"]["CTY_CODE"] == gd.TRADE_ALL_COUNTRIES
    assert export_call["params"]["get"].startswith("ALL_VAL_MO")
    assert export_call["params"]["time"].startswith("from ")


def test_trade_window_spans_the_requested_months(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[dict[str, Any]] = []

    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        seen.append(dict(params or {}))
        return [["ALL_VAL_MO", "time", "CTY_CODE", "CTY_NAME"], ["1", "2026-01", "0000", "ALL"]], None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="census", preset="trade", months=4)
    start, end = data["window"]["start"], data["window"]["end"]
    assert end > start
    year_s, month_s = start.split("-")
    year_e, month_e = end.split("-")
    assert (int(year_e) * 12 + int(month_e)) - (int(year_s) * 12 + int(month_s)) == 3
    assert seen[0]["time"] == f"from {start} to {end}"


def test_trade_one_side_down_is_partial_not_invented(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        if url.endswith("/imports/hs"):
            return None, "HTTP 500"
        # The total row must be identified by its commodity column (review fix: a row without
        # it is not a month total). The old fixture had no commodity column and relied on that.
        return [["ALL_VAL_MO", "CTY_CODE", "E_COMMODITY", "time"],
                ["100", "0000", "TOTAL FOR ALL COMMODITIES", "2026-05"]], None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="census", preset="trade")
    assert data["status"] == "ok"
    row = data["rows"][0]
    assert row["exports"] == 100.0
    assert row["imports"] is None
    assert row["balance"] is None
    assert "imports unavailable" in str(data["partial_reason"])


def test_trade_both_down_is_provider_unavailable(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        return None, "unreachable (ReadTimeout)"

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="census", preset="trade")
    assert data["status"] == "provider_unavailable"
    assert "rows" not in data
    assert "ReadTimeout" in str(data["reason"])


def test_census_unknown_preset_is_input_error(monkeypatch: pytest.MonkeyPatch) -> None:
    _no_network(monkeypatch)
    data = _run(source="census", preset="housing")
    assert data["status"] == "input_error"


def test_trade_month_without_total_row_is_a_gap_not_a_commodity_value(monkeypatch: pytest.MonkeyPatch) -> None:
    """Review fix: only the all-commodities total is a month's total. A commodity row never stands in for it."""
    exports = [
        ["ALL_VAL_MO", "CTY_CODE", "CTY_NAME", "E_COMMODITY", "time"],
        ["999", "0000", "ALL COUNTRIES", "84 MACHINERY", "2026-06"],
    ]
    imports = [
        ["GEN_VAL_MO", "CTY_CODE", "CTY_NAME", "I_COMMODITY", "time"],
        ["330000000000", "0000", "ALL COUNTRIES", "TOTAL FOR ALL COMMODITIES", "2026-06"],
    ]

    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        return (exports if url.endswith("/exports/hs") else imports), None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="census", preset="trade", months=3)
    by_period = {r["period"]: r for r in data["rows"]}
    assert by_period["2026-06"]["exports"] is None
    assert by_period["2026-06"]["balance"] is None
    assert by_period["2026-06"]["imports"] == 330000000000.0


def test_trade_without_commodity_column_is_unexpected_shape(monkeypatch: pytest.MonkeyPatch) -> None:
    """Review fix: without the commodity column the total cannot be identified, so nothing is summed."""
    exports = [
        ["ALL_VAL_MO", "CTY_CODE", "CTY_NAME", "time"],
        ["300000000000", "0000", "ALL COUNTRIES", "2026-06"],
    ]
    imports = [
        ["GEN_VAL_MO", "CTY_CODE", "CTY_NAME", "I_COMMODITY", "time"],
        ["330000000000", "0000", "ALL COUNTRIES", "TOTAL FOR ALL COMMODITIES", "2026-06"],
    ]

    async def fake_get(url: str, params: dict[str, Any] | None = None) -> tuple[Any, None]:
        return (exports if url.endswith("/exports/hs") else imports), None

    monkeypatch.setattr(gd, "_get_json", fake_get)
    data = _run(source="census", preset="trade", months=3)
    assert data["status"] == "ok"
    assert data["partial_reason"] is not None and "exports unavailable" in data["partial_reason"]
    assert all(r["exports"] is None for r in data["rows"])


def test_census_nan_and_infinite_cells_are_gaps() -> None:
    """Review fix: float('nan') and inf are not numbers; they must never reach a row as a value."""
    assert gd._census_number("nan") is None
    assert gd._census_number("inf") is None
    assert gd._census_number("-666666666") is None
    assert gd._census_number("N") is None
    assert gd._census_number("12.5") == 12.5
