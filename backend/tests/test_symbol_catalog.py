"""Curated FX / ETF / INDEX catalog used by the scoped symbol search."""

from __future__ import annotations

from showme.symbol_catalog import INDEX_CATALOG, catalog_matches


def test_index_matches_by_name_word():
    rows = catalog_matches("INDEX", "russell")
    assert rows and rows[0]["symbol"] == "^RUT"
    assert rows[0]["name"] == "Russell 2000"


def test_index_symbol_prefix_ignores_caret():
    assert catalog_matches("INDEX", "^vix")[0]["symbol"] == "^VIX"
    assert catalog_matches("INDEX", "vix")[0]["symbol"] == "^VIX"


def test_fx_symbol_prefix_matches_pairs_with_yahoo_suffix():
    symbols = [r["symbol"] for r in catalog_matches("FX", "gbp")]
    assert "GBPUSD=X" in symbols
    assert all(s.startswith("GBP") for s in symbols)


def test_etf_names_are_null_rather_than_invented():
    rows = catalog_matches("ETF", "vt")
    assert rows
    assert all(r["name"] is None for r in rows)


def test_empty_text_or_unknown_class_returns_nothing():
    assert catalog_matches("FX", "   ") == []
    assert catalog_matches("EQUITY", "apple") == []


def test_limit_is_respected():
    assert len(catalog_matches("ETF", "i", limit=3)) <= 3


def test_index_catalog_has_no_duplicate_symbols():
    syms = [s for s, _ in INDEX_CATALOG]
    assert len(syms) == len(set(syms))
