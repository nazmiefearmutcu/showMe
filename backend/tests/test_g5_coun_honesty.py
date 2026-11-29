"""COUN — no constant or baseline series may be reported as live (G5 COUN#1).

The Turkish Real GDP id TURGDPRQDSMEI does not exist on FRED (HTTP 404). ECST
used to answer that with a constant 1.0 curve, which COUN reported as a live
FRED value under source_mode live_macro. Now:

* a series with no live observation becomes an explicit unavailable row
  (value None, source_mode provider_unavailable) with a reason and a warning;
* "fred" is listed as a source only when a FRED row is actually live;
* outside the US, the TR real GDP growth row is served by the World Bank
  router (NY.GDP.MKTP.KD.ZG), never by a FRED id.

All providers are patched; no network is used.
"""

from __future__ import annotations

import asyncio
from datetime import date

import pandas as pd

import showme.engine.functions.macro.coun as coun_mod
import showme.engine.functions.macro.ecst as ecst_mod
from showme.engine.core.base_function import FunctionDeps
from showme.engine.data_sources.macro.explorer.common import ProviderError
from showme.engine.functions.macro.coun import COUNFunction


def _run(coro):
    return asyncio.run(coro)


class _BtmmDown:
    """BTMM policy adapter is unreachable in these tests."""

    def __init__(self, deps) -> None:
        self.deps = deps

    async def execute(self, **kwargs):
        raise RuntimeError("btmm offline (test)")


class _Fred:
    """FRED stand-in: serves only the ids listed in ``live``."""

    def __init__(self, live: dict[str, list[tuple[str, float]]] | None = None) -> None:
        self.live = live or {}
        self.calls: list[str] = []

    async def series(self, sid, *args, **kwargs):
        self.calls.append(sid)
        if sid not in self.live:
            raise RuntimeError(f"keyless FRED CSV unavailable for {sid!r}")
        points = self.live[sid]
        return pd.DataFrame(
            {"date": [d for d, _ in points], "value": [v for _, v in points]}
        )

    async def info(self, sid):
        raise RuntimeError("info unavailable (test)")


def _patch(monkeypatch, fred: _Fred, worldbank: dict[str, list[tuple[str, float]]] | None = None) -> list[str]:
    """Patch BTMM, FRED and every national or World Bank adapter. Returns the World Bank calls."""
    wb_calls: list[str] = []
    wb_live = worldbank or {}

    async def _wb(iso, indicator):
        wb_calls.append(f"{iso}/{indicator}")
        if indicator not in wb_live:
            raise ProviderError("provider_unavailable", "World Bank offline (test)")
        return [{"date": f"{year}-01-01", "value": value} for year, value in wb_live[indicator]]

    async def _offline(*args, **kwargs):
        raise ProviderError("provider_unavailable", "national source offline (test)")

    monkeypatch.setattr(coun_mod, "BTMMFunction", _BtmmDown)
    monkeypatch.setattr(
        ecst_mod, "fred_with_keyless_fallback", lambda deps_fred, client=None: fred
    )
    monkeypatch.setattr(coun_mod, "_fetch_worldbank", _wb)
    for name in ("_fetch_ons", "_fetch_statcan", "_fetch_bcb", "_fetch_akshare_cn"):
        monkeypatch.setattr(coun_mod, name, _offline)
    # Pin "today" so the 270-day series limit does not expire the 2026-04-01 fixture.
    monkeypatch.setattr(coun_mod, "_today", lambda: date(2026, 11, 8))
    return wb_calls


def _metric(result, name):
    matches = [row for row in result.data["rows"] if row.get("metric") == name]
    assert len(matches) == 1, f"expected one {name!r} row, got {matches}"
    return matches[0]


def test_tr_gdp_growth_outage_is_unavailable_not_a_constant(monkeypatch):
    fred = _Fred()
    _patch(monkeypatch, fred)

    result = _run(COUNFunction(FunctionDeps()).execute(country="TR", live=True))
    growth = _metric(result, "Real GDP growth")

    assert growth["value"] is None, f"constant placeholder served as a value: {growth}"
    assert growth["source_mode"] == "provider_unavailable"
    assert growth["source"] == "World Bank Indicators API"
    assert "fred" not in result.sources
    assert result.data["source_mode"] != "live_macro"
    assert not any(card.get("label") == "Real GDP growth" for card in result.data["cards"])
    assert result.warnings, "the unavailable series must be disclosed"


def test_tr_gdp_growth_is_served_by_world_bank_not_fred(monkeypatch):
    fred = _Fred()
    wb_calls = _patch(
        monkeypatch,
        fred,
        worldbank={"NY.GDP.MKTP.KD.ZG": [("2024", 3.2), ("2025", 3.5)]},
    )

    result = _run(COUNFunction(FunctionDeps()).execute(country="TR", live=True))
    growth = _metric(result, "Real GDP growth")

    assert fred.calls == [], "TR rows are routed to the World Bank, not FRED"
    assert "TR/NY.GDP.MKTP.KD.ZG" in wb_calls
    assert growth["value"] == 3.5
    assert growth["as_of"] == "2025-01-01"
    assert growth["source_mode"] == "worldbank"
    assert growth["source"] == "World Bank Indicators API"
    assert "worldbank" in result.sources
    assert result.data["source_mode"] == "live_macro"
    assert any(card.get("label") == "Real GDP growth" for card in result.data["cards"])


def test_us_all_indicator_outage_never_reports_fred_or_live(monkeypatch):
    fred = _Fred()
    _patch(monkeypatch, fred)

    result = _run(COUNFunction(FunctionDeps()).execute(country="US", live=True))

    for name in ("Real GDP", "Inflation", "Unemployment rate", "10Y government yield"):
        row = _metric(result, name)
        assert row["value"] is None, f"{name} served a value without a live source"
        assert row["source_mode"] == "provider_unavailable"
    assert "fred" not in result.sources
    assert "macro_series_baseline" not in result.sources
    assert result.data["source_mode"] != "live_macro"
    assert not any(
        card.get("label") in {"Real GDP", "Inflation", "Unemployment rate", "10Y government yield"}
        for card in result.data["cards"]
    )
    assert all(point.get("source_mode") != "macro_series_baseline" for point in result.data["history"])
