"""MICRO equity top-of-book (L1) path.

The live quote carries bid/ask prices but no sizes, so equities are served as an
honest L1 card: one price level per side with size None, never a synthetic
ladder. Template or failed quotes keep the explicit_unavailable payload.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from showme import quotes
from showme.engine.core.base_function import FunctionRegistry
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.screen import micro as micro_mod


def _snap(**overrides: Any) -> dict[str, Any]:
    base = {
        "symbol": "AAPL",
        "asset_class": "EQUITY",
        "last": 190.0,
        "bid": 189.95,
        "ask": 190.05,
        "source": "yfinance",
        "fetched_at": "2026-11-29T10:00:00+00:00",
    }
    base.update(overrides)
    return base


def _run(monkeypatch, snap: Any = None, error: Exception | None = None, **params: Any) -> Any:
    async def _fake(symbol: str) -> Any:
        if error is not None:
            raise error
        return snap

    monkeypatch.setattr(quotes, "fetch_quote_snapshot", _fake)
    handler = micro_mod.MICROFunction(deps=None)
    instrument = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)
    return asyncio.run(handler.execute(instrument=instrument, **params))


def test_micro_is_registered_so_the_app_can_dispatch_it() -> None:
    assert FunctionRegistry.get("MICRO") is not None


def test_equity_top_of_book_is_l1_with_null_sizes(monkeypatch) -> None:
    data = _run(monkeypatch, _snap()).data
    assert data["data_mode"] == "l1_quote_only"
    assert data["level_mode"] == "L1"
    assert data["best_bid"] == pytest.approx(189.95)
    assert data["best_ask"] == pytest.approx(190.05)
    assert data["mid"] == pytest.approx(190.0)
    assert data["spread"] == pytest.approx(0.10)
    assert data["spread_bps"] == pytest.approx(0.10 / 190.0 * 10_000)
    assert data["bids"] == [{"price": 189.95, "size": None}]
    assert data["asks"] == [{"price": 190.05, "size": None}]
    # No sizes are published, so nothing size-derived is computed.
    assert data["imbalance"] is None
    assert data["microprice"] is None
    assert data["rows"] == []
    # The quote has no provider time here, so as_of stays None; the retrieval
    # clock is reported separately and is never presented as the quote time.
    assert data["as_of"] is None
    assert data["retrieved_at"] == "2026-11-29T10:00:00+00:00"
    assert data["quote_source"] == "yfinance"


def test_as_of_is_the_provider_quote_time_not_the_retrieval_clock(monkeypatch) -> None:
    data = _run(
        monkeypatch,
        _snap(as_of="2026-11-28T20:00:00+00:00", fetched_at="2026-11-29T10:00:00+00:00"),
    ).data
    assert data["as_of"] == "2026-11-28T20:00:00+00:00"
    assert data["retrieved_at"] == "2026-11-29T10:00:00+00:00"


def test_slow_quote_provider_falls_back_to_explicit_unavailable(monkeypatch) -> None:
    async def _slow(symbol: str) -> Any:
        await asyncio.sleep(1.0)
        return _snap()

    monkeypatch.setattr(quotes, "fetch_quote_snapshot", _slow)
    monkeypatch.setattr(micro_mod, "_L1_QUOTE_TIMEOUT_S", 0.05)
    handler = micro_mod.MICROFunction(deps=None)
    instrument = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)
    data = asyncio.run(handler.execute(instrument=instrument)).data
    assert data["data_mode"] == "explicit_unavailable"
    assert data["bids"] == [] and data["asks"] == []


def test_equity_l1_states_that_level_two_needs_a_broker_feed(monkeypatch) -> None:
    result = _run(monkeypatch, _snap())
    assert any("Level 2" in w and "broker" in w for w in result.warnings)


def test_template_quote_never_becomes_l1(monkeypatch) -> None:
    data = _run(monkeypatch, _snap(source="showme_quote_template")).data
    assert data["data_mode"] == "explicit_unavailable"
    assert data["bids"] == [] and data["asks"] == []


def test_failed_quote_stays_explicit_unavailable(monkeypatch) -> None:
    from showme.quotes import QuoteFetchError

    data = _run(monkeypatch, error=QuoteFetchError("down")).data
    assert data["data_mode"] == "explicit_unavailable"


def test_crossed_or_zero_quote_is_not_presented_as_l1(monkeypatch) -> None:
    assert _run(monkeypatch, _snap(bid=190.10, ask=190.00)).data["data_mode"] == "explicit_unavailable"
    assert _run(monkeypatch, _snap(bid=0, ask=190.0)).data["data_mode"] == "explicit_unavailable"
    assert _run(monkeypatch, _snap(bid=None, ask=190.0)).data["data_mode"] == "explicit_unavailable"


def test_trades_mode_still_does_not_use_the_quote(monkeypatch) -> None:
    data = _run(monkeypatch, _snap(), mode="trades").data
    assert data["data_mode"] == "explicit_unavailable"
