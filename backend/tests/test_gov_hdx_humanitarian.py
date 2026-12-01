"""GOV humanitarian view (HDX preset): locations, crisis-theme counts, publishers and a dataset list.

The HDX answers are recorded fixtures (tests/fixtures/macro_w3/hdx_*.json, captured live from
data.humdata.org). Network calls are replaced by a router over the CKAN URLs; no test reaches HDX.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro import govdata_adapter as gd
from showme.engine.functions.macro import gov as gov_mod
from showme.engine.functions.macro.gov import GOVFunction

FIX = Path(__file__).parent / "fixtures" / "macro_w3"

# Text-match dataset counts recorded from HDX package_search (q=<term>, rows=0) on 2026-11-29.
THEME_COUNTS = {
    "conflict": 2242,
    "flood": 3632,
    "drought": 996,
    "earthquake": 1253,
    "cholera": 30,
    "refugee": 3494,
    "food security": 1404,
    "population": 11084,
}


def _fixture(name: str) -> Any:
    return json.loads((FIX / name).read_text(encoding="utf-8"))


FACETS = _fixture("hdx_facets_groups.json")
SYR_PAGE = _fixture("hdx_syr_datasets.json")
ORGS = _fixture("hdx_organization_list.json")


@pytest.fixture(autouse=True)
def _isolated_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gd, "CACHE_DIR", tmp_path / "cache")


def _router(
    monkeypatch: pytest.MonkeyPatch,
    *,
    fail: frozenset[str] = frozenset(),
    calls: list[tuple[str, dict[str, Any]]] | None = None,
) -> None:
    """Route the CKAN GETs the humanitarian view makes. ``fail`` names sections to break."""

    async def fake_get_json(url: str, params: dict[str, Any] | None = None) -> tuple[Any, str | None]:
        p = dict(params or {})
        if calls is not None:
            calls.append((url, p))
        if url.endswith("/organization_list"):
            if "publishers" in fail:
                return None, "HTTP 500"
            return ORGS, None
        if url.endswith("/package_search"):
            if "fq" in p:
                if p.get("rows") == 0:
                    # Curated group counts (rows=0): 100 datasets per member location, or a gap when failed.
                    if "groups" in fail:
                        return None, "HTTP 500"
                    members = str(p["fq"])[len("groups:("):-1].split(" OR ")
                    return {"success": True, "result": {"count": 100 * len(members), "results": []}}, None
                if "datasets" in fail:
                    return None, "HTTP 503"
                return SYR_PAGE, None
            if "facet.field" in p:
                if "facets" in fail:
                    return None, "unreachable (ConnectError)"
                return FACETS, None
            term = str(p.get("q"))
            if term in THEME_COUNTS:
                if f"theme:{term}" in fail:
                    return None, "HTTP 429"
                return {"success": True, "result": {"count": THEME_COUNTS[term], "results": []}}, None
        return None, "unexpected URL in test router"

    monkeypatch.setattr(gd, "_get_json", fake_get_json)


def _run(**params: Any) -> dict[str, Any]:
    return asyncio.run(GOVFunction().execute(source="ckan", view="humanitarian", **params)).data


def test_humanitarian_view_is_a_registered_option_of_gov() -> None:
    assert FunctionRegistry.get("GOV") is GOVFunction


def test_locations_come_from_hdx_facets_sorted_by_dataset_count(monkeypatch: pytest.MonkeyPatch) -> None:
    _router(monkeypatch)
    data = _run()
    assert data["status"] == "ok"
    assert data["view"] == "humanitarian"
    counts = [c["dataset_count"] for c in data["countries"]]
    assert counts == sorted(counts, reverse=True)
    assert data["countries"][0]["code"] == "world"
    syria = next(c for c in data["countries"] if c["code"] == "syr")
    assert syria["name"] == "Syrian Arab Republic"
    assert syria["dataset_count"] == 390
    assert data["source"].startswith("Humanitarian Data Exchange")
    assert data["as_of"]


def test_crisis_themes_are_text_match_counts_with_their_term(monkeypatch: pytest.MonkeyPatch) -> None:
    _router(monkeypatch)
    themes = {t["term"]: t for t in _run()["themes"]}
    assert themes["conflict"]["dataset_count"] == 2242
    assert themes["cholera"]["dataset_count"] == 30
    assert themes["food security"]["label"] == "Food security"
    assert all(t["gap_reason"] is None for t in themes.values())


def test_publishers_are_listed_with_package_counts(monkeypatch: pytest.MonkeyPatch) -> None:
    _router(monkeypatch)
    publishers = _run()["organizations"]
    assert len(publishers) == len(ORGS["result"])
    assert all(p["name"] for p in publishers)
    assert all(isinstance(p["package_count"], int) for p in publishers if p["package_count"] is not None)


def test_no_country_means_no_dataset_query(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, dict[str, Any]]] = []
    _router(monkeypatch, calls=calls)
    data = _run()
    assert data["datasets"] == []
    assert data["dataset_count"] is None
    assert not any("fq" in params and params.get("rows") != 0 for _url, params in calls)


def test_country_lists_datasets_with_resources_and_hdx_links(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, dict[str, Any]]] = []
    _router(monkeypatch, calls=calls)
    data = _run(country="syr", rows=3)
    assert data["country"] == "syr"
    assert data["dataset_count"] == 390
    assert len(data["datasets"]) == 3
    first = data["datasets"][0]
    assert first["url"].startswith("https://data.humdata.org/dataset/")
    assert first["resource_count"] >= 0
    assert all(r["url"] is None or r["url"].startswith("http") for ds in data["datasets"] for r in ds["resources"])
    dataset_calls = [params for _url, params in calls if "fq" in params and params.get("rows") != 0]
    assert dataset_calls and dataset_calls[0]["fq"] == "groups:syr"


def test_theme_text_filters_the_country_dataset_list(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, dict[str, Any]]] = []
    _router(monkeypatch, calls=calls)
    _run(country="syr", theme="cholera")
    dataset_calls = [params for _url, params in calls if "fq" in params and params.get("rows") != 0]
    assert dataset_calls[0]["q"] == "cholera"


@pytest.mark.parametrize("bad", ["Syria!", "syria", "s", "../x"])
def test_location_must_be_an_hdx_code_and_makes_no_call(monkeypatch: pytest.MonkeyPatch, bad: str) -> None:
    async def boom(*_a: Any, **_k: Any) -> Any:
        raise AssertionError("no network for an invalid location")

    monkeypatch.setattr(gd, "_get_json", boom)
    data = _run(country=bad)
    assert data["status"] == "input_error"
    assert "HDX code" in data["reason"]


def test_every_section_failing_is_provider_unavailable_with_the_reason(monkeypatch: pytest.MonkeyPatch) -> None:
    _router(monkeypatch, fail=frozenset({"facets", "publishers"}) | frozenset(f"theme:{t}" for t in THEME_COUNTS))
    result = asyncio.run(GOVFunction().execute(source="ckan", view="humanitarian"))
    assert result.data["status"] == "provider_unavailable"
    assert "did not answer" in result.data["reason"]
    assert result.sources == []


def test_one_failed_section_keeps_the_others_and_names_the_gap(monkeypatch: pytest.MonkeyPatch) -> None:
    _router(monkeypatch, fail=frozenset({"facets"}))
    data = _run()
    assert data["status"] == "ok"
    assert data["countries"] == []
    assert "countries" in data["section_notes"]
    assert "unreachable" in data["section_notes"]["countries"]
    assert len(data["organizations"]) == len(ORGS["result"])


def test_failed_theme_count_is_a_gap_not_zero(monkeypatch: pytest.MonkeyPatch) -> None:
    _router(monkeypatch, fail=frozenset({"theme:flood"}))
    themes = {t["term"]: t for t in _run()["themes"]}
    assert themes["flood"]["dataset_count"] is None
    assert themes["flood"]["gap_reason"] == "HTTP 429"
    assert themes["conflict"]["dataset_count"] == 2242


def test_failed_dataset_list_is_reported_for_the_location(monkeypatch: pytest.MonkeyPatch) -> None:
    _router(monkeypatch, fail=frozenset({"datasets"}))
    data = _run(country="syr")
    assert data["datasets"] == []
    assert data["dataset_count"] is None
    assert "HTTP 503" in data["section_notes"]["datasets"]


def test_humanitarian_answers_are_cached_for_the_next_identical_call(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, dict[str, Any]]] = []
    _router(monkeypatch, calls=calls)
    first = _run()
    count_after_first = len(calls)
    second = _run()
    assert len(calls) == count_after_first
    assert first["countries"] == second["countries"]
    assert second  # cache hit still produces an answer


def test_resource_url_still_routes_to_the_preview_not_the_preset(monkeypatch: pytest.MonkeyPatch) -> None:
    async def preview(url: str) -> tuple[dict[str, Any], None]:
        return {"columns": ["a"], "rows": [{"a": "1"}], "row_count_seen": 1, "truncated": False,
                "format": "CSV"}, None

    monkeypatch.setattr(gd, "ckan_preview", preview)
    data = asyncio.run(GOVFunction().execute(source="ckan", view="humanitarian",
                                             resource_url="https://data.humdata.org/x.csv")).data
    assert data["view"] == "preview"
    assert data["preview"]["columns"] == ["a"]


def test_module_exposes_the_theme_list_used_by_the_pane() -> None:
    terms = [term for term, _label in gov_mod.HDX_THEMES]
    assert terms == list(THEME_COUNTS)


def test_start_offset_is_passed_to_the_dataset_query_and_returned(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, dict[str, Any]]] = []
    _router(monkeypatch, calls=calls)
    data = _run(country="syr", rows=20, start=40)
    assert data["start"] == 40
    dataset_calls = [params for _url, params in calls if "fq" in params and params.get("rows") != 0]
    assert dataset_calls[0]["start"] == 40
    assert dataset_calls[0]["rows"] == 20


def test_start_defaults_to_zero_and_is_floored_and_not_sent_to_facets(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, dict[str, Any]]] = []
    _router(monkeypatch, calls=calls)
    assert _run(country="syr")["start"] == 0
    assert _run(country="syr", start=-15)["start"] == 0
    assert _run(country="syr", start="abc")["start"] == 0
    assert all("start" not in params for _url, params in calls if "fq" not in params)


def test_start_is_capped_at_the_solr_window(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, dict[str, Any]]] = []
    _router(monkeypatch, calls=calls)
    data = _run(country="syr", start=99999)
    assert data["start"] == gov_mod.HDX_MAX_START
    dataset_calls = [params for _url, params in calls if "fq" in params and params.get("rows") != 0]
    assert dataset_calls[0]["start"] == gov_mod.HDX_MAX_START


def test_curated_groups_carry_hdx_counts_for_their_member_locations(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, dict[str, Any]]] = []
    _router(monkeypatch, calls=calls)
    groups = {g["key"]: g for g in _run()["curated_groups"]}
    assert list(groups) == list(gov_mod.HDX_CURATED_GROUP_KEYS)
    watch = groups["crisis_watchlist"]
    assert watch["members"] == ["afg", "cod", "eth", "hti", "mmr", "ssd", "sdn", "som", "syr", "ukr", "yem"]
    assert watch["dataset_count"] == 100 * len(watch["members"])
    assert watch["gap_reason"] is None
    assert "showMe" in watch["note"]
    group_fq = [params["fq"] for _url, params in calls if "fq" in params and params.get("rows") == 0]
    assert "groups:(syr OR ssd" not in " ".join(group_fq)
    assert "groups:(afg OR cod OR eth OR hti OR mmr OR ssd OR sdn OR som OR syr OR ukr OR yem)" in group_fq


def test_curated_group_lists_its_datasets_and_no_location(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, dict[str, Any]]] = []
    _router(monkeypatch, calls=calls)
    data = _run(group="sahel", rows=3)
    assert data["group"] == "sahel"
    assert data["country"] is None
    assert len(data["datasets"]) == 3
    assert data["dataset_count"] == 390
    dataset_calls = [params for _url, params in calls if "fq" in params and params.get("rows") != 0]
    assert dataset_calls[0]["fq"] == "groups:(bfa OR mli OR ner OR tcd)"


def test_unknown_curated_group_is_an_input_error_without_a_call(monkeypatch: pytest.MonkeyPatch) -> None:
    async def boom(*_a: Any, **_k: Any) -> Any:
        raise AssertionError("no network for an unknown group")

    monkeypatch.setattr(gd, "_get_json", boom)
    data = _run(group="everything")
    assert data["status"] == "input_error"
    assert "Curated group must be one of" in data["reason"]


def test_group_and_location_together_are_rejected_without_a_call(monkeypatch: pytest.MonkeyPatch) -> None:
    async def boom(*_a: Any, **_k: Any) -> Any:
        raise AssertionError("no network for a conflicting filter")

    monkeypatch.setattr(gd, "_get_json", boom)
    data = _run(group="sahel", country="syr")
    assert data["status"] == "input_error"
    assert "not both" in data["reason"]


def test_failed_group_count_is_a_gap_not_zero(monkeypatch: pytest.MonkeyPatch) -> None:
    _router(monkeypatch, fail=frozenset({"groups"}))
    data = _run()
    assert data["status"] == "ok"
    for group in data["curated_groups"]:
        assert group["dataset_count"] is None
        assert group["gap_reason"] == "HTTP 500"


def test_curated_group_keys_are_stable_and_registered_in_the_pane_contract() -> None:
    assert gov_mod.HDX_CURATED_GROUP_KEYS == ("crisis_watchlist", "sahel", "horn_of_africa", "middle_east", "latin_america")
    assert FunctionRegistry.get("GOV") is GOVFunction
