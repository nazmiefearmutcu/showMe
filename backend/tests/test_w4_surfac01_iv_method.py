"""surfac01: IV method selector (newton / bisection / brent) and the IVOL DTE window.

Network is never used: the option chain is a fake adapter. Each chain mid is built from a
known Black-Scholes vol, so a solver that recovers that vol is checked against the truth.
"""

from __future__ import annotations

import asyncio
import math
from datetime import datetime, timedelta, timezone
from typing import Any

import pandas as pd
import pytest

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.base_function import FunctionRegistry
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.derivative._stubs import IVOLFunction
from showme.engine.services.iv_solver import _bs_price_local, implied_vol

SPOT = 100.0
RATE = 0.045
DIVIDEND = 0.015  # the IVOL seed default dividend_yield, which the solver uses
TRUE_VOL = 0.25


def _spy() -> Instrument:
    return Instrument(symbol="SPY", asset_class=AssetClass.ETF)


def _future(days: int) -> str:
    return (datetime.now(timezone.utc) + timedelta(days=days)).date().isoformat()


def _years(expiry: str) -> float:
    d = datetime.strptime(expiry, "%Y-%m-%d").date()
    return ((d - datetime.now(timezone.utc).date()).days) / 365.0


def _mid_frame(expiry: str, strikes: list[float], side: str, vol: float) -> pd.DataFrame:
    """Chain rows whose bid = ask = the BSM price at ``vol``; the provider IV is set wrong on purpose."""
    t = _years(expiry)
    rows = []
    for k in strikes:
        price = _bs_price_local(SPOT, k, t, RATE, vol, DIVIDEND, side == "CALL")
        rows.append({
            "strike": k,
            "impliedVolatility": 0.99,  # the provider number the solver must replace
            "bid": price,
            "ask": price,
            "lastPrice": price,
            "volume": 10,
            "openInterest": 100,
        })
    return pd.DataFrame(rows)


class _Deps:
    def __init__(self, yfinance: Any = None) -> None:
        self.yfinance = yfinance

    def __getattr__(self, item: str) -> Any:  # pragma: no cover
        return None


class _Chains:
    """Adapter with a list of expiries; each expiry has its own chain."""

    def __init__(self, chains: dict[str, tuple[pd.DataFrame, pd.DataFrame]]) -> None:
        self.chains = chains

    async def fetch(self, request: DataRequest) -> Any:
        if request.kind != DataKind.OPTIONS_CHAIN:
            return None
        expiry = (request.extra or {}).get("expiry")
        if not expiry:
            return {"underlyingPrice": SPOT, "expiries": list(self.chains)}
        calls, puts = self.chains[expiry]
        return {"calls": calls.copy(), "puts": puts.copy()}


def _run(chains: dict[str, tuple[pd.DataFrame, pd.DataFrame]], **params: Any) -> dict[str, Any]:
    fn = IVOLFunction(deps=_Deps(yfinance=_Chains(chains)))
    return asyncio.run(fn.execute(instrument=_spy(), **params)).data


def _one_expiry(days: int = 30) -> dict[str, tuple[pd.DataFrame, pd.DataFrame]]:
    expiry = _future(days)
    strikes = [90.0, 95.0, 100.0, 105.0, 110.0]
    return {expiry: (_mid_frame(expiry, strikes, "CALL", TRUE_VOL), _mid_frame(expiry, strikes, "PUT", TRUE_VOL))}


# ---------------------------------------------------------------- solver


def test_brent_recovers_atm_vol() -> None:
    price = _bs_price_local(100, 100, 0.25, 0.045, 0.2, 0.0, True)
    res = implied_vol(market_price=price, S=100, K=100, T=0.25, r=0.045, is_call=True, method="brent")
    assert res["converged"]
    assert res["method"] == "brent"
    assert res["iv"] == pytest.approx(0.2, abs=1e-5)


def test_brent_recovers_otm_put_and_high_vol() -> None:
    p = _bs_price_local(100, 85, 0.25, 0.045, 0.40, 0.0, False)
    res = implied_vol(market_price=p, S=100, K=85, T=0.25, r=0.045, is_call=False, method="brent")
    assert res["converged"] and res["iv"] == pytest.approx(0.40, abs=1e-4)
    hi = _bs_price_local(100, 100, 0.5, 0.045, 1.5, 0.0, True)
    res_hi = implied_vol(market_price=hi, S=100, K=100, T=0.5, r=0.045, is_call=True, method="brent")
    assert res_hi["converged"] and res_hi["iv"] == pytest.approx(1.5, abs=1e-4)


def test_brent_converges_in_fewer_steps_than_bisection() -> None:
    price = _bs_price_local(100, 100, 0.25, 0.045, 0.2, 0.0, True)
    brent = implied_vol(market_price=price, S=100, K=100, T=0.25, r=0.045, is_call=True, method="brent")
    bisect = implied_vol(market_price=price, S=100, K=100, T=0.25, r=0.045, is_call=True, method="bisection")
    assert brent["iterations"] < bisect["iterations"]


def test_bisection_method_skips_newton_and_is_labelled() -> None:
    price = _bs_price_local(100, 100, 0.25, 0.045, 0.2, 0.0, True)
    res = implied_vol(market_price=price, S=100, K=100, T=0.25, r=0.045, is_call=True, method="bisection")
    assert res["converged"]
    assert res["method"] == "bisection"
    assert res["iv"] == pytest.approx(0.2, abs=1e-5)


def test_default_method_is_newton_and_labelled_newton() -> None:
    price = _bs_price_local(100, 100, 0.25, 0.045, 0.2, 0.0, True)
    res = implied_vol(market_price=price, S=100, K=100, T=0.25, r=0.045, is_call=True)
    assert res["method"] == "newton"


def test_brent_without_root_in_bracket_is_not_converged() -> None:
    # A price above the sigma_high bound: no root in [0.01, 5] for a 0-vol-premium call.
    res = implied_vol(market_price=1e6, S=100, K=100, T=0.25, r=0.045, is_call=True, method="brent")
    assert res["converged"] is False
    assert math.isnan(res["iv"])


def test_unknown_iv_method_raises() -> None:
    with pytest.raises(ValueError):
        implied_vol(market_price=5.0, S=100, K=100, T=0.25, method="secant")


# ---------------------------------------------------------------- registry


def test_ivol_is_registered() -> None:
    assert FunctionRegistry.get("IVOL") is not None


# ---------------------------------------------------------------- IVOL method labelling


def test_provider_iv_is_the_default_and_is_labelled_provider() -> None:
    body = _run(_one_expiry())
    assert body["status"] == "ok"
    assert body["iv_method"]["requested"] == "provider"
    assert body["iv_method"]["applied"] is False
    assert all(row["iv_method"] == "provider" for row in body["rows"])
    assert all(row["vol"] == pytest.approx(0.99) for row in body["rows"])


@pytest.mark.parametrize("method", ["newton", "bisection", "brent"])
def test_resolved_iv_recovers_the_true_vol_and_names_the_solver(method: str) -> None:
    body = _run(_one_expiry(), iv_method=method)
    assert body["status"] == "ok"
    assert body["iv_method"]["applied"] is True
    assert body["iv_method"]["requested"] == method
    assert body["summary"]["iv_method"] == method
    assert body["rows"], "re-solved cells are present"
    for row in body["rows"]:
        assert row["iv_method"] == method or row["iv_method"] in {"newton", "bisection", "brent"}
        assert row["vol"] == pytest.approx(TRUE_VOL, abs=2e-3)
        assert row["iv_provider"] == pytest.approx(0.99)
    assert method in body["iv_method"]["note"] or "re-solved" in body["iv_method"]["note"]


def test_iv_method_is_ignored_with_a_named_warning_for_other_iv_sources() -> None:
    body = _run(_one_expiry(), iv_method="brent", iv_source="modeled_vol_surface")
    assert body["iv_method"]["applied"] is False
    assert all(row["iv_method"] == "provider" for row in body["rows"])
    assert any("market_mid" in w for w in body["warnings"])


def test_unknown_iv_method_falls_back_to_provider_with_warning() -> None:
    body = _run(_one_expiry(), iv_method="secant")
    assert body["iv_method"]["requested"] == "provider"
    assert any("secant" in w for w in body["warnings"])


# ---------------------------------------------------------------- DTE window


def test_dte_window_keeps_only_expiries_inside_the_bounds() -> None:
    near, far = _future(30), _future(200)
    strikes = [95.0, 100.0, 105.0]
    chains = {
        near: (_mid_frame(near, strikes, "CALL", TRUE_VOL), _mid_frame(near, strikes, "PUT", TRUE_VOL)),
        far: (_mid_frame(far, strikes, "CALL", TRUE_VOL), _mid_frame(far, strikes, "PUT", TRUE_VOL)),
    }
    body = _run(chains, dte_min=1, dte_max=90)
    assert body["status"] == "ok"
    assert body["expiries"] == [near]
    assert {row["expiry"] for row in body["rows"]} == {near}
    assert body["dte_window"] == {"min": 1.0, "max": 90.0}


def test_dte_window_with_no_expiry_inside_is_provider_unavailable_not_empty_ok() -> None:
    body = _run(_one_expiry(30), dte_min=300, dte_max=400)
    assert body["status"] == "provider_unavailable"
    assert body["rows"] == [] and body["surface"] == []
    assert "DTE window" in body["reason"]
    assert body["next_actions"]


def test_inverted_dte_window_is_ignored_with_a_warning() -> None:
    body = _run(_one_expiry(30), dte_min=90, dte_max=10)
    assert body["status"] == "ok"
    assert body["dte_window"] == {"min": None, "max": None}
    assert any("dte_min" in w for w in body["warnings"])


# ---------------------------------------------------------------- strike window


def _wide_strikes(days: int = 30) -> dict[str, tuple[pd.DataFrame, pd.DataFrame]]:
    expiry = _future(days)
    strikes = [60.0, 90.0, 95.0, 100.0, 105.0, 110.0, 140.0]
    return {expiry: (_mid_frame(expiry, strikes, "CALL", TRUE_VOL), _mid_frame(expiry, strikes, "PUT", TRUE_VOL))}


def test_strike_window_percent_drops_wings_outside_the_window() -> None:
    body = _run(_wide_strikes(), strike_window_pct=10)
    assert body["status"] == "ok"
    assert {row["strike"] for row in body["rows"]} <= {90.0, 95.0, 100.0, 105.0, 110.0}
    assert body["strike_window"]["pct"] == 10.0
    assert body["strike_window"]["source"] == "request"
    assert body["strike_window"]["dropped_rows"] > 0


def test_strike_window_defaults_to_30_percent_and_says_so() -> None:
    body = _run(_wide_strikes())
    strikes = {row["strike"] for row in body["rows"]}
    assert 60.0 not in strikes and 140.0 not in strikes
    assert body["strike_window"]["pct"] == 30.0
    assert body["strike_window"]["source"] == "seed_default"


def test_strike_window_zero_keeps_every_strike() -> None:
    body = _run(_wide_strikes(), strike_window_pct=0)
    assert {60.0, 140.0} <= {row["strike"] for row in body["rows"]}
    assert body["strike_window"]["pct"] is None
    assert body["strike_window"]["dropped_rows"] == 0


def test_invalid_strike_window_falls_back_to_default_with_warning() -> None:
    body = _run(_wide_strikes(), strike_window_pct=-5)
    assert body["strike_window"]["pct"] == 30.0
    assert any("strike_window_pct" in w for w in body.get("warnings", []))


def test_strike_window_is_declared_on_the_ivol_seed_with_a_30_default() -> None:
    from showme.manifest.seeds.ivol_seed import ivol

    manifest = ivol
    spec = next(s for s in manifest.inputs if s.name == "strike_window_pct")
    assert spec.min == 0.0 and spec.max == 100.0
    assert manifest.defaults["strike_window_pct"] == 30


# ------------------------------------------------- review: no last-trade re-solve

def test_resolve_drops_a_cell_without_bid_and_ask_instead_of_solving_the_last_trade() -> None:
    """A row with only a last trade has no market mid; re-solving it would mislabel a stale print."""
    from showme.engine.functions.derivative._stubs import _ivol_resolve_rows

    now = datetime.now(timezone.utc)
    expiry = _future(30)
    price = _bs_price_local(SPOT, 100.0, _years(expiry), RATE, TRUE_VOL, DIVIDEND, True)
    base = {"label": f"{expiry} C 100", "expiry": expiry, "strike": 100.0, "option_type": "CALL",
            "vol": 0.99, "mid": price, "last": price}
    dropped: list[dict[str, Any]] = []
    out = _ivol_resolve_rows(
        [{**base, "bid": None, "ask": None}, {**base, "label": "quoted", "bid": price, "ask": price}],
        spot=SPOT, risk_free=RATE, dividend_yield=DIVIDEND, method="newton", now=now, dropped=dropped,
    )
    assert [r["label"] for r in out] == ["quoted"]
    assert dropped == [{"label": f"{expiry} C 100", "reason": "no_bid_ask_mid"}]
    assert out[0]["vol"] == pytest.approx(TRUE_VOL, abs=1e-5)
