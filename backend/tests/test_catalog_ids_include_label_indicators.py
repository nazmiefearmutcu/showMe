"""Catalogue validation accepts computable ids (label indicators) in every route that validates specs."""

from __future__ import annotations

from showme.server_routes import assistant, templates


def test_assistant_catalog_accepts_label_and_catalogued_ids():
    ids = assistant._indicator_catalog_ids()
    assert {"label_mean_reversion", "label_bollinger", "rsi"} <= ids


def test_templates_catalog_accepts_label_and_catalogued_ids():
    ids = templates._indicator_catalog_ids()
    assert {"label_mean_reversion", "label_bollinger", "rsi"} <= ids
