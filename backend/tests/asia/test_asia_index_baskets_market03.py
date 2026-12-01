"""ASIA index baskets (market03 finish): Dow 30 and Nasdaq-100 members come from the ICX index tables.

A subset table is labelled partial, never presented as the whole index. Quotes are mocked; no network.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.screen import asia as asia_mod
from showme.engine.functions.screen import icx as icx_mod
from showme.engine.functions.screen.asia import BASKETS, INDEX_BASKETS, ASIAFunction
from showme.engine.functions.screen.mkt import default_panels
from showme.manifest import REGISTRY, load_seeds


@pytest.fixture(autouse=True)
def _seeds():
    load_seeds()
    yield


def _run(**params: Any) -> dict[str, Any]:
    return asyncio.run(ASIAFunction().execute(view="baskets", **params)).data


def _quote(last: float | None, change: float | None) -> dict[str, Any]:
    return {"last": last, "price": last, "change_pct": change, "volume": 10.0, "currency": "USD",
            "source": "yahoo_chart", "fetched_at": "2026-11-29T00:00:00+00:00"}


def _quote_all(monkeypatch) -> None:
    async def fake_quote(symbol: str) -> dict[str, Any]:
        return _quote(100.0, 1.0)

    monkeypatch.setattr(asia_mod, "fetch_quote_snapshot", fake_quote)


def test_asia_is_registered_for_the_catalog() -> None:
    assert FunctionRegistry.get("ASIA") is not None


def test_index_baskets_are_built_from_the_icx_tables() -> None:
    assert set(INDEX_BASKETS) == {"djia", "ndx"}
    djia_members = INDEX_BASKETS["djia"][1]
    assert djia_members == icx_mod._INDEX_CONSTITUENTS["DJIA"]
    assert len(djia_members) == 30
    assert INDEX_BASKETS["djia"][2] == 30
    assert "30 names" in INDEX_BASKETS["djia"][0]


def test_nasdaq_100_is_a_partial_subset_and_says_so() -> None:
    label, members, official = INDEX_BASKETS["ndx"]
    assert official == 100
    assert len(members) < official
    assert f"{len(members)} of 100" in label


def test_index_roster_refuses_spx_and_unknown_codes_as_gaps() -> None:
    assert icx_mod.index_roster("SPX") == ([], None)
    assert icx_mod.index_roster("NOPE") == ([], None)
    members, official = icx_mod.index_roster("djia")
    assert len(members) == 30 and official == 30


def test_index_roster_returns_a_copy_not_the_bundled_table() -> None:
    members, _ = icx_mod.index_roster("DJIA")
    members.append(("FAKE", "Fake"))
    assert ("FAKE", "Fake") not in icx_mod._INDEX_CONSTITUENTS["DJIA"]


def test_full_index_basket_is_not_labelled_partial(monkeypatch) -> None:
    _quote_all(monkeypatch)
    data = _run(basket="djia")
    summary = data["summary"]
    assert summary["official_count"] == 30
    assert summary["partial"] is False
    assert summary["listed"] == 30
    assert not any("curated subset" in w for w in data["warnings"])
    assert {row["country"] for row in data["rows"]} == {"US"}


def test_partial_index_basket_carries_a_subset_warning(monkeypatch) -> None:
    _quote_all(monkeypatch)
    data = _run(basket="ndx")
    summary = data["summary"]
    assert summary["partial"] is True
    assert summary["official_count"] == 100
    assert summary["listed"] == len(INDEX_BASKETS["ndx"][1])
    assert any("curated subset" in w and "Nasdaq-100" in w for w in data["warnings"])
    assert all(row["basket_label"] == INDEX_BASKETS["ndx"][0] for row in data["rows"])


def test_regional_basket_summary_has_no_official_count(monkeypatch) -> None:
    _quote_all(monkeypatch)
    summary = _run(basket="japan")["summary"]
    assert summary["official_count"] is None
    assert summary["partial"] is False


def test_all_includes_index_baskets_and_flags_the_subset(monkeypatch) -> None:
    _quote_all(monkeypatch)
    data = _run(basket="all")
    keys = {b["basket"] for b in data["summary"]["baskets"]}
    assert keys == {*BASKETS, *INDEX_BASKETS}
    ndx = next(b for b in data["summary"]["baskets"] if b["basket"] == "ndx")
    assert ndx["partial"] is True
    assert any("Nasdaq-100" in w and "curated subset" in w for w in data["warnings"])


def test_catalog_offers_index_baskets_and_their_labels_without_quotes(monkeypatch) -> None:
    async def forbidden(symbol: str) -> dict[str, Any]:
        raise AssertionError("catalog must not quote")

    monkeypatch.setattr(asia_mod, "fetch_quote_snapshot", forbidden)
    data = _run(basket="catalog")
    options = data["basket_options"]
    assert options["djia"] == INDEX_BASKETS["djia"][0]
    assert options["ndx"] == INDEX_BASKETS["ndx"][0]
    djia_rows = [row for row in data["rows"] if row["basket"] == "djia"]
    assert len(djia_rows) == 30
    assert all(row["last"] is None for row in djia_rows)


def test_unknown_index_basket_input_falls_back_to_the_default(monkeypatch) -> None:
    _quote_all(monkeypatch)
    data = _run(basket="dax")
    assert data["summary"]["basket"] == "india"


def test_market_panels_keep_only_the_regional_baskets() -> None:
    panel_keys = {p["basket"] for p in default_panels() if p["kind"] == "basket"}
    assert panel_keys == set(BASKETS)


def test_manifest_offers_the_index_baskets_as_basket_options() -> None:
    spec = next(s for s in REGISTRY.get("ASIA").inputs if s.name == "basket")
    assert {"djia", "ndx", "all", "catalog"} <= set(spec.options or [])
