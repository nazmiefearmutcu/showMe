"""MKT default board catalogue: registration, honest content and layout hints."""

from __future__ import annotations

import asyncio

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.screen import asia as asia_mod
from showme.engine.functions.screen.mkt import MKTFunction, default_panels
from showme.manifest import REGISTRY, load_seeds


def _data() -> dict:
    return asyncio.run(MKTFunction().execute()).data


def test_mkt_is_registered_so_the_app_can_resolve_it() -> None:
    assert FunctionRegistry.get("MKT") is not None


def test_mkt_carries_a_one_line_description() -> None:
    assert MKTFunction.description and "\n" not in MKTFunction.description


def test_mkt_manifest_is_registered() -> None:
    load_seeds()
    assert "MKT" in REGISTRY or any(getattr(m, "code", None) == "MKT" for m in REGISTRY.values())


def test_default_catalogue_has_index_regions_and_every_basket() -> None:
    panels = default_panels()
    ids = {p["id"] for p in panels}
    assert {"index-americas", "index-europe", "index-asia", "index-mea"} <= ids
    assert {f"basket-{key}" for key in asia_mod.BASKETS} <= ids


def test_default_panels_name_every_symbol_and_stay_in_three_columns() -> None:
    for panel in default_panels():
        assert panel["symbols"], panel["id"]
        assert set(panel["names"]) == set(panel["symbols"]), panel["id"]
        assert panel["column"] in (0, 1, 2)
        assert panel["source"]


def test_default_catalogue_has_no_prices_or_synthetic_values() -> None:
    data = _data()
    assert data["status"] == "ok"
    assert data["rows"] == []
    for panel in data["panels"]:
        for forbidden in ("last", "change_pct", "price", "volume"):
            assert forbidden not in panel
    assert data["summary"]["panels"] == len(data["panels"])
    assert data["as_of"]
    assert data["source"]


def test_india_and_china_baskets_use_the_asia_member_lists() -> None:
    panels = {p["id"]: p for p in default_panels()}
    assert panels["basket-india"]["symbols"] == [s for s, _ in asia_mod.BASKETS["india"][1]]
    assert panels["basket-china_adr"]["symbols"] == [s for s, _ in asia_mod.BASKETS["china_adr"][1]]


def test_mkt_reads_the_view_and_refuses_an_unknown_one() -> None:
    import asyncio

    from showme.engine.functions.screen.mkt import MKTFunction

    ok = asyncio.run(MKTFunction().execute(None, view="defaults"))
    assert ok.data["status"] == "ok" and ok.data["panels"]
    bad = asyncio.run(MKTFunction().execute(None, view="prices"))
    assert bad.data["status"] == "input_error"
    assert bad.data["panels"] == []
    assert "defaults" in bad.data["reason"]


def test_mkt_declares_reference_data_mode() -> None:
    from showme.engine.functions.screen.mkt import MKTFunction

    assert MKTFunction.DATA_MODE == "reference"
