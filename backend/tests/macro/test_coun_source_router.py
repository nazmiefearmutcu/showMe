"""COUN per-country source router (macro-country-guide).

US rows come from FRED, GB from ONS, CA from StatCan, BR from BCB SGS, CN from
the China NBS reports (AkShare China). Every other metric of a curated country
falls back to the World Bank. A pair with no wired source reads
"no source wired" and is never estimated. Every adapter is patched; no network.
"""

from __future__ import annotations

import asyncio
from datetime import date

import pytest

import showme.engine.functions.macro.coun as coun_mod
import showme.engine.functions.macro.ecst as ecst_mod
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.data_sources.macro import cn_endpoint_adapter
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError, build_series
from showme.engine.functions.macro.coun import COUNFunction, COUNTRY_SOURCE_ROUTER, _route_for, _routed_codes


_ORIGINAL_CN_FETCH = coun_mod._fetch_akshare_cn


def _run(coro):
    return asyncio.run(coro)


class _BtmmDown:
    def __init__(self, deps) -> None:
        self.deps = deps

    async def execute(self, **kwargs):
        raise RuntimeError("btmm offline (test)")


class _NoFred:
    async def series(self, sid, *args, **kwargs):
        raise RuntimeError(f"FRED offline for {sid!r} (test)")

    async def info(self, sid):
        raise RuntimeError("info offline (test)")


def _obs(pairs: list[tuple[str, float | None]]) -> list[dict]:
    return [{"date": d, "value": v} for d, v in pairs]


@pytest.fixture
def router(monkeypatch):
    """Patch BTMM, FRED and every adapter. Each test overrides the adapters it serves."""
    calls: dict[str, list] = {"wb": [], "ons": [], "statcan": [], "bcb": [], "cn": [], "fred": []}

    async def _wb(iso, indicator):
        calls["wb"].append((iso, indicator))
        raise ProviderError("provider_unavailable", "World Bank offline (test)")

    async def _ons(series_id):
        calls["ons"].append(series_id)
        raise ProviderError("provider_unavailable", "ONS offline (test)")

    async def _statcan(vector):
        calls["statcan"].append(vector)
        raise ProviderError("provider_unavailable", "StatCan offline (test)")

    async def _bcb(code):
        calls["bcb"].append(code)
        raise ProviderError("provider_unavailable", "BCB offline (test)")

    async def _cn(route_code):
        calls["cn"].append(route_code)
        raise ProviderError("provider_unavailable", "China offline (test)")

    monkeypatch.setattr(coun_mod, "BTMMFunction", _BtmmDown)
    monkeypatch.setattr(ecst_mod, "fred_with_keyless_fallback", lambda deps_fred, client=None: _NoFred())
    monkeypatch.setattr(coun_mod, "_fetch_worldbank", _wb)
    monkeypatch.setattr(coun_mod, "_fetch_ons", _ons)
    monkeypatch.setattr(coun_mod, "_fetch_statcan", _statcan)
    monkeypatch.setattr(coun_mod, "_fetch_bcb", _bcb)
    monkeypatch.setattr(coun_mod, "_fetch_akshare_cn", _cn)
    monkeypatch.setattr(coun_mod, "_today", lambda: date(2026, 11, 29))
    return calls


def _row(result, metric: str) -> dict:
    matches = [row for row in result.data["rows"] if row.get("metric") == metric]
    assert len(matches) == 1, f"expected one {metric!r} row, got {matches}"
    return matches[0]


# ---------------------------------------------------------------- registration and table


def test_coun_is_registered_so_the_app_can_resolve_it():
    assert FunctionRegistry.get("COUN") is not None


def test_router_table_maps_each_country_to_its_wired_provider():
    assert COUNTRY_SOURCE_ROUTER["US"]["inflation"].provider == "fred"
    assert COUNTRY_SOURCE_ROUTER["US"]["inflation"].code == "CPIAUCSL"
    assert COUNTRY_SOURCE_ROUTER["GB"]["inflation"].provider == "ons"
    assert COUNTRY_SOURCE_ROUTER["GB"]["inflation"].code == "D7BT/MM23"
    assert COUNTRY_SOURCE_ROUTER["CA"]["inflation"].provider == "statcan"
    assert COUNTRY_SOURCE_ROUTER["CA"]["inflation"].transform == "yoy_pct"
    assert COUNTRY_SOURCE_ROUTER["BR"]["inflation"].provider == "bcb"
    assert COUNTRY_SOURCE_ROUTER["BR"]["inflation"].code == "13522"
    assert COUNTRY_SOURCE_ROUTER["CN"]["inflation"].provider == "akshare_cn"


def test_non_us_metric_without_a_native_source_falls_back_to_world_bank():
    route = _route_for("TR", "debt_to_gdp")
    assert route is not None
    assert route.provider == "worldbank"
    assert route.code == "GC.DOD.TOTL.GD.ZS"
    assert _route_for("EU", "unemployment").code == "SL.UEM.TOTL.ZS"


def test_missing_country_indicator_pair_has_no_source():
    # The World Bank publishes no ten-year yield, and CA has no native yield series.
    assert _route_for("CA", "ten_year_yield") is None
    assert _route_for("CA", "policy_rate") is None
    # Countries outside the curated set get no route at all (no guessing).
    assert _route_for("JP", "inflation") is None
    assert _routed_codes("JP") == []


# ---------------------------------------------------------------- execution


def test_gb_inflation_is_served_by_ons_with_source_and_as_of(router, monkeypatch):
    async def _ons(series_id):
        router["ons"].append(series_id)
        return _obs([("2026-08-01", 3.4), ("2026-09-01", 3.6)])

    monkeypatch.setattr(coun_mod, "_fetch_ons", _ons)
    result = _run(COUNFunction(FunctionDeps()).execute(country="GB", live=True))

    row = _row(result, "Inflation")
    assert "D7BT/MM23" in router["ons"]
    assert row["value"] == 3.6
    assert row["as_of"] == "2026-09-01"
    assert row["source"] == "UK Office for National Statistics"
    assert row["source_mode"] == "ons"
    assert "ons" in result.sources


def test_ca_inflation_is_year_over_year_from_the_statcan_index(router, monkeypatch):
    async def _statcan(vector):
        router["statcan"].append(vector)
        return _obs([("2025-09-01", 100.0), ("2026-09-01", 103.0)])

    monkeypatch.setattr(coun_mod, "_fetch_statcan", _statcan)
    result = _run(COUNFunction(FunctionDeps()).execute(country="CA", live=True))

    row = _row(result, "Inflation")
    assert "v41690973" in router["statcan"]
    assert row["value"] == 3.0
    assert row["as_of"] == "2026-09-01"
    assert row["source"] == "Statistics Canada (WDS)"


def test_br_inflation_is_the_bcb_12_month_ipca(router, monkeypatch):
    async def _bcb(code):
        router["bcb"].append(code)
        return _obs([("2026-09-01", 4.5), ("2026-10-01", 4.2)])

    monkeypatch.setattr(coun_mod, "_fetch_bcb", _bcb)
    result = _run(COUNFunction(FunctionDeps()).execute(country="BR", live=True))

    row = _row(result, "Inflation")
    assert router["bcb"] == ["13522"]
    assert row["value"] == 4.2
    assert row["source"] == "Banco Central do Brasil (SGS)"
    assert row["as_of"] == "2026-10-01"


def test_cn_inflation_reads_the_china_report_field(router, monkeypatch):
    async def _run_endpoint(endpoint, params):
        assert endpoint.id == "em_rpt_cn_cpi"
        return {
            "status": "ok",
            "reason": None,
            "rows": [
                {"REPORT_DATE": "2026-10-01", "NATIONAL_SAME": "0.2"},
                {"REPORT_DATE": "2026-09-01", "NATIONAL_SAME": "0.6"},
                {"REPORT_DATE": "2026-08-01", "NATIONAL_SAME": None},
            ],
            "as_of": "2026-10-01",
        }

    monkeypatch.setattr(cn_endpoint_adapter, "run_endpoint", _run_endpoint)
    # Use the real CN fetch helper: the test replaces only the endpoint call.
    monkeypatch.setattr(coun_mod, "_fetch_akshare_cn", _ORIGINAL_CN_FETCH)
    result = _run(COUNFunction(FunctionDeps()).execute(country="CN", live=True))

    row = _row(result, "Inflation")
    assert row["value"] == 0.2
    assert row["as_of"] == "2026-10-01"
    assert row["source_mode"] == "akshare_cn"
    assert "China" in row["source"]


def test_cn_report_outage_is_named_not_a_value(router, monkeypatch):
    monkeypatch.setattr(coun_mod, "_fetch_akshare_cn", _ORIGINAL_CN_FETCH)

    async def _down(endpoint, params):
        return {"status": "provider_unavailable", "reason": "Eastmoney did not answer (test).", "rows": []}

    monkeypatch.setattr(cn_endpoint_adapter, "run_endpoint", _down)
    result = _run(COUNFunction(FunctionDeps()).execute(country="CN", live=True))

    row = _row(result, "Inflation")
    assert row["value"] is None
    assert row["source_mode"] == "provider_unavailable"
    assert "China" in row["source"]
    assert row["reason"], "the outage is disclosed"


def test_missing_pair_reads_no_source_wired(router):
    result = _run(COUNFunction(FunctionDeps()).execute(country="CA", live=True))

    row = _row(result, "10Y government yield")
    assert row["value"] is None
    assert row["source"] is None
    assert row["source_mode"] == "provider_unavailable"
    assert row["reason"] == "no source wired for 10Y government yield in CA"


def test_every_routed_row_carries_source_and_as_of_keys(router):
    result = _run(COUNFunction(FunctionDeps()).execute(country="GB", live=True))

    assert result.data["rows"]
    for row in result.data["rows"]:
        assert "source" in row, row
        assert "as_of" in row, row


def test_missing_values_are_gaps_not_zeros(router, monkeypatch):
    async def _wb(iso, indicator):
        return _obs([("2024-01-01", 2.0), ("2025-01-01", None)])

    monkeypatch.setattr(coun_mod, "_fetch_worldbank", _wb)
    result = _run(COUNFunction(FunctionDeps()).execute(country="TR", live=True))

    growth = _row(result, "Real GDP growth")
    assert growth["value"] == 2.0
    assert growth["as_of"] == "2024-01-01"


def test_build_series_gap_shape_is_dropped_before_routing(router, monkeypatch):
    """The shared series builder keeps gaps as None; COUN must never read them as zero."""
    series, _dropped = build_series(
        series_id="x",
        title="x",
        unit=None,
        frequency="annual",
        source="test",
        rows=[("2024", 1.5), ("2025", None)],
    )

    async def _wb(iso, indicator):
        return FetchResult(series=series, dropped_rows=0, source="test", endpoint="test").series["observations"]

    monkeypatch.setattr(coun_mod, "_fetch_worldbank", _wb)
    result = _run(COUNFunction(FunctionDeps()).execute(country="TR", live=True))

    assert _row(result, "Real GDP growth")["value"] == 1.5


class _EcstStub:
    """Stands in for ECST: returns the rows it is given, with no network."""

    rows: list[dict] = []
    reason: str | None = None

    def __init__(self, deps) -> None:
        self.deps = deps

    async def execute(self, **kwargs):
        from types import SimpleNamespace

        payload: dict = {"rows": list(_EcstStub.rows)}
        if _EcstStub.reason is not None:
            payload["reason"] = _EcstStub.reason
        return SimpleNamespace(data=payload)


def test_us_gdp_served_by_the_ecst_world_bank_fallback_names_world_bank(router, monkeypatch):
    """Provenance: a US row answered by ECST's World Bank fallback must not say FRED."""
    _EcstStub.rows = [{"date": "2024-01-01", "value": 22000.0, "source_mode": "worldbank"}]
    _EcstStub.reason = None
    monkeypatch.setattr(coun_mod, "ECSTFunction", _EcstStub)
    result = _run(COUNFunction(FunctionDeps()).execute(country="US", live=True))

    row = _row(result, "Real GDP")
    assert row["source_mode"] == "worldbank"
    assert row["source"] == "World Bank Indicators API"
    assert row["unit"] == "bn constant 2015 USD"


def test_us_fred_row_keeps_the_fred_source(router, monkeypatch):
    _EcstStub.rows = [{"date": "2026-07-01", "value": 23500.0, "source_mode": "fred"}]
    _EcstStub.reason = None
    monkeypatch.setattr(coun_mod, "ECSTFunction", _EcstStub)
    result = _run(COUNFunction(FunctionDeps()).execute(country="US", live=True))

    assert _row(result, "Real GDP")["source"] == "FRED (St. Louis Fed, keyless CSV)"


def test_us_fred_outage_reports_the_ecst_reason_not_a_value(router, monkeypatch):
    _EcstStub.rows = []
    _EcstStub.reason = "FRED key missing and the keyless mirror is down"
    monkeypatch.setattr(coun_mod, "ECSTFunction", _EcstStub)
    result = _run(COUNFunction(FunctionDeps()).execute(country="US", live=True))

    row = _row(result, "Real GDP")
    assert row["value"] is None
    assert "FRED key missing" in row["reason"]
