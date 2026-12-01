"""DOCS handler: the generated function reference is read from the manifest registry."""

from __future__ import annotations

import pytest

from showme.engine.functions.misc.docs import DOCSFunction
from showme.manifest import REGISTRY, load_seeds


@pytest.fixture(autouse=True)
def _seeds():
    load_seeds()


async def _run(**params):
    return await DOCSFunction().execute(**params)


@pytest.mark.asyncio
async def test_catalog_lists_every_registered_manifest() -> None:
    out = (await _run(action="catalog")).data
    codes = {row["code"] for row in out["rows"]}
    assert codes == set(REGISTRY.codes())
    assert {"NOTE", "FILES", "DOCS"} <= codes
    assert out["total_functions"] == len(REGISTRY.all())


@pytest.mark.asyncio
async def test_catalog_categories_sum_to_the_count() -> None:
    out = (await _run(action="catalog")).data
    assert sum(c["count"] for c in out["categories"]) == out["count"]


@pytest.mark.asyncio
async def test_catalog_search_matches_intent() -> None:
    rows = (await _run(action="catalog", q="markdown")).data["rows"]
    assert rows and any(r["code"] == "NOTE" for r in rows)


@pytest.mark.asyncio
async def test_function_page_has_inputs_fields_and_handler_flag() -> None:
    page = (await _run(action="function", code="NOTE")).data["function"]
    assert page["code"] == "NOTE"
    assert page["has_handler"] is True
    assert "action" in {i["name"] for i in page["inputs"]}
    assert page["primary_provider"] == "internal"
    assert page["semantic_tests"]


@pytest.mark.asyncio
async def test_unknown_code_is_input_error_not_an_empty_page() -> None:
    out = await _run(action="function", code="ZZZZ")
    assert out.data["status"] == "input_error"
    assert "function" not in out.data


@pytest.mark.asyncio
async def test_missing_code_is_input_error() -> None:
    out = await _run(action="function")
    assert out.data["status"] == "input_error"


@pytest.mark.asyncio
async def test_unknown_docs_action_is_input_error() -> None:
    out = await _run(action="export")
    assert out.data["status"] == "input_error"
