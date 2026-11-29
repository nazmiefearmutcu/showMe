"""CONX listed fred and gdelt twice (adapter and provider wrapper rows)."""
from showme.engine.data_sources import connector_catalog as cc


def test_provider_wrapper_rows_are_folded_into_their_adapter_row():
    rows = [
        {"name": "fred", "origin": "data_sources", "mode": None, "quota": None, "probe": False, "endpoints": []},
        {"name": "fred", "origin": "providers", "mode": "live", "quota": {"rate_limit": "5"}, "probe": True,
         "endpoints": [{"id": "x"}]},
        {"name": "binance", "origin": "providers", "mode": "live", "quota": None, "probe": False, "endpoints": []},
    ]
    out = cc._merge_provider_wrappers(rows)
    assert [r["name"] for r in out] == ["fred", "binance"]
    fred = out[0]
    assert fred["mode"] == "live" and fred["probe"] is True and fred["layers"] == ["data_sources", "providers"]


def test_live_catalogue_has_unique_names():
    rows, _ = cc._connector_rows()
    names = [r["name"] for r in rows]
    assert len(names) == len(set(names))
