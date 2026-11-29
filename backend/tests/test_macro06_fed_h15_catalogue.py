"""macro06: Fed H.15 series in ECST, the seasonal-adjustment label and registration.

The catalogue carries DFF (effective federal funds), DGS5 and DGS30 next to the existing
rates. ECST reports whether each series is seasonally adjusted, taken from the FRED title
when it states it and from the catalogue otherwise. No network: FRED is an in-memory fake.
"""

from __future__ import annotations

import asyncio
from datetime import date

import pandas as pd

import showme.engine.functions.macro.ecst as ecst_mod
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry

H15_SERIES = ("DFF", "DGS5", "DGS30")


class _FakeFred:
    """Keyed-FRED stand-in: one observation per day, fixed metadata title."""

    def __init__(self, title: str = "") -> None:
        self._title = title

    async def series(self, sid, start=None, frequency=None, vintage=None, **_kwargs):
        index = pd.date_range(end=pd.Timestamp(date.today()), periods=5, freq="D")
        return pd.DataFrame({"date": index, "value": [4.3, 4.31, 4.29, 4.33, 4.32]})

    async def info(self, sid):
        return {"title": self._title, "units": "Percent", "frequency": "Daily"}


def _run(fred, **params):
    original = ecst_mod.fred_with_keyless_fallback
    ecst_mod.fred_with_keyless_fallback = lambda deps_fred, client=None: fred
    try:
        return asyncio.run(ecst_mod.ECSTFunction(FunctionDeps()).execute(**params))
    finally:
        ecst_mod.fred_with_keyless_fallback = original


def test_ecst_is_registered_with_the_registry() -> None:
    assert FunctionRegistry.get("ECST") is not None


def test_h15_series_are_catalogued_with_label_unit_and_frequency() -> None:
    for sid in H15_SERIES:
        meta = ecst_mod._SERIES_CATALOG[sid]
        assert meta["label"], sid
        assert meta["unit"] == "%", sid
        assert meta["frequency"] == "daily", sid
        assert meta["release"] == "Federal Reserve H.15", sid


def test_existing_treasury_series_keep_their_catalogue_entries() -> None:
    for sid in ("DGS2", "DGS10", "CPIAUCSL", "GDPC1", "UNRATE"):
        assert sid in ecst_mod._SERIES_CATALOG, sid


def test_seasonal_label_reads_the_title_first_then_the_catalogue() -> None:
    cpi = ecst_mod._series_meta("CPIAUCSL")
    assert (
        ecst_mod._seasonal_adjustment("Consumer Price Index: Not Seasonally Adjusted", cpi)
        == "not seasonally adjusted"
    )
    assert (
        ecst_mod._seasonal_adjustment("Unemployment Rate, Seasonally Adjusted", cpi)
        == "seasonally adjusted"
    )
    assert ecst_mod._seasonal_adjustment(None, cpi) == "seasonally adjusted"
    assert ecst_mod._seasonal_adjustment(None, ecst_mod._series_meta("DFF")) == "not applicable"
    assert ecst_mod._seasonal_adjustment(None, ecst_mod._series_meta("ZZZ")) == "not stated"


def test_dff_response_carries_the_h15_release_and_not_applicable_flag() -> None:
    result = _run(_FakeFred("Effective Federal Funds Rate"), series_id="DFF", date_range="1Y")
    assert result.data["series_id"] == "DFF"
    assert result.data["status"] == "ok"
    assert result.data["seasonal_adjustment"] == "not applicable"
    assert result.data["release"] == "Federal Reserve H.15"


def test_fred_title_stating_seasonal_adjustment_wins_over_the_catalogue() -> None:
    result = _run(
        _FakeFred("Real Gross Domestic Product, Seasonally Adjusted Annual Rate"),
        series_id="GDPC1",
        date_range="5Y",
    )
    assert result.data["seasonal_adjustment"] == "seasonally adjusted"
    assert result.data["release"] is None
