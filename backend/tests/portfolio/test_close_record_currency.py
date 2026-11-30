"""A close record names the unit of its amounts, so the UI never assumes USD."""

from __future__ import annotations

from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.portfolio.state import PortfolioPosition, PortfolioState


def _book(tmp_path, currency: str) -> PortfolioState:
    state = PortfolioState(path=tmp_path / "portfolio.json")
    state.positions = [
        PortfolioPosition(
            instrument=Instrument(symbol="BTC/USDT", asset_class=AssetClass.CRYPTO, currency=currency),
            quantity=2.0,
            avg_cost=10.0,
        )
    ]
    return state


def test_close_preview_carries_the_position_currency(tmp_path):
    record = _book(tmp_path, "USDT").close_position("BTC/USDT", exit_price=12.0, dry_run=True)
    assert record is not None
    assert record["currency"] == "USDT"
    assert record["market_value"] == 24.0
    assert record["realized_pnl"] == 4.0


def test_close_preview_reports_usd_for_a_usd_position(tmp_path):
    record = _book(tmp_path, "USD").close_position("BTC/USDT", exit_price=12.0, dry_run=True)
    assert record is not None
    assert record["currency"] == "USD"
