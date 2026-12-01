"""Risk caps enforced inside BotRunner.tick (integration, network-free).

The unit tests in test_bots_risk_caps.py call the guard directly. These tests
drive a real tick: the OHLCV fetch is patched, the strategy and bot are saved
to a temp store, and the assertions read the signal the runner appended. They
cover the wiring: a refused entry is recorded as skipped with the reason, and
a permitted entry still routes.
"""

from __future__ import annotations

from datetime import datetime
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pandas as pd
import pytest

from showme.bots import runner as runner_mod
from showme.bots.record import BotRecord, ClosedTrade
from showme.bots.runner import BotRunner
from showme.bots.store import BotStore


@pytest.fixture(autouse=True)
def _isolate_factory():
    from showme.brokers import factory as factory_mod
    snap_reg = dict(factory_mod._REGISTRY)
    snap_dyn = dict(factory_mod._DYNAMIC)
    snap_live = dict(factory_mod._LIVE)
    yield
    factory_mod._REGISTRY.clear()
    factory_mod._REGISTRY.update(snap_reg)
    factory_mod._DYNAMIC.clear()
    factory_mod._DYNAMIC.update(snap_dyn)
    factory_mod._LIVE.clear()
    factory_mod._LIVE.update(snap_live)


def _ohlcv_df() -> pd.DataFrame:
    """Closes cross 100 only on the final bar, the bar the runner acts on."""
    closes = [99, 99, 99, 99, 99, 105]
    idx = pd.date_range("2026-05-22", periods=len(closes), freq="h")
    return pd.DataFrame({
        "open": closes, "high": [c + 0.5 for c in closes],
        "low": [c - 0.5 for c in closes], "close": closes,
        "volume": [1000] * len(closes),
    }, index=idx)


def _save_strategy(tmp_path: Path, monkeypatch) -> str:
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    from showme.strategies.store import StrategyStore
    from showme.strategies.spec import Rule, StrategySpec
    spec = StrategySpec(
        name="tick_cap_cross",
        entry_rules=[Rule(kind="crosses_above", left="close", right="literal:100")],
        exit_rules=[],
    )
    return StrategyStore.fresh().save(spec).id


def _register_broker(credential_id: str):
    from showme.brokers import factory as factory_mod
    broker = MagicMock()
    broker.name = f"ccxt:binance:{credential_id}"
    broker._ex = MagicMock()
    broker._ex.fetch_ohlcv = AsyncMock(return_value=[])
    broker.submit_order = AsyncMock(return_value=MagicMock(id="order-1"))
    factory_mod._REGISTRY[f"binance:{credential_id}"] = lambda b=broker: b
    factory_mod._DYNAMIC[credential_id] = f"binance:{credential_id}"
    return broker


def _losing_trade_today(net: float) -> ClosedTrade:
    ts = datetime.now().astimezone().isoformat()
    return ClosedTrade(
        entry_timestamp=ts, exit_timestamp=ts, entry_price=100.0, exit_price=90.0,
        qty=1.0, pnl=net, bar_index_entry=0, bar_index_exit=1, net_pnl=net,
    )


def _patch_bars(monkeypatch) -> None:
    monkeypatch.setattr("showme.bots.runner.fetch_ohlcv",
                        AsyncMock(side_effect=lambda *a, **k: _ohlcv_df()))


@pytest.mark.asyncio
async def test_tick_refuses_entry_after_daily_loss_cap(monkeypatch, tmp_path):
    sid = _save_strategy(tmp_path, monkeypatch)
    broker = _register_broker("risk-a")
    store = BotStore(tmp_path / "bots")
    bot = store.save(BotRecord(
        strategy_id=sid, credential_id="risk-a", exchange_id="binance",
        symbol="BTC/USDT", enabled=True, mode="shadow", max_daily_loss=100.0,
        closed_trades_log=[_losing_trade_today(-150.0)],
    ))
    _patch_bars(monkeypatch)

    signal = await BotRunner().tick(bot.id, store)

    assert signal is not None
    assert signal.action == "skipped"
    assert signal.error is not None and "daily loss cap reached" in signal.error
    reloaded = store.get(bot.id)
    assert reloaded.risk_halt_date == datetime.now().astimezone().date().isoformat()
    assert reloaded.last_processed_event is not None
    assert reloaded.last_processed_event.action == "skipped"
    broker.submit_order.assert_not_called()


@pytest.mark.asyncio
async def test_tick_refuses_entry_over_max_order_value(monkeypatch, tmp_path):
    sid = _save_strategy(tmp_path, monkeypatch)
    _register_broker("risk-b")
    store = BotStore(tmp_path / "bots")
    bot = store.save(BotRecord(
        strategy_id=sid, credential_id="risk-b", exchange_id="binance",
        symbol="BTC/USDT", enabled=True, mode="shadow", max_order_value=1000.0,
    ))
    _patch_bars(monkeypatch)

    async def oversized(spec, df, broker, leverage=1.0, equity_override=None, symbol=None):
        return 12.0  # 12 * 105 = 1260 > 1000

    monkeypatch.setattr(runner_mod, "_resolve_quantity_async", oversized)
    signal = await BotRunner().tick(bot.id, store)

    assert signal is not None
    assert signal.action == "skipped"
    assert signal.error is not None and "exceeds max_order_value" in signal.error


@pytest.mark.asyncio
async def test_tick_routes_entry_within_caps(monkeypatch, tmp_path):
    sid = _save_strategy(tmp_path, monkeypatch)
    _register_broker("risk-c")
    store = BotStore(tmp_path / "bots")
    bot = store.save(BotRecord(
        strategy_id=sid, credential_id="risk-c", exchange_id="binance",
        symbol="BTC/USDT", enabled=True, mode="shadow",
        max_daily_loss=100.0, max_order_value=1000.0,
        closed_trades_log=[_losing_trade_today(-40.0)],
    ))
    _patch_bars(monkeypatch)

    async def small(spec, df, broker, leverage=1.0, equity_override=None, symbol=None):
        return 9.0  # 9 * 105 = 945 <= 1000

    monkeypatch.setattr(runner_mod, "_resolve_quantity_async", small)
    signal = await BotRunner().tick(bot.id, store)

    assert signal is not None
    assert signal.action == "shadow"
    assert store.get(bot.id).risk_halt_date is None
