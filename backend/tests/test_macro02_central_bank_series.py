"""macro02: keyless central-bank rate series behind the BTMM currency strip.

GBP (SONIA), JPY (Bank of Japan policy rate) and TRY (Turkey discount rate) are FRED
series the Data Explorer can plot without a key. Each carries a label that states what
the series is, and the DEXP seed lists its preset key. No network: the FRED CSV is an
in-memory fixture.
"""

from __future__ import annotations

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro.explorer import fred
from showme.engine.data_sources.macro.explorer.presets import PRESETS, find
from showme.manifest.seeds import dexp_seed

CENTRAL_BANK_KEYS = {
    "fred-cb-gbp-sonia": "IUDSOIA",
    "fred-cb-jpy-policy": "IRSTCB01JPM156N",
    "fred-cb-try-discount": "INTDSRTRM193N",
}


def test_dexp_is_registered_with_the_registry() -> None:
    assert FunctionRegistry.get("DEXP") is not None


@pytest.mark.parametrize("key,series_id", sorted(CENTRAL_BANK_KEYS.items()))
def test_central_bank_preset_is_a_keyless_fred_series_in_percent(key: str, series_id: str) -> None:
    preset = find(key)
    assert preset is not None, key
    assert preset["provider"] == "fred"
    assert preset["series_id"] == series_id
    assert preset["unit"] == "%"
    assert preset["group"] == "Central bank rates"
    assert preset["label"], key


def test_central_bank_presets_are_listed_once_in_the_catalogue() -> None:
    keys = [item["key"] for item in PRESETS]
    for key in CENTRAL_BANK_KEYS:
        assert keys.count(key) == 1, key


def test_central_bank_presets_are_offered_by_the_dexp_seed() -> None:
    for key in CENTRAL_BANK_KEYS:
        assert key in dexp_seed._PRESET_KEYS, key


def test_every_seeded_preset_key_exists_in_the_catalogue() -> None:
    known = {item["key"] for item in PRESETS}
    for key in dexp_seed._PRESET_KEYS:
        assert key in known, key


def test_fred_csv_for_a_central_bank_series_parses_dates_and_gaps() -> None:
    text = "observation_date,IUDSOIA\n2026-11-24,3.9861\n2026-11-25,.\n2026-11-26,3.9855\n"
    rows = fred.parse_csv(text)
    assert rows == [
        ("2026-11-24", "3.9861"),
        ("2026-11-25", "."),
        ("2026-11-26", "3.9855"),
    ]
