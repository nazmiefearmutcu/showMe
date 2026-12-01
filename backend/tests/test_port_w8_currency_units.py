"""PORT wave 8: currency roll-up buckets carry values in the unit their label names.

A ``group_by=currency`` bucket is labelled with the native code (EUR, TRY). Its
``market_value`` is in the book's base currency (value_ccy), so the native amounts
are reported separately (native_market_value, native_ccy) and divided back by each
row's own FX rate. Network is never touched: the quote adapter is an in-memory fake.
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

from showme.engine.core.base_function import FunctionDeps  # noqa: E402
from showme.engine.core.instrument import AssetClass, Instrument  # noqa: E402
from showme.engine.core.quote import Quote, utcnow  # noqa: E402
from showme.engine.functions.portfolio.port import PORTFunction  # noqa: E402
from showme.engine.portfolio.state import PortfolioPosition, PortfolioState  # noqa: E402


class _Quotes:
    def __init__(self, table: dict[str, tuple[float | None, float | None]]) -> None:
        self.table = table

    async def fetch(self, request):  # noqa: ANN001 - DataRequest is loose
        sym = request.instrument.symbol
        if sym not in self.table:
            raise RuntimeError(f"no quote for {sym}")
        last, prev = self.table[sym]
        return Quote(symbol=sym, timestamp=utcnow(), last=last, close_prev=prev, source="yfinance")


def _book(tmp_path: Path, *positions: PortfolioPosition) -> PortfolioState:
    book = PortfolioState(tmp_path / "portfolio.json")
    book.positions = []
    for p in positions:
        book.add_position(p)
    return book


def _pos(symbol: str, qty: float, avg: float, currency: str) -> PortfolioPosition:
    return PortfolioPosition(
        instrument=Instrument(symbol=symbol, asset_class=AssetClass.EQUITY, exchange="X",
                              currency=currency, metadata={}),
        quantity=qty, avg_cost=avg, currency=currency, account="main",
    )


def _groups_by_currency(tmp_path: Path, positions, table) -> dict[str, dict]:
    book = _book(tmp_path, *positions)
    fn = PORTFunction(deps=FunctionDeps(yfinance=_Quotes(table)))
    result = asyncio.run(fn.execute(_portfolio_override=book, ccy="USD", group_by="currency"))
    return {g["key"]: g for g in result.data["groups"]}


def test_native_amounts_are_in_the_bucket_label_currency(tmp_path: Path) -> None:
    groups = _groups_by_currency(
        tmp_path,
        [_pos("SAP", 10, 100.0, "EUR"), _pos("THYAO", 10, 150.0, "TRY")],
        {"SAP": (120.0, 118.0), "THYAO": (200.0, 190.0),
         "EURUSD": (1.10, None), "TRYUSD": (0.03, None)},
    )

    eur, try_ = groups["EUR"], groups["TRY"]
    # Base (USD) values: 10 * 120 * 1.10 and 10 * 200 * 0.03.
    assert eur["market_value"] == pytest.approx(1320.0)
    assert try_["market_value"] == pytest.approx(60.0)
    # The TRY bucket must hold TRY amounts, not the USD value the old code labelled TRY.
    assert try_["native_ccy"] == "TRY"
    assert try_["native_market_value"] == pytest.approx(2000.0)
    assert eur["native_ccy"] == "EUR"
    assert eur["native_market_value"] == pytest.approx(1200.0)
    assert try_["value_ccy"] == "USD"
    assert eur["value_ccy"] == "USD"


def test_native_unrealized_pnl_is_converted_back_per_row(tmp_path: Path) -> None:
    groups = _groups_by_currency(
        tmp_path,
        [_pos("THYAO", 10, 150.0, "TRY")],
        {"THYAO": (200.0, 190.0), "TRYUSD": (0.03, None)},
    )
    try_ = groups["TRY"]
    # Unrealized P&L in TRY: (200 - 150) * 10 = 500 TRY, which is 15 USD at 0.03.
    assert try_["unrealized_pnl"] == pytest.approx(15.0)
    assert try_["native_unrealized_pnl"] == pytest.approx(500.0)


def test_base_currency_bucket_native_equals_base(tmp_path: Path) -> None:
    groups = _groups_by_currency(
        tmp_path,
        [_pos("AAPL", 2, 100.0, "USD")],
        {"AAPL": (110.0, 105.0)},
    )
    usd = groups["USD"]
    assert usd["market_value"] == pytest.approx(220.0)
    assert usd["native_market_value"] == pytest.approx(220.0)


def test_unpriced_currency_bucket_has_no_native_amount(tmp_path: Path) -> None:
    groups = _groups_by_currency(
        tmp_path,
        [_pos("THYAO", 10, 150.0, "TRY")],
        {"THYAO": (None, None), "TRYUSD": (0.03, None)},
    )
    try_ = groups["TRY"]
    assert try_["market_value"] is None
    assert try_["native_market_value"] is None
    assert try_["native_unrealized_pnl"] is None
    assert try_["weight_pct"] is None


def test_currency_bucket_weights_still_share_the_base_total(tmp_path: Path) -> None:
    groups = _groups_by_currency(
        tmp_path,
        [_pos("SAP", 10, 100.0, "EUR"), _pos("THYAO", 10, 150.0, "TRY")],
        {"SAP": (120.0, 118.0), "THYAO": (200.0, 190.0),
         "EURUSD": (1.10, None), "TRYUSD": (0.03, None)},
    )
    total = groups["EUR"]["weight_pct"] + groups["TRY"]["weight_pct"]
    assert total == pytest.approx(100.0)
    assert groups["EUR"]["weight_pct"] == pytest.approx(1320.0 / 1380.0 * 100)
