"""Review fixes for the portfolio completion pass (risk drawdown, income yields, PMAC months).

No network: every provider is an in-memory fake.
"""

from __future__ import annotations

import asyncio
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

from showme.engine.core.base_data_source import DataKind  # noqa: E402
from showme.engine.core.base_function import FunctionDeps  # noqa: E402
from showme.engine.core.instrument import AssetClass, Instrument  # noqa: E402
from showme.engine.functions.portfolio import pmac as pmac_mod  # noqa: E402
from showme.engine.functions.portfolio import port as port_mod  # noqa: E402
from showme.engine.services import portfolio_history as ph  # noqa: E402


def _closes_frame(closes: list[float], *, end: pd.Timestamp | None = None,
                  dividends: dict[int, float] | None = None) -> pd.DataFrame:
    end = end or pd.Timestamp(datetime.now(timezone.utc).date())
    # Business days ending at or before ``end``: start from a safe offset, keep n of them.
    start = end - pd.Timedelta(days=int(len(closes) * 1.6) + 10)
    idx = pd.bdate_range(start=start, periods=len(closes))
    divs = np.zeros(len(closes))
    for pos, amount in (dividends or {}).items():
        divs[pos] = amount
    return pd.DataFrame({"close": closes, "dividends": divs}, index=idx)


def test_max_drawdown_counts_a_fall_on_the_first_day() -> None:
    # 100 -> 50 on day one is a 50% drawdown from the starting value, not zero.
    frame = _closes_frame([100.0, 50.0, 55.0, 60.0])
    block = ph.risk_block(
        weights={"AAA": 1.0}, gross_mv={"AAA": 1.0}, frames={"AAA": frame},
        benchmark=None, as_of="2026-01-01T00:00:00+00:00",
    )
    assert block["metrics"]["max_drawdown"]["value"] == pytest.approx(-0.5)


def test_risk_block_reports_the_currency_basis() -> None:
    frame = _closes_frame([100.0, 101.0, 102.0])
    block = ph.risk_block(
        weights={"AAA": 1.0}, gross_mv={"AAA": 1.0}, frames={"AAA": frame},
        benchmark=None, as_of="x",
    )
    assert "currency" in block["fx_basis"]


class _FakeYF:
    def __init__(self, ohlcv: dict[str, pd.DataFrame]) -> None:
        self.ohlcv = ohlcv

    async def fetch(self, request):  # noqa: ANN001
        sym = request.instrument.symbol
        if request.kind != DataKind.OHLCV or sym not in self.ohlcv:
            raise RuntimeError(f"no history for {sym}")
        return self.ohlcv[sym]


def _pos(symbol: str, qty: float, avg: float):
    from showme.engine.portfolio.state import PortfolioPosition

    return PortfolioPosition(
        instrument=Instrument(symbol=symbol, asset_class=AssetClass.EQUITY, exchange="NASDAQ",
                              currency="USD", metadata={}),
        quantity=qty, avg_cost=avg, currency="USD", account="main",
    )


def test_income_yields_are_unknown_when_a_holding_lacks_an_fx_rate() -> None:
    ph.clear_cache()
    frame = _closes_frame([100.0] * 40, dividends={30: 1.0})
    yf = _FakeYF({"AAA": frame, "BBB": frame})
    rows = [
        {"symbol": "AAA", "quantity": 10.0, "avg_cost": 100.0, "market_value": 1000.0, "fx_rate": 1.0},
        {"symbol": "BBB", "quantity": 5.0, "avg_cost": 100.0, "market_value": 500.0, "fx_rate": None},
    ]
    positions = [_pos("AAA", 10, 100.0), _pos("BBB", 5, 100.0)]
    warnings: list[str] = []
    _risk, income = asyncio.run(
        port_mod._history_extras(FunctionDeps(yfinance=yf), positions, rows, "x", warnings)
    )
    assert income["income_ttm"] is None
    assert income["yield_on_cost_pct"] is None
    assert income["yield_on_market_pct"] is None
    assert "FX" in income["reason"]


def test_income_yields_are_present_when_every_holding_is_priced_in_base() -> None:
    ph.clear_cache()
    frame = _closes_frame([100.0] * 40, dividends={30: 1.0})
    yf = _FakeYF({"AAA": frame})
    rows = [{"symbol": "AAA", "quantity": 10.0, "avg_cost": 100.0, "market_value": 1000.0, "fx_rate": 1.0}]
    _risk, income = asyncio.run(
        port_mod._history_extras(FunctionDeps(yfinance=yf), [_pos("AAA", 10, 100.0)], rows, "x", [])
    )
    assert income["income_ttm"] == pytest.approx(10.0)
    assert income["yield_on_cost_pct"] == pytest.approx(10.0 / 1000.0 * 100.0)


def test_pmac_sleeve_drops_the_month_still_in_progress() -> None:
    today = pd.Timestamp(datetime.now(timezone.utc).date())
    frame = _closes_frame(list(np.linspace(100.0, 130.0, 260)), end=today)
    monthly, _coverage = pmac_mod.sleeve_monthly_returns({"AAA": frame}, {"AAA": 1000.0})
    assert len(monthly) > 0
    assert monthly.index[-1].to_period("M") < today.to_period("M")
