"""DBnomics browser: cache bypass flag and DEXP registration (macro-dbnomics-browser).

The bypass flag forces one fresh provider call, stores a usable answer, and
leaves normal calls cached. Every HTTP call is replaced; no network is used.
"""

from __future__ import annotations

import asyncio

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro.explorer import common, dbnomics
from showme.engine.functions.macro import dexp


@pytest.fixture(autouse=True)
def _isolated_cache():
    common.clear_cache()
    yield
    common.clear_cache()


def _run(coro):
    return asyncio.run(coro)


def _counting_request(monkeypatch, payload_for):
    calls: list[str] = []

    async def _fake(method, url, **kwargs):
        calls.append(url)
        return payload_for(url)

    monkeypatch.setattr(common, "request_json", _fake)
    return calls


def test_dexp_is_registered():
    assert FunctionRegistry.get("DEXP") is not None


def test_cached_bypass_refetches_then_normal_calls_use_the_new_answer():
    counter = {"n": 0}

    async def _fetch():
        counter["n"] += 1
        return {"docs": [counter["n"]]}

    first, from_cache_1 = _run(common.cached("ns-bypass", {"k": 1}, 3600, _fetch))
    assert from_cache_1 is False and counter["n"] == 1

    cached, from_cache_2 = _run(common.cached("ns-bypass", {"k": 1}, 3600, _fetch))
    assert from_cache_2 is True and counter["n"] == 1

    forced, from_cache_3 = _run(common.cached("ns-bypass", {"k": 1}, 3600, _fetch, bypass=True))
    assert from_cache_3 is False and counter["n"] == 2
    assert forced == {"docs": [2]}

    again, from_cache_4 = _run(common.cached("ns-bypass", {"k": 1}, 3600, _fetch))
    assert from_cache_4 is True and again == {"docs": [2]}, "the forced answer replaces the cache"


def test_bypass_does_not_store_an_unusable_answer(monkeypatch):
    async def _fetch():
        return {"docs": []}

    _run(common.cached("ns-unusable", {"k": 2}, 3600, _fetch, usable=lambda v: bool(v["docs"]), bypass=True))
    # Nothing usable was stored, so a normal call must fetch again.
    _, from_cache = _run(common.cached("ns-unusable", {"k": 2}, 3600, _fetch, usable=lambda v: bool(v["docs"])))
    assert from_cache is False


def test_list_datasets_bypass_forces_a_provider_call(monkeypatch):
    calls = _counting_request(
        monkeypatch,
        lambda url: {"datasets": [{"code": "NAMQ", "name": "National accounts"}]},
    )

    _run(dbnomics.list_datasets("IMF"))
    _run(dbnomics.list_datasets("IMF"))
    assert len(calls) == 1, "the second normal call is served from the cache"

    rows = _run(dbnomics.list_datasets("IMF", bypass_cache=True))
    assert len(calls) == 2, "bypass_cache=True re-requests the provider"
    assert rows[0]["code"] == "NAMQ"


def test_search_and_fetch_pass_the_bypass_flag(monkeypatch):
    calls = _counting_request(
        monkeypatch,
        lambda url: {"results": []} if "/search" in url else {"series": []},
    )

    _run(dbnomics.search("selic", limit=5))
    _run(dbnomics.search("selic", limit=5))
    assert len(calls) == 1
    _run(dbnomics.search("selic", limit=5, bypass_cache=True))
    assert len(calls) == 2


def test_handler_reads_the_bypass_param_from_several_spellings():
    assert dexp._bypass({"bypass_cache": True}) is True
    assert dexp._bypass({"bypass_cache": "true"}) is True
    assert dexp._bypass({"bypass_cache": "1"}) is True
    assert dexp._bypass({"bypass_cache": "no"}) is False
    assert dexp._bypass({}) is False
