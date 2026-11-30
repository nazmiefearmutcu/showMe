"""STRS custom shock vector (surface-stress-pnl).

The pane sends `action=custom` with asset_class_shocks, sector_shocks and symbol_shocks
as fractions. The engine must shock each position from the vector, echo the executed
scenario name and horizon, and keep a position without a matching row unshocked (never
a silent 0.0). No network: PortfolioState is replaced by an in-memory fake.
"""

from __future__ import annotations

import asyncio

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.portfolio import strs as strs_mod


class _Position:
    def __init__(self, symbol: str, asset_class: AssetClass, quantity: float, avg_cost: float):
        self.instrument = Instrument(symbol=symbol, asset_class=asset_class)
        self.quantity = quantity
        self.avg_cost = avg_cost


def _use_positions(monkeypatch, positions):
    class _Portfolio:
        def __init__(self):
            self.positions = positions

        def import_legacy_crypto(self):
            return None

    monkeypatch.setattr(strs_mod, "PortfolioState", _Portfolio)


def _row(res, symbol):
    return next(r for r in res.data["positions"] if r["symbol"] == symbol)


def _run(**params):
    return asyncio.run(strs_mod.STRSFunction().execute(action="custom", **params))


def test_strs_is_registered_for_custom_action():
    assert FunctionRegistry.get("STRS") is not None
    assert FunctionRegistry.get("strs") is strs_mod.STRSFunction


def test_symbol_shock_drives_pnl_and_echoes_name_and_horizon(monkeypatch):
    _use_positions(monkeypatch, [_Position("AAPL", AssetClass.EQUITY, 10.0, 100.0)])
    res = _run(
        name="Desk shock",
        horizon_days=7,
        symbol_shocks={"AAPL": -0.2},
    )
    assert res.data["scenario"] == "Desk shock"
    assert res.data["horizon_days"] == 7
    assert res.data["total_pnl"] == -200.0
    assert _row(res, "AAPL")["shock"] == -0.2
    assert res.data["unpriced_positions"] == 0


def test_asset_class_shock_applies_when_no_sector_label_is_known(monkeypatch):
    # Sector labels come from yfinance, which is absent here, so a sector row cannot reach
    # these positions and the asset-class row is the one that applies.
    _use_positions(
        monkeypatch,
        [
            _Position("MSFT", AssetClass.EQUITY, 10.0, 100.0),
            _Position("XOM", AssetClass.EQUITY, 10.0, 100.0),
        ],
    )
    res = _run(
        asset_class_shocks={"EQUITY": -0.1},
        sector_shocks={"Energy": -0.3},
        symbol_shocks={},
    )
    # Neither symbol has a sector label here (no yfinance in tests), so both use the
    # asset-class row: -10% of 1000 each.
    assert res.data["total_pnl"] == -200.0
    assert _row(res, "MSFT")["shock"] == -0.1
    assert _row(res, "XOM")["shock"] == -0.1


def test_position_without_a_matching_row_is_unavailable_not_zero(monkeypatch):
    _use_positions(monkeypatch, [_Position("BTC", AssetClass.CRYPTO, 1.0, 1000.0)])
    res = _run(asset_class_shocks={"EQUITY": -0.1})
    row = _row(res, "BTC")
    assert row["shock"] is None
    assert row["shock_source"] == "unavailable"
    assert res.data["unpriced_positions"] == 1
    assert any("BTC" in w for w in res.warnings)


def test_default_name_and_horizon_when_not_sent(monkeypatch):
    _use_positions(monkeypatch, [_Position("AAPL", AssetClass.EQUITY, 1.0, 100.0)])
    res = _run(symbol_shocks={"AAPL": -0.5})
    assert res.data["scenario"] == "custom"
    assert res.data["horizon_days"] == 30
    assert res.data["total_pnl"] == -50.0


def test_empty_custom_vector_is_an_input_error_not_a_zero_pnl(monkeypatch):
    # A custom run with no shock typed must not report total_pnl 0 as a result.
    _use_positions(monkeypatch, [_Position("AAPL", AssetClass.EQUITY, 10.0, 100.0)])
    res = _run(asset_class_shocks={}, sector_shocks={}, symbol_shocks={})
    assert res.data["status"] == "input_error"
    assert "total_pnl" not in res.data
    assert "scenario" not in res.data
    assert res.warnings


def test_non_integer_horizon_is_an_input_error_not_a_crash(monkeypatch):
    _use_positions(monkeypatch, [_Position("AAPL", AssetClass.EQUITY, 10.0, 100.0)])
    res = _run(symbol_shocks={"AAPL": -0.2}, horizon_days="soon")
    assert res.data["status"] == "input_error"
    assert "total_pnl" not in res.data


def test_registered_custom_action_is_reachable_through_the_registry():
    assert FunctionRegistry.get("STRS") is strs_mod.STRSFunction
