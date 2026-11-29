"""macro06: the paid Trading Economics forecast source for non-US yield rows.

Without TRADINGECONOMICS_API_KEY the non-US row names the variable it needs. With a key the
row says the TE request is not built yet. Neither path estimates a yield move. The key store
is replaced so the developer machine's vault cannot leak a real key into the test.
No network is used.
"""

from __future__ import annotations

import asyncio
from typing import Any

import showme.secret_store as secret_store
import showme.engine.functions.macro.ecfc as ecfc_mod
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry, FunctionResult
from showme.engine.functions.misc.surf import SURFFunction


def _no_key(monkeypatch, value: str | None) -> None:
    def _resolve(env: str) -> str:
        assert env == "TRADINGECONOMICS_API_KEY"
        return value or ""

    monkeypatch.setattr(secret_store, "resolve_env", _resolve)


def _yield(country: str) -> dict[str, Any]:
    return asyncio.run(ecfc_mod.ECFCFunction(FunctionDeps())._yield_forecast(country))


def test_ecfc_is_registered_for_the_trading_economics_state() -> None:
    assert FunctionRegistry.get("ECFC") is not None


def test_missing_key_names_the_variable_and_estimates_nothing(monkeypatch) -> None:
    _no_key(monkeypatch, None)
    block = _yield("GBR")
    assert block["status"] == "no_forecast_source"
    [source] = block["forecast_sources"]
    assert source["source"] == "trading_economics"
    assert source["configured"] is False
    assert source["state"] == "key_missing"
    assert source["needs"] == "TRADINGECONOMICS_API_KEY"
    assert "TRADINGECONOMICS_API_KEY" in block["reason"]
    assert "TRADINGECONOMICS_API_KEY" in block["rows"][0]["reason"]
    assert block["rows"][0]["implied_move_bp"] is None


def test_guest_key_counts_as_missing(monkeypatch) -> None:
    _no_key(monkeypatch, "guest:guest")
    source = _yield("DEU")["forecast_sources"][0]
    assert source["configured"] is False
    assert source["state"] == "key_missing"


def test_a_configured_key_is_reported_as_not_built_not_as_data(monkeypatch) -> None:
    _no_key(monkeypatch, "test-key-not-real")
    block = _yield("JPN")
    [source] = block["forecast_sources"]
    assert source["configured"] is True
    assert source["state"] == "not_built"
    assert len(block["rows"]) == 1  # one gap row; no forecast value is invented
    assert block["rows"][0]["status"] == "no_forecast_source"
    assert block["rows"][0]["forecast_yield"] is None
    assert block["rows"][0]["implied_move_bp"] is None
    assert "not built" in block["reason"]


def test_us_ladder_carries_no_trading_economics_block(monkeypatch) -> None:
    # The US path returns the SURF ladder; the TE state is only attached to non-US rows.
    async def _ladder(self, params, timeout):  # noqa: ARG001
        return FunctionResult(
            code="SURF",
            instrument=None,
            data={"status": "provider_unavailable", "latest_implied": {}, "implied_move_base": None},
            sources=[],
        )

    monkeypatch.setattr(SURFFunction, "_policy_path", _ladder)
    block = _yield("USA")
    assert "forecast_sources" not in block
