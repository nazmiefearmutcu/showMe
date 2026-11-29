"""Trade policy: calculator arithmetic and honest inputs (TPCL) and the Global Trade Alert feed (GTAI).

No network: the GTA HTTP call is replaced by a stub, and the key is set or cleared per test.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pandas as pd
import pytest

from showme.engine.data_sources.macro.worldbank_adapter import WorldBankAdapter
from showme.engine.data_sources.trade import gta
from showme.engine.functions.trade.gtai import GTAIFunction
from showme.engine.functions.trade.tpcl import TPCLFunction
from showme.engine.services import trade_policy as tp


def _run(coro):
    return asyncio.run(coro)


# calculator arithmetic ------------------------------------------------------------------


def test_scenario_matches_the_documented_formulas_at_full_pass_through():
    s = tp.scenario(import_value=1_000_000, tariff_pct=10, elasticity=1.5, pass_through=1.0)
    # M1 = 1,000,000 * (1 - 1.5 * 1 * 0.10) = 850,000
    assert s["imports_after_usd"] == 850_000.0
    # R = 0.10 * 850,000
    assert s["tariff_revenue_usd"] == 85_000.0
    # DWL = 0.5 * 0.10 * (1,000,000 - 850,000)
    assert s["deadweight_loss_usd"] == 7_500.0
    assert s["domestic_price_rise_pct"] == 10.0
    assert s["import_change_pct"] == -15.0


def test_pass_through_scales_the_price_rise_and_the_import_change():
    half = tp.scenario(1_000_000, 10, 1.5, 0.5)
    assert half["domestic_price_rise_pct"] == 5.0
    assert half["imports_after_usd"] == 925_000.0


def test_deadweight_loss_uses_the_domestic_wedge_p_times_t():
    # DWL = 0.5 * p * t * (M0 - M1) = 0.5 * 0.5 * 0.10 * 75,000 = 1,875 (not 3,750 at the full tariff wedge)
    half = tp.scenario(1_000_000, 10, 1.5, 0.5)
    assert half["deadweight_loss_usd"] == 1_875.0
    assert half["tariff_revenue_usd"] == round(0.10 * 925_000, 2)
    assert any("0.5 * p * t" in f for f in tp.FORMULAS)


def test_zero_tariff_means_no_revenue_and_no_loss():
    s = tp.scenario(1_000_000, 0, 1.5, 1.0)
    assert s["tariff_revenue_usd"] == 0.0 and s["deadweight_loss_usd"] == 0.0


def test_imports_are_floored_at_zero_and_flagged_when_the_response_exceeds_one():
    s = tp.scenario(1_000_000, 100, 3.0, 1.0)
    assert s["imports_after_usd"] == 0.0 and s["clamped"] is True


def test_calculate_refuses_to_assume_an_elasticity():
    res = tp.calculate(1_000_000, 10, None)
    assert res["status"] == "needs_input" and res["missing"] == ["elasticity"]


def test_calculate_labels_default_pass_through_as_an_assumption_and_user_inputs_as_user():
    res = tp.calculate(1_000_000, 10, 1.5)
    sources = {i["key"]: i["source"] for i in res["inputs"]}
    assert sources == {
        "import_value_usd": "user",
        "tariff_pct": "user",
        "elasticity": "user",
        "pass_through": "assumption",
    }
    res = tp.calculate(1_000_000, 10, 1.5, 0.8)
    assert {i["key"]: i["source"] for i in res["inputs"]}["pass_through"] == "user"


def test_calculate_rejects_out_of_range_inputs():
    assert tp.calculate(0, 10, 1.5)["status"] == "input_error"
    assert tp.calculate(1000, -1, 1.5)["status"] == "input_error"
    assert tp.calculate(1000, 10, 0)["status"] == "input_error"
    assert tp.calculate(1000, 10, 1.5, 2)["status"] == "input_error"


def test_barrier_removal_efficiency_gain_is_the_deadweight_loss_avoided():
    res = tp.calculate(1_000_000, 10, 1.5, 1.0)
    assert res["barrier_removal_efficiency_gain_usd"] == res["scenario"]["deadweight_loss_usd"]
    assert res["removal"]["tariff_revenue_usd"] == 0.0


def test_sensitivity_grid_covers_the_declared_axes_and_formulas_are_returned():
    res = tp.calculate(1_000_000, 10, 1.5, 1.0)
    assert len(res["grid"]) == len(tp.TARIFF_GRID_PCT)
    assert all(len(row["cells"]) == len(tp.ELASTICITY_GRID) for row in res["grid"])
    assert res["formulas"] == tp.FORMULAS


# TPCL handler ---------------------------------------------------------------------------


def test_tpcl_is_registered_and_returns_the_calculation():
    from showme.engine.core.base_function import FunctionRegistry

    assert FunctionRegistry.get("TPCL") is not None
    res = _run(TPCLFunction().execute(import_value_usd=1_000_000, tariff_pct=10, elasticity=1.5))
    assert res.data["status"] == "ok"
    assert res.data["scenario"]["tariff_revenue_usd"] == 85_000.0


def test_tpcl_missing_input_is_needs_input_not_a_default():
    res = _run(TPCLFunction().execute(import_value_usd=1_000_000, tariff_pct=10))
    assert res.data["status"] == "needs_input"


def test_every_tpcl_seed_input_is_read_by_the_handler():
    from pathlib import Path

    from showme.engine.functions.trade import tpcl as module
    from showme.manifest.seeds import tpcl_seed

    src = Path(module.__file__).read_text(encoding="utf-8")
    unread = [spec.name for spec in tpcl_seed.tpcl.inputs if f'"{spec.name}"' not in src]
    assert unread == []


# GTAI -----------------------------------------------------------------------------------


def test_gtai_is_registered_and_states_the_missing_key(monkeypatch: pytest.MonkeyPatch):
    from showme.engine.core.base_function import FunctionRegistry

    monkeypatch.delenv(gta.KEY_ENV, raising=False)
    assert FunctionRegistry.get("GTAI") is not None
    res = _run(GTAIFunction().execute(days=30))
    assert res.data["status"] == "key_missing"
    assert gta.KEY_ENV in res.data["reason"]
    assert res.data["rows"] == []


def test_gtai_filters_rows_by_country_and_keyword(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv(gta.KEY_ENV, "test-key")
    rows: list[dict[str, Any]] = [
        {"country": "China", "intervention_type": "Import tariff", "sector": "Steel", "date_announced": "2026-11-01"},
        {"country": "Brazil", "intervention_type": "Subsidy", "sector": "Agriculture", "date_announced": "2026-11-02"},
    ]

    async def fake(*, days, limit=200, client=None):
        return [gta.normalise(r) for r in rows]

    monkeypatch.setattr(gta, "fetch_interventions", fake)
    res = _run(GTAIFunction().execute(country="china"))
    assert [r["country"] for r in res.data["rows"]] == ["China"]
    res = _run(GTAIFunction().execute(keyword="subsidy"))
    assert [r["country"] for r in res.data["rows"]] == ["Brazil"]


def test_gtai_upstream_failure_is_provider_unavailable_with_reason(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv(gta.KEY_ENV, "test-key")

    async def fail(*, days, limit=200, client=None):
        raise gta.GTAError("Global Trade Alert rejected the key (HTTP 403).")

    monkeypatch.setattr(gta, "fetch_interventions", fail)
    res = _run(GTAIFunction().execute())
    assert res.data["status"] == "provider_unavailable" and "403" in res.data["reason"]


def test_gta_normalise_leaves_absent_fields_null():
    row = gta.normalise({"implementing_jurisdiction": "Japan"})
    assert row["country"] == "Japan"
    assert row["intervention_type"] is None and row["status"] is None


def test_gta_fetch_without_key_makes_no_request(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv(gta.KEY_ENV, raising=False)
    with pytest.raises(gta.GTAError):
        _run(gta.fetch_interventions(days=7))


def test_every_gtai_seed_input_is_read_by_the_handler():
    from pathlib import Path

    from showme.engine.functions.trade import gtai as module
    from showme.manifest.seeds import gtai_seed

    src = Path(module.__file__).read_text(encoding="utf-8")
    unread = [spec.name for spec in gtai_seed.gtai.inputs if f'"{spec.name}"' not in src]
    assert unread == []


# TPCL trade-to-GDP from the World Bank ------------------------------------------------------

def _wb_frame(values: dict[int, float]) -> pd.DataFrame:
    return pd.DataFrame({"value": list(values.values())}, index=list(values.keys()))


def _stub_wb(monkeypatch: pytest.MonkeyPatch, answer, calls: list[tuple[str, str]] | None = None):
    async def fake_indicator(self, country, indicator, **_kwargs):
        if calls is not None:
            calls.append((country, indicator))
        if isinstance(answer, Exception):
            raise answer
        return answer

    monkeypatch.setattr(WorldBankAdapter, "indicator", fake_indicator)


def test_trade_gdp_with_a_country_fetches_the_latest_world_bank_value(monkeypatch: pytest.MonkeyPatch):
    calls: list[tuple[str, str]] = []
    _stub_wb(monkeypatch, _wb_frame({2021: 50.1, 2022: 52.0, 2023: 55.3}), calls)
    res = _run(TPCLFunction().execute(mode="trade_gdp", country="usa"))
    assert calls == [("USA", "NE.TRD.GNFS.ZS")]
    assert res.data["status"] == "ok"
    assert res.data["trade_to_gdp_pct"] == 55.3
    assert res.data["source"] == "data"
    assert res.data["year"] == 2023
    assert res.data["inputs"][0]["source"] == "data"
    assert res.data["inputs"][0]["year"] == 2023
    assert res.metadata["live"] is True
    assert res.sources == ["worldbank:NE.TRD.GNFS.ZS"]


def test_trade_gdp_fetch_failure_names_the_reason_and_keeps_the_typed_fallback(monkeypatch: pytest.MonkeyPatch):
    _stub_wb(monkeypatch, RuntimeError("boom"))
    res = _run(TPCLFunction().execute(mode="trade_gdp", country="USA", trade_usd=600.0, gdp_usd=1000.0))
    assert "did not answer" in res.data["reason"]
    assert res.data["trade_to_gdp_pct"] == 60.0
    assert res.data["source"] == "user"
    assert res.data["status"] == "ok"
    assert res.metadata["live"] is False


def test_trade_gdp_fetch_failure_without_typed_inputs_is_null_not_zero(monkeypatch: pytest.MonkeyPatch):
    _stub_wb(monkeypatch, RuntimeError("down"))
    res = _run(TPCLFunction().execute(mode="trade_gdp", country="DEU"))
    assert res.data["status"] == "provider_unavailable"
    assert res.data["trade_to_gdp_pct"] is None
    assert res.data["source"] is None
    assert "did not answer" in res.data["reason"]


def test_trade_gdp_with_no_series_value_says_so_and_is_null(monkeypatch: pytest.MonkeyPatch):
    _stub_wb(monkeypatch, pd.DataFrame())
    res = _run(TPCLFunction().execute(mode="trade_gdp", country="ATA"))
    assert res.data["trade_to_gdp_pct"] is None
    assert "has no NE.TRD.GNFS.ZS value for ATA" in res.data["reason"]


def test_trade_gdp_rejects_a_malformed_country_without_a_network_call(monkeypatch: pytest.MonkeyPatch):
    calls: list[tuple[str, str]] = []
    _stub_wb(monkeypatch, _wb_frame({2023: 1.0}), calls)
    res = _run(TPCLFunction().execute(mode="trade_gdp", country="United States"))
    assert res.data["status"] == "input_error"
    assert calls == []


def test_trade_gdp_without_a_country_keeps_the_user_path_and_makes_no_call(monkeypatch: pytest.MonkeyPatch):
    calls: list[tuple[str, str]] = []
    _stub_wb(monkeypatch, _wb_frame({2023: 1.0}), calls)
    res = _run(TPCLFunction().execute(mode="trade_gdp", trade_usd=600.0, gdp_usd=1000.0))
    assert calls == []
    assert res.data["trade_to_gdp_pct"] == 60.0
    assert res.metadata["live"] is False


def test_tpcl_country_input_is_declared_and_read():
    from showme.manifest.seeds import tpcl_seed

    names = [spec.name for spec in tpcl_seed.tpcl.inputs]
    assert "country" in names
