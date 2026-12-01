"""Pre-trade slippage walk on MICRO (crypto, Binance L2 snapshot) and the touch-basis
slippage in TCA. The Binance depth and klines calls are replaced by a fake client:
no network. Walk math is checked by hand on a three-level book."""

from __future__ import annotations

import asyncio
import math
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.screen import micro as micro_mod
from showme.engine.quantlab import microstructure as ms
from showme.engine.services import tca

# Asks ascending: 1 @ 100, 2 @ 101, 2 @ 103. Bids descending: 1.5 @ 99, 2 @ 98.
DEPTH = {
    "bids": [["99", "1.5"], ["98", "2"]],
    "asks": [["100", "1"], ["101", "2"], ["103", "2"]],
}


class _Resp:
    def __init__(self, status: int, payload: Any) -> None:
        self.status_code = status
        self._payload = payload

    def json(self) -> Any:
        return self._payload


class _FakeClient:
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        pass

    async def __aenter__(self) -> "_FakeClient":
        return self

    async def __aexit__(self, *exc: Any) -> bool:
        return False

    async def get(self, url: str, params: Any = None) -> _Resp:
        if "depth" in url:
            return _Resp(200, DEPTH)
        return _Resp(200, [])  # no klines: Kyle lambda is simply absent


def _run(monkeypatch: pytest.MonkeyPatch, **params: Any) -> Any:
    monkeypatch.setattr(micro_mod.httpx, "AsyncClient", _FakeClient)
    fn = micro_mod.MICROFunction()
    inst = Instrument(symbol="BTCUSDT", asset_class=AssetClass.CRYPTO)
    return asyncio.run(fn.execute(instrument=inst, **params))


def test_micro_is_registered() -> None:
    import showme.engine.functions.screen.micro  # noqa: F401

    assert FunctionRegistry.get("MICRO") is not None


# --- walk math (pure) -------------------------------------------------------


def test_walk_buy_fills_level_by_level_and_reports_slippage_against_touch() -> None:
    walk = ms.walk_book([(100.0, 1.0), (101.0, 2.0), (103.0, 2.0)], [(99.0, 1.5)], "buy", 2.5)
    # 1 @ 100 + 1.5 @ 101 -> avg 100.6; touch 100; slippage 60 bps (worse = positive).
    assert walk["status"] == "full"
    assert walk["avg_fill"] == pytest.approx(100.6)
    assert walk["slippage_bps"] == pytest.approx(60.0)
    assert walk["levels_used"] == 2
    assert walk["unfilled"] == pytest.approx(0.0)


def test_walk_sell_consumes_bids_and_positive_slippage_is_worse() -> None:
    walk = ms.walk_book([(100.0, 1.0)], [(99.0, 1.5), (98.0, 2.0)], "sell", 2.0)
    assert walk["avg_fill"] == pytest.approx((1.5 * 99 + 0.5 * 98) / 2.0)
    assert walk["slippage_bps"] == pytest.approx((99 - 98.75) / 99 * 10_000)
    assert walk["slippage_bps"] > 0


def test_walk_beyond_displayed_depth_is_flagged_not_extrapolated() -> None:
    walk = ms.walk_book([(100.0, 1.0)], [], "buy", 5.0)
    assert walk["status"] == "exceeds_displayed_depth"
    assert walk["filled"] == pytest.approx(1.0)
    assert walk["unfilled"] == pytest.approx(4.0)


def test_size_curve_matches_walk_for_each_cumulative_size() -> None:
    asks = [(100.0, 1.0), (101.0, 2.0), (103.0, 2.0)]
    curve = ms.size_curve(asks, [], "buy")
    assert [row["cum_size"] for row in curve] == [1.0, 3.0, 5.0]
    for row in curve:
        expected = ms.walk_book(asks, [], "buy", row["cum_size"])
        assert row["avg_fill"] == pytest.approx(expected["avg_fill"])
        assert row["slippage_bps"] == pytest.approx(expected["slippage_bps"])
    assert curve[0]["slippage_bps"] == pytest.approx(0.0)


def test_size_curve_rejects_a_bad_side() -> None:
    with pytest.raises(ms.BookError):
        ms.size_curve([(100.0, 1.0)], [], "hold")


# --- MICRO handler ----------------------------------------------------------


def test_no_walk_block_unless_a_size_is_requested(monkeypatch) -> None:
    res = _run(monkeypatch, depth_levels=5)
    assert res.data["status"] == "ok"
    assert res.data["walk"] is None


def test_micro_walk_buy_reports_fill_slippage_and_depth_used(monkeypatch) -> None:
    res = _run(monkeypatch, depth_levels=5, walk_size=2.5, walk_side="buy")
    walk = res.data["walk"]
    assert walk["status"] == "full"
    assert walk["side"] == "buy"
    assert walk["avg_fill"] == pytest.approx(100.6)
    assert walk["slippage_bps"] == pytest.approx(60.0)
    assert walk["levels_used"] == 2
    assert walk["levels_per_side"] == 5
    assert walk["touch_basis"] == "best ask at snapshot"
    assert walk["source"].startswith("binance spot L2")
    assert not any("exceeds" in w for w in res.warnings)


def test_micro_walk_sell_uses_the_bid_side(monkeypatch) -> None:
    walk = _run(monkeypatch, depth_levels=5, walk_size=2.0, walk_side="sell").data["walk"]
    assert walk["side"] == "sell"
    assert walk["touch_basis"] == "best bid at snapshot"
    assert walk["best_price"] == pytest.approx(99.0)
    assert walk["avg_fill"] == pytest.approx((1.5 * 99 + 0.5 * 98) / 2.0)


def test_micro_walk_beyond_depth_says_so_and_warns(monkeypatch) -> None:
    res = _run(monkeypatch, depth_levels=5, walk_size=50, walk_side="buy")
    walk = res.data["walk"]
    assert walk["status"] == "exceeds_displayed_depth"
    assert walk["unfilled"] > 0
    assert any("exceeds the 5 levels per side" in w for w in res.warnings)


def test_micro_walk_size_must_be_a_positive_number(monkeypatch) -> None:
    bad = _run(monkeypatch, depth_levels=5, walk_size="abc").data["walk"]
    assert bad["status"] == "invalid_input"
    assert "number" in bad["reason"]
    zero = _run(monkeypatch, depth_levels=5, walk_size=0).data["walk"]
    assert zero["status"] == "invalid_input"


def test_micro_walk_curve_ends_at_the_full_displayed_depth(monkeypatch) -> None:
    walk = _run(monkeypatch, depth_levels=5, walk_size=1, walk_side="buy").data["walk"]
    curve = walk["curve"]
    assert curve[-1]["cum_size"] == pytest.approx(5.0)
    assert all(math.isfinite(row["slippage_bps"]) for row in curve)


# --- TCA touch basis --------------------------------------------------------


def test_tca_touch_slippage_uses_the_walk_formula_when_touch_is_recorded() -> None:
    row = tca.analyze_order({
        "side": "BUY", "quantity": 2, "symbol": "BTCUSDT",
        "metadata": {"arrival_price": 100, "avg_fill": 100.5, "filled_qty": 2, "touch_price": 100.2},
    })
    assert row["touch_price"] == pytest.approx(100.2)
    assert row["touch_slippage_bps"] == pytest.approx((100.5 - 100.2) / 100.2 * 10_000)
    # Shortfall (vs arrival) stays next to it, unchanged.
    assert row["implementation_shortfall_bps"] == pytest.approx(50.0)


def test_tca_touch_slippage_is_a_gap_when_no_touch_was_recorded() -> None:
    row = tca.analyze_order({
        "side": "SELL", "quantity": 2, "symbol": "BTCUSDT",
        "metadata": {"arrival_price": 100, "avg_fill": 99.5, "filled_qty": 2},
    })
    assert row["touch_slippage_bps"] is None
    assert row["touch_price"] is None


def test_tca_sell_touch_slippage_is_positive_when_worse() -> None:
    row = tca.analyze_order({
        "side": "SELL", "quantity": 1, "symbol": "BTCUSDT",
        "metadata": {"arrival_price": 100, "avg_fill": 99.0, "filled_qty": 1, "touch_price": 100.0},
    })
    assert row["touch_slippage_bps"] == pytest.approx(100.0)
