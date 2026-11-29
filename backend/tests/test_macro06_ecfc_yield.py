"""macro06: ECFC yield implied move (bp) per maturity.

The US maturity ladder comes from the SURF policy path (keyless Yahoo ZQ and SR1 futures).
ECFC reads it through SURF's own computation, so the move matches SURF's implied_move_bp.
Every other country gets an explicit "no forecast source" row and nothing is estimated.
No network: SURF's policy-path fetch is replaced with a fixed ladder.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

import showme.engine.functions.macro.ecfc as ecfc_mod
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry, FunctionResult
from showme.engine.functions.misc.surf import SURFFunction

LADDER = {
    "ZQ Dec 2026": 4.30,
    "ZQ Mar 2027": 4.05,
    "ZQ Jun 2027": 3.80,
    "SR1 Dec 2027": None,  # no settlement: a gap, never a zero move
}


def _ladder_result(latest: dict[str, Any], base: str | None, status: str = "ok") -> FunctionResult:
    return FunctionResult(
        code="SURF",
        instrument=None,
        data={
            "status": status,
            "latest_implied": latest,
            "implied_move_base": base,
            "as_of": "2026-11-27",
            "reason": None if status == "ok" else "no policy futures settlements were returned",
        },
        sources=["yfinance"],
        warnings=[],
    )


def _fake_policy_path(result: FunctionResult):
    async def _policy_path(self, params, timeout):  # noqa: ARG001 - matches SURF's signature
        return result

    return _policy_path


def _yield(country: str) -> dict[str, Any]:
    return asyncio.run(ecfc_mod.ECFCFunction(FunctionDeps())._yield_forecast(country))


def test_ecfc_is_registered_with_the_registry() -> None:
    assert FunctionRegistry.get("ECFC") is not None


def test_us_implied_move_is_forecast_minus_current_in_basis_points(monkeypatch) -> None:
    monkeypatch.setattr(
        SURFFunction, "_policy_path", _fake_policy_path(_ladder_result(LADDER, "ZQ Dec 2026"))
    )
    block = _yield("USA")
    assert block["status"] == "ok"
    assert block["base_maturity"] == "ZQ Dec 2026"
    moves = {row["maturity"]: row for row in block["rows"]}
    # Current yield is the front contract (4.30). 4.05 - 4.30 = -25 bp; 3.80 - 4.30 = -50 bp.
    assert moves["ZQ Mar 2027"]["implied_move_bp"] == -25.0
    assert moves["ZQ Jun 2027"]["implied_move_bp"] == -50.0
    assert moves["ZQ Dec 2026"]["implied_move_bp"] == 0.0
    assert moves["ZQ Mar 2027"]["current_yield"] == 4.3
    assert moves["ZQ Mar 2027"]["forecast_yield"] == 4.05


def test_a_maturity_without_a_settlement_is_a_gap_not_a_zero(monkeypatch) -> None:
    monkeypatch.setattr(
        SURFFunction, "_policy_path", _fake_policy_path(_ladder_result(LADDER, "ZQ Dec 2026"))
    )
    maturities = [row["maturity"] for row in _yield("USA")["rows"]]
    assert "SR1 Dec 2027" not in maturities


def test_implied_move_matches_surf_implied_move_bp(monkeypatch) -> None:
    """The ECFC arithmetic and SURF's own implied_move_bp agree on the same ladder."""
    surf_move = {
        label: round((rate - LADDER["ZQ Dec 2026"]) * 100.0, 2)
        for label, rate in LADDER.items()
        if rate is not None
    }
    result = _ladder_result(LADDER, "ZQ Dec 2026")
    result.data["implied_move_bp"] = surf_move
    monkeypatch.setattr(SURFFunction, "_policy_path", _fake_policy_path(result))
    for row in _yield("USA")["rows"]:
        assert row["implied_move_bp"] == surf_move[row["maturity"]], row


def test_a_policy_path_outage_is_named_not_estimated(monkeypatch) -> None:
    monkeypatch.setattr(
        SURFFunction,
        "_policy_path",
        _fake_policy_path(_ladder_result({}, None, status="provider_unavailable")),
    )
    block = _yield("USA")
    assert block["status"] == "provider_unavailable"
    assert block["rows"] == []
    assert block["reason"] == "no policy futures settlements were returned"


def test_non_us_country_gets_a_no_forecast_source_row_without_fetching(monkeypatch) -> None:
    async def _must_not_fetch(self, params, timeout):  # pragma: no cover - guard
        raise AssertionError("the policy-futures ladder covers the US only")

    monkeypatch.setattr(SURFFunction, "_policy_path", _must_not_fetch)
    block = _yield("GBR")
    assert block["status"] == "no_forecast_source"
    assert len(block["rows"]) == 1
    row = block["rows"][0]
    assert row["status"] == "no_forecast_source"
    assert row["country"] == "GBR"
    assert row["current_yield"] is None
    assert row["forecast_yield"] is None
    assert row["implied_move_bp"] is None


def test_formula_is_carried_in_every_block(monkeypatch) -> None:
    monkeypatch.setattr(
        SURFFunction, "_policy_path", _fake_policy_path(_ladder_result(LADDER, "ZQ Dec 2026"))
    )
    assert "x 100" in _yield("USA")["formula"]
    assert "x 100" in _yield("TUR")["formula"]


@pytest.mark.parametrize("country", ["EU", "EUR"])
def test_yield_view_answers_a_no_source_block_offline(country: str) -> None:
    """The yield view answers for an aggregate the IMF table does not serve, with no IMF call."""
    fn = ecfc_mod.ECFCFunction(FunctionDeps())
    result = asyncio.run(fn.execute(country=country, view="yield"))
    block = result.data["yield_forecast"]
    assert block["status"] == "no_forecast_source"
    assert block["rows"][0]["status"] == "no_forecast_source"
    assert result.data["view"] == "yield"


def test_yield_view_skips_the_imf_table(monkeypatch) -> None:
    async def _no_imf(self):  # pragma: no cover - guard
        raise AssertionError("the yield view must not fetch the IMF table")

    monkeypatch.setattr(ecfc_mod.ECFCFunction, "_client", _no_imf)
    monkeypatch.setattr(
        SURFFunction, "_policy_path", _fake_policy_path(_ladder_result(LADDER, "ZQ Dec 2026"))
    )
    result = asyncio.run(ecfc_mod.ECFCFunction(FunctionDeps()).execute(country="USA", view="yield"))
    assert result.data["yield_forecast"]["status"] == "ok"
    assert result.data["rows"] == []
    assert result.sources == ["yfinance"]


def test_default_imf_request_carries_no_yield_block() -> None:
    result = asyncio.run(ecfc_mod.ECFCFunction(FunctionDeps()).execute(country="EUR"))
    assert "yield_forecast" not in result.data
