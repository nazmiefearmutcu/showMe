"""QLAB toxicity mode: VPIN (bulk volume classification) and PIN (grid maximum likelihood).

Trades come from an injected RUNTIME hook; nothing hits the network.
"""

from __future__ import annotations

import asyncio

import numpy as np
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.quant import qlab
from showme.engine.quantlab import microstructure as ms


@pytest.fixture(autouse=True)
def _reset_runtime():
    qlab.RUNTIME.ohlcv = None
    qlab.RUNTIME.depth = None
    qlab.RUNTIME.trades = None
    yield
    qlab.RUNTIME.ohlcv = None
    qlab.RUNTIME.depth = None
    qlab.RUNTIME.trades = None


def _rows(prices, sizes, buyer_is_maker, start_ms=1_700_000_000_000, step_ms=1_000):
    """Binance aggTrades rows (a, p, q, T, m) in the shape the REST endpoint returns."""
    out = []
    for i, (p, q, m) in enumerate(zip(prices, sizes, buyer_is_maker)):
        out.append({"a": 1000 + i, "p": f"{p:.4f}", "q": f"{q:.4f}", "f": 1000 + i, "l": 1000 + i,
                    "T": start_ms + i * step_ms, "m": bool(m)})
    return out


def _run(**params):
    cls = FunctionRegistry.get("QLAB")
    return asyncio.run(cls().execute(**params)).data


# --- VPIN --------------------------------------------------------------------

def test_vpin_is_higher_for_a_one_sided_trend_than_for_a_balanced_walk():
    n = 400
    trend_prices = np.linspace(100.0, 120.0, n) + np.linspace(0, 0.5, n) * 0.01 * np.sin(np.arange(n))
    alt_prices = 100.0 + np.where(np.arange(n) % 2 == 0, 0.5, -0.5)
    sizes = np.full(n, 1.0)
    trend = ms.vpin(trend_prices, sizes, buckets=20)
    balanced = ms.vpin(alt_prices, sizes, buckets=20)
    assert 0.0 <= balanced["value"] <= trend["value"] <= 1.0
    assert trend["value"] > 0.5
    assert trend["buckets_completed"] >= 15


def test_vpin_refuses_a_window_without_price_movement_instead_of_a_zero():
    # An even split would print VPIN 0.000 as if it were measured; the estimate is a gap instead.
    prices = np.full(60, 100.0)
    sizes = np.full(60, 2.0)
    with pytest.raises(ms.ToxicityError, match="did not move"):
        ms.vpin(prices, sizes, buckets=10)


def test_vpin_refuses_a_window_without_two_trades():
    with pytest.raises(ms.ToxicityError):
        ms.vpin([100.0], [1.0], buckets=10)


def test_vpin_refuses_mismatched_inputs_and_too_few_buckets():
    with pytest.raises(ms.ToxicityError):
        ms.vpin([1.0, 2.0, 3.0], [1.0, 1.0], buckets=5)
    with pytest.raises(ms.ToxicityError):
        ms.vpin([1.0, 2.0, 3.0], [1.0, 1.0, 1.0], buckets=1)


# --- PIN ---------------------------------------------------------------------

def _simulate_pin_counts(alpha, delta, mu, eps, periods, seed):
    rng = np.random.default_rng(seed)
    buys, sells = [], []
    for _ in range(periods):
        if rng.random() >= alpha:
            lb, ls = eps, eps
        elif rng.random() < delta:
            lb, ls = eps + mu, eps
        else:
            lb, ls = eps, eps + mu
        buys.append(rng.poisson(lb))
        sells.append(rng.poisson(ls))
    return buys, sells


def test_pin_recovers_the_true_probability_from_simulated_counts():
    alpha, delta, mu, eps = 0.4, 0.5, 40.0, 20.0
    true_pin = alpha * mu / (alpha * mu + 2 * eps)
    buys, sells = _simulate_pin_counts(alpha, delta, mu, eps, periods=120, seed=3)
    res = ms.pin(buys, sells)
    assert res["periods"] == 120
    assert res["trades"] == int(sum(buys) + sum(sells))
    assert abs(res["value"] - true_pin) < 0.12
    assert 0.0 < res["value"] < 1.0
    assert res["formula"].startswith("PIN = alpha * mu")


def test_pin_is_zero_for_symmetric_flow_with_no_news_signal():
    rng = np.random.default_rng(9)
    buys = rng.poisson(30.0, size=60).astype(float)
    sells = rng.poisson(30.0, size=60).astype(float)
    res = ms.pin(buys, sells)
    assert res["value"] < 0.15


def test_pin_refuses_too_few_periods_and_empty_flow():
    with pytest.raises(ms.ToxicityError):
        ms.pin([1.0, 2.0], [1.0, 2.0])
    with pytest.raises(ms.ToxicityError):
        ms.pin([0.0] * 6, [0.0] * 6)


def test_period_counts_bucket_trades_by_equal_time_intervals():
    times = [0.0, 1.0, 2.0, 50.0, 99.0, 100.0]
    is_buy = [True, False, True, True, False, True]
    buys, sells = ms.period_counts(times, is_buy, periods=5)
    assert buys.sum() == 4 and sells.sum() == 2
    assert len(buys) == 5
    assert buys[0] == 2 and sells[0] == 1
    with pytest.raises(ms.ToxicityError):
        ms.period_counts([5.0, 5.0], [True, False], periods=5)


# --- Handler -----------------------------------------------------------------

def test_toxicity_mode_is_a_registered_qlab_mode():
    assert "toxicity" in qlab.MODES
    assert FunctionRegistry.get("QLAB") is qlab.QLABFunction


def test_toxicity_estimates_come_from_the_injected_trade_tape():
    rng = np.random.default_rng(21)
    n = 300
    prices = 100.0 + np.cumsum(rng.normal(0.0, 0.05, n) + 0.01)
    sizes = rng.uniform(0.5, 2.0, n)
    is_buy = rng.random(n) < 0.6
    seen: dict = {}

    async def _trades(symbol, limit):
        seen["symbol"] = symbol
        seen["limit"] = limit
        return _rows(prices, sizes, [not b for b in is_buy])

    qlab.RUNTIME.trades = _trades
    data = _run(mode="toxicity", symbol="btcusdt", trade_limit=1000, periods=12, buckets=20)
    assert seen == {"symbol": "BTCUSDT", "limit": 1000}
    assert data["status"] == "ok"
    assert data["source"] == "binance"
    assert data["sample"]["trades"] == n
    assert data["sample"]["window_start"] and data["sample"]["window_end"]
    assert 0.0 <= data["vpin"]["value"] <= 1.0
    assert data["vpin"]["buckets_requested"] == 20
    assert 0.0 <= data["pin"]["value"] <= 1.0
    assert data["pin"]["periods"] == 12
    assert "not trading advice" in data["disclaimer"].lower()


def test_toxicity_names_a_provider_outage_instead_of_zeros():
    async def _down(symbol, limit):
        raise RuntimeError("binance down")

    qlab.RUNTIME.trades = _down
    data = _run(mode="toxicity", symbol="BTCUSDT")
    assert data["status"] == "provider_unavailable"
    assert data["vpin"] is None and data["pin"] is None


def test_toxicity_reports_a_rejected_symbol_as_no_data():
    async def _rejected(symbol, limit):
        return None

    qlab.RUNTIME.trades = _rejected
    data = _run(mode="toxicity", symbol="NOTAPAIR")
    assert data["status"] == "no_data"
    assert data["vpin"] is None and data["pin"] is None


def test_toxicity_short_window_is_an_insufficient_sample_with_the_count():
    async def _few(symbol, limit):
        return _rows([100.0 + i * 0.1 for i in range(12)], [1.0] * 12, [False] * 12)

    qlab.RUNTIME.trades = _few
    data = _run(mode="toxicity", symbol="BTCUSDT")
    assert data["status"] == "insufficient_sample"
    assert "Only 12 trades" in data["reason"]
    assert data["vpin"] is None and data["pin"] is None


def test_toxicity_needs_a_symbol():
    data = _run(mode="toxicity", symbol="")
    assert data["status"] == "needs_input"


def test_toxicity_rejects_out_of_range_inputs():
    async def _never(symbol, limit):  # pragma: no cover - must not be reached
        raise AssertionError("trades should not be fetched for invalid inputs")

    qlab.RUNTIME.trades = _never
    data = _run(mode="toxicity", symbol="BTCUSDT", periods=2)
    assert data["status"] == "invalid_input"


def test_toxicity_flat_price_tape_leaves_vpin_empty_with_a_note_and_keeps_pin():
    n = 200
    prices = np.full(n, 100.0)
    sizes = np.full(n, 1.0)
    is_buy = np.random.default_rng(4).random(n) < 0.5

    async def _trades(symbol, limit):
        return _rows(prices, sizes, [not b for b in is_buy])

    qlab.RUNTIME.trades = _trades
    data = _run(mode="toxicity", symbol="BTCUSDT", trade_limit=1000, periods=12, buckets=20)
    # A flat window must not print VPIN 0.000: the estimate is a gap with a named reason.
    assert data["vpin"] is None
    assert any("did not move" in note for note in data["notes"])
    assert data["pin"] is not None
    assert data["status"] == "ok"
