"""Option order risk: what an order closes, opens and risks on a PAPER book.

Pure-function cases pin the arithmetic (Reg T margin, bounded put loss, covered call by
shares, closing sells). The PAPR action cases run against an isolated PAPER book with a
fake quote, so nothing touches the network.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from showme.brokers.option_risk import option_order_risk, reg_t_margin_per_unit
from showme.engine.core.base_function import FunctionRegistry


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path / "home"))
    yield


def _risk(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "side": "sell",
        "quantity": 100.0,
        "option_type": "CALL",
        "strike": 105.0,
        "spot": 100.0,
        "premium": 2.0,
        "held_units": 0.0,
        "underlier_units": 0.0,
        "underlier": "AAPL",
        "shares_per_contract": 100,
    }
    base.update(overrides)
    return option_order_risk(**base)


# ── closing sells are not naked shorts ────────────────────────────────────


def test_sell_that_closes_the_whole_long_opens_nothing_and_adds_no_margin():
    out = _risk(quantity=200.0, held_units=300.0)
    assert out["closing_units"] == 200.0
    assert out["opening_units"] == 0.0
    assert out["naked_units"] == 0.0
    assert out["max_loss"]["bounded"] is True
    assert out["margin"]["total"] == 0.0
    assert "no new short exposure" in out["max_loss"]["text"]


def test_sell_partly_closing_a_long_only_the_excess_is_naked():
    out = _risk(quantity=500.0, held_units=200.0, spot=100.0, strike=105.0, premium=2.0)
    assert out["closing_units"] == 200.0
    assert out["naked_units"] == 300.0
    # Reg T per unit: max(0.2*100 - 5, 0.1*100) + 2 = 17; 300 units -> 5100.
    assert out["margin"]["per_unit"] == 17.0
    assert out["margin"]["total"] == 5100.0
    assert out["max_loss"]["bounded"] is False


def test_sell_against_a_short_holding_is_still_naked():
    out = _risk(quantity=100.0, held_units=-100.0)
    assert out["closing_units"] == 0.0
    assert out["naked_units"] == 100.0


# ── naked shorts: call unbounded, put bounded by the strike ───────────────


def test_naked_short_call_is_unbounded_with_reg_t_margin():
    out = _risk(quantity=100.0, strike=105.0, spot=100.0, premium=2.0)
    assert out["max_loss"]["bounded"] is False
    assert out["max_loss"]["value"] is None
    assert "not bounded" in out["max_loss"]["text"]
    assert out["margin"]["method"] == "reg_t_approx"
    assert out["margin"]["total"] == 1700.0


def test_naked_short_put_is_bounded_by_strike_minus_premium():
    out = _risk(option_type="PUT", quantity=100.0, strike=90.0, spot=100.0, premium=3.0)
    assert out["max_loss"]["bounded"] is True
    assert out["max_loss"]["value"] == pytest.approx((90.0 - 3.0) * 100.0)
    # Put: OTM = 100 - 90 = 10; max(0.2*100 - 10, 0.1*90) + 3 = 13 per unit.
    assert out["margin"]["per_unit"] == 13.0
    assert out["margin"]["total"] == 1300.0


def test_reg_t_margin_uses_the_floor_when_the_option_is_deep_out_of_the_money():
    # Call far above spot: OTM 30 makes 0.2*S - OTM negative, so the 10 percent floor applies.
    assert reg_t_margin_per_unit("CALL", 100.0, 130.0, 0.5) == pytest.approx(10.5)


def test_missing_spot_gives_no_margin_and_names_the_gap():
    out = _risk(spot=None)
    assert out["margin"]["total"] is None
    assert out["margin"]["per_unit"] is None
    assert "spot" in out["missing"]
    assert "not estimated" in out["margin"]["text"]


def test_result_echoes_the_premium_it_priced_so_the_ui_can_drop_a_stale_answer():
    # The ticket re-asks when the limit price changes; the answer must say which premium it priced.
    assert _risk(premium=2.5)["premium"] == 2.5
    assert _risk(premium=None)["premium"] is None


def test_missing_premium_gives_null_put_loss_not_zero():
    out = _risk(option_type="PUT", quantity=100.0, strike=90.0, premium=None)
    assert out["max_loss"]["value"] is None
    assert out["max_loss"]["bounded"] is True
    assert "premium" in out["missing"]


# ── covered calls: shares cover whole contracts only ──────────────────────


def test_sold_call_is_covered_by_whole_contracts_of_long_shares():
    out = _risk(quantity=200.0, underlier_units=150.0)
    assert out["covered_units"] == 100.0
    assert out["naked_units"] == 100.0
    assert out["max_loss"]["bounded"] is False
    assert "Covered call" in out["max_loss"]["text"]
    assert out["margin"]["total"] == 1700.0


def test_shares_never_cover_a_sold_put():
    out = _risk(option_type="PUT", quantity=100.0, underlier_units=500.0, strike=90.0)
    assert out["covered_units"] == 0.0
    assert out["naked_units"] == 100.0


# ── buys ──────────────────────────────────────────────────────────────────


def test_buy_to_open_max_loss_is_the_premium_paid():
    out = _risk(side="buy", quantity=200.0, premium=2.5)
    assert out["max_loss"] == {"bounded": True, "value": 500.0, "text": "Buy: the max loss is the premium paid."}
    assert out["margin"]["total"] == 0.0


def test_buy_back_of_a_short_adds_no_premium_at_risk():
    out = _risk(side="buy", quantity=100.0, held_units=-100.0, premium=2.5)
    assert out["closing_units"] == 100.0
    assert out["max_loss"]["value"] == 0.0


def test_bad_input_is_refused_not_guessed():
    with pytest.raises(ValueError):
        _risk(side="hold")
    with pytest.raises(ValueError):
        _risk(option_type="STRADDLE")
    with pytest.raises(ValueError):
        _risk(quantity=0.0)


# ── PAPR action ───────────────────────────────────────────────────────────


def _papr(**params: Any):
    from showme.engine.functions.trade.papr import PAPRFunction

    return asyncio.run(PAPRFunction().execute(**params))


def test_option_risk_action_is_registered():
    import showme.engine.functions.trade.papr  # noqa: F401 - registration side effect
    from showme.engine.functions.trade.papr import PAPRFunction

    assert FunctionRegistry.get("PAPR") is PAPRFunction


def test_option_risk_action_reads_the_book_and_places_nothing(monkeypatch):
    from showme import quotes

    async def _fake(symbol: str) -> dict[str, Any]:
        return {"last": 2.0, "fetched_at": "2026-01-02T00:00:00+00:00"}

    monkeypatch.setattr(quotes, "fetch_quote_snapshot", _fake)
    created = _papr(action="create", name="Opts", starting_cash=100_000, slippage_bps=0, fee_bps=0)
    pid = created.data["portfolio_id"]
    bought = _papr(action="order", portfolio=pid, symbol="AAPL261218C00200000", side="buy", quantity=200, lot_size=100)
    assert bought.data["status"] == "ok"

    closing = _papr(
        action="option_risk",
        portfolio=pid,
        symbol="AAPL261218C00200000",
        side="sell",
        quantity=200,
        option_type="CALL",
        strike=200,
        spot=195,
        premium=2.5,
        underlier="AAPL",
        lot_size=100,
    )
    assert closing.data["status"] == "ok"
    risk = closing.data["risk"]
    assert risk["held_units"] == 200.0
    assert risk["naked_units"] == 0.0
    assert risk["margin"]["total"] == 0.0

    # Nothing was placed by the preview: the book still holds only the 200 bought units.
    overview = _papr(action="overview", portfolio=pid)
    assert [p["quantity"] for p in overview.data["positions"]] == [200.0]
    assert overview.data["orders"] and len(overview.data["orders"]) == 1


def test_option_risk_action_covers_a_sold_call_with_held_shares(monkeypatch):
    from showme import quotes

    async def _fake(symbol: str) -> dict[str, Any]:
        return {"last": 195.0, "fetched_at": "2026-01-02T00:00:00+00:00"}

    monkeypatch.setattr(quotes, "fetch_quote_snapshot", _fake)
    pid = _papr(action="create", name="Covered", starting_cash=100_000, slippage_bps=0, fee_bps=0).data["portfolio_id"]
    assert _papr(action="order", portfolio=pid, symbol="AAPL", side="buy", quantity=150).data["status"] == "ok"
    out = _papr(
        action="option_risk",
        portfolio=pid,
        symbol="AAPL261218C00200000",
        side="sell",
        quantity=200,
        option_type="CALL",
        strike=200,
        spot=195,
        premium=2.5,
        underlier="AAPL",
    )
    risk = out.data["risk"]
    assert risk["underlier_units"] == 150.0
    assert risk["covered_units"] == 100.0
    assert risk["naked_units"] == 100.0


def test_option_risk_action_refuses_bad_input_as_invalid_request(monkeypatch):
    _papr(action="create", name="Bad", starting_cash=1_000)
    out = _papr(action="option_risk", portfolio="Bad", symbol="AAPL261218P00090000", side="hold", quantity=1, option_type="PUT")
    assert out.data["status"] == "invalid_request"
    assert "side" in out.data["reason"]
    out = _papr(action="option_risk", portfolio="Bad", symbol="", side="sell", quantity=1, option_type="PUT")
    assert out.data["status"] == "invalid_request"
    assert "symbol" in out.data["reason"]


def test_option_risk_action_on_unknown_portfolio_is_not_found():
    out = _papr(action="option_risk", portfolio="Nope", symbol="X", side="sell", quantity=1, option_type="PUT")
    assert out.data["status"] == "not_found"


def test_option_risk_action_does_not_count_the_same_shares_twice_for_two_sold_calls(monkeypatch):
    from showme import quotes

    async def _fake(symbol: str) -> dict[str, Any]:
        return {"last": 2.5, "fetched_at": "2026-01-02T00:00:00+00:00"}

    monkeypatch.setattr(quotes, "fetch_quote_snapshot", _fake)
    pid = _papr(action="create", name="TwoCalls", starting_cash=1_000_000, slippage_bps=0, fee_bps=0).data["portfolio_id"]
    assert _papr(action="order", portfolio=pid, symbol="AAPL", side="buy", quantity=100).data["status"] == "ok"
    first = _papr(
        action="order",
        portfolio=pid,
        symbol="AAPL261218C00200000",
        side="sell",
        quantity=100,
        lot_size=100,
    )
    assert first.data["status"] == "ok"

    out = _papr(
        action="option_risk",
        portfolio=pid,
        symbol="AAPL261218C00210000",
        side="sell",
        quantity=100,
        option_type="CALL",
        strike=210,
        spot=195,
        premium=2.5,
        underlier="AAPL",
    )
    risk = out.data["risk"]
    # The 100 shares already cover the first sold call, so the second sold call has no cover.
    assert risk["shares_held_units"] == 100.0
    assert risk["shares_committed_units"] == 100.0
    assert risk["underlier_units"] == 0.0
    assert risk["covered_units"] == 0.0
    assert risk["naked_units"] == 100.0
    assert risk["max_loss"]["bounded"] is False


def test_option_risk_action_ignores_short_puts_when_committing_shares(monkeypatch):
    from showme import quotes

    async def _fake(symbol: str) -> dict[str, Any]:
        return {"last": 2.5, "fetched_at": "2026-01-02T00:00:00+00:00"}

    monkeypatch.setattr(quotes, "fetch_quote_snapshot", _fake)
    pid = _papr(action="create", name="PutAndCall", starting_cash=1_000_000, slippage_bps=0, fee_bps=0).data["portfolio_id"]
    assert _papr(action="order", portfolio=pid, symbol="AAPL", side="buy", quantity=100).data["status"] == "ok"
    assert _papr(
        action="order", portfolio=pid, symbol="AAPL261218P00180000", side="sell", quantity=100, lot_size=100
    ).data["status"] == "ok"
    out = _papr(
        action="option_risk",
        portfolio=pid,
        symbol="AAPL261218C00200000",
        side="sell",
        quantity=100,
        option_type="CALL",
        strike=200,
        spot=195,
        premium=2.5,
        underlier="AAPL",
    )
    risk = out.data["risk"]
    assert risk["shares_committed_units"] == 0.0
    assert risk["covered_units"] == 100.0
