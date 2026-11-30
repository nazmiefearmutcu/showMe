"""The connector catalogue shows ten user-facing categories, each row keeps its source group.

No network: the catalogue is built from the adapter classes and declared specs only.
"""

from __future__ import annotations

from showme.engine.data_sources import connector_catalog as cc
from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.misc.conx import CONXFunction


def _rows() -> list[dict]:
    return [r for g in cc.catalogue()["groups"] for r in g["connectors"]]


def test_conx_registered_under_its_code():
    assert FunctionRegistry.get("CONX") is not None
    assert CONXFunction is not None


def test_catalogue_has_at_most_the_ten_display_categories():
    groups = cc.catalogue()["groups"]
    names = [g["category"] for g in groups]
    assert len(names) == len(set(names))
    assert set(names) <= set(cc.DISPLAY_CATEGORIES)
    assert len(cc.DISPLAY_CATEGORIES) == 10


def test_every_row_has_a_display_category_and_its_source_group():
    for row in _rows():
        assert row["category"] in cc.DISPLAY_CATEGORIES, row["id"]
        assert row["source_group"], row["id"]
        assert cc.display_category(row["source_group"]) == row["category"]


def test_source_groups_fold_into_the_expected_categories():
    assert cc.display_category("equity") == "markets"
    assert cc.display_category("fx") == "markets"
    assert cc.display_category("bond") == "markets"
    assert cc.display_category("commodity") == "markets"
    assert cc.display_category("feeds") == "news"
    assert cc.display_category("nosql") == "database"
    assert cc.display_category("alt") == "alternative"
    assert cc.display_category("core") == "providers"
    assert cc.display_category("unknown-folder") == "providers"


def test_ids_keep_the_source_group_so_saved_state_stays_valid():
    fred = cc.connector_by_id("macro/fred")
    assert fred is not None and fred["category"] == "macro"
    assert fred["source_group"] == "macro"
    coin = cc.connector_by_id("crypto/coingecko")
    assert coin is not None and coin["category"] == "crypto"


def test_catalogue_counts_at_least_one_hundred_connectors():
    assert cc.catalogue()["counts"]["total"] >= 100


def test_declared_database_and_cloud_rows_are_listed_not_ready():
    rows = {r["id"]: r for r in _rows()}
    for connector_id in ("database/postgres", "cloud_storage/s3", "streaming/kafka"):
        assert connector_id in rows, connector_id
        assert rows[connector_id]["status"] != "ready"
