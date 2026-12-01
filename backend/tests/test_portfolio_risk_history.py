"""PORT risk KPIs, one-year sparklines and dividend income (parity portfolio-risk-kpi-ribbon,
portfolio-row-sparkline, portfolio-dividend-income).

The network is never touched: the yfinance adapter is an in-memory fake that answers
OHLCV and QUOTE requests from fixed tables. Missing history must come back as a reason
(None), never as a zero.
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
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry  # noqa: E402
from showme.engine.core.instrument import AssetClass, Instrument  # noqa: E402
from showme.engine.core.quote import Quote, utcnow  # noqa: E402
from showme.engine.functions.portfolio.port import PORTFunction  # noqa: E402
from showme.engine.portfolio.state import PortfolioPosition, PortfolioState  # noqa: E402
from showme.engine.services import portfolio_history as ph  # noqa: E402


def _dates(n: int) -> pd.DatetimeIndex:
    # Business days starting well before today, so n of them stay in the past.
    start = pd.Timestamp(datetime.now(timezone.utc).date()) - pd.Timedelta(days=int(n * 1.5) + 10)
    return pd.bdate_range(start=start, periods=n)


def _frame(closes: np.ndarray, dividends: dict[int, float] | None = None) -> pd.DataFrame:
    idx = _dates(len(closes))
    divs = np.zeros(len(closes))
    for pos, amount in (dividends or {}).items():
        divs[pos] = amount
    return pd.DataFrame({"close": closes, "dividends": divs}, index=idx)


class _FakeYF:
    """OHLCV and QUOTE answers from a table; unknown symbols raise (provider down)."""

    def __init__(self, ohlcv: dict[str, pd.DataFrame], quotes: dict[str, float] | None = None) -> None:
        self.ohlcv = ohlcv
        self.quotes = quotes or {}
        self.calls: list[tuple[str, str]] = []

    async def fetch(self, request):  # noqa: ANN001 - DataRequest is loose
        sym = request.instrument.symbol
        self.calls.append((request.kind.value if hasattr(request.kind, "value") else str(request.kind), sym))
        if request.kind == DataKind.QUOTE:
            if sym not in self.quotes:
                raise RuntimeError(f"no quote for {sym}")
            return Quote(symbol=sym, timestamp=utcnow(), last=self.quotes[sym],
                         close_prev=self.quotes[sym], source="yfinance")
        if sym not in self.ohlcv:
            raise RuntimeError(f"no history for {sym}")
        return self.ohlcv[sym]


@pytest.fixture(autouse=True)
def _clear_cache():
    ph.clear_cache()
    yield
    ph.clear_cache()


def _eq(symbol: str, qty: float, avg: float, *, account: str = "main") -> PortfolioPosition:
    return PortfolioPosition(
        instrument=Instrument(symbol=symbol, asset_class=AssetClass.EQUITY, exchange="NASDAQ",
                              currency="USD", metadata={}),
        quantity=qty, avg_cost=avg, currency="USD", account=account,
    )


def _book(tmp_path: Path, *positions: PortfolioPosition) -> PortfolioState:
    book = PortfolioState(tmp_path / "portfolio.json")
    book.positions = []
    for p in positions:
        book.add_position(p)
    book.cash = {}
    return book


def _run(fn: PORTFunction, **kwargs):
    return asyncio.run(fn.execute(**kwargs))


# --- pure helpers -----------------------------------------------------------

def test_normalize_frame_drops_bad_rows_and_keeps_dates_naive() -> None:
    idx = pd.DatetimeIndex(["2026-01-02", "2026-01-02", "2026-01-05", "2026-01-06"], tz="UTC")
    raw = pd.DataFrame({"close": [10.0, 11.0, np.nan, -1.0]}, index=idx)
    out = ph.normalize_frame(raw)
    assert list(out["close"]) == [11.0]  # duplicate keeps last; NaN and negative dropped
    assert out.index.tz is None
    assert "dividends" in out.columns


def test_normalize_frame_without_close_is_empty() -> None:
    assert ph.normalize_frame(pd.DataFrame({"open": [1.0]})).empty
    assert ph.normalize_frame(None).empty


def test_sparkline_is_null_with_reason_when_history_missing() -> None:
    spark = ph.sparkline_for(None)
    assert spark["values"] is None
    assert spark["reason"]


def test_sparkline_keeps_real_closes_with_dates() -> None:
    frame = _frame(np.linspace(100, 120, 40))
    spark = ph.sparkline_for(frame)
    assert spark["reason"] is None
    assert len(spark["values"]) == 40
    assert spark["values"][0] == pytest.approx(100.0)
    assert spark["values"][-1] == pytest.approx(120.0)
    assert spark["from"] <= spark["to"]


def test_concentration_hhi_and_effective_n() -> None:
    out = ph.concentration({"A": 50.0, "B": 50.0})
    assert out["hhi"]["value"] == pytest.approx(5000.0)
    assert out["effective_n"]["value"] == pytest.approx(2.0)
    # a short is measured by its size
    out2 = ph.concentration({"A": 100.0, "B": -100.0})
    assert out2["hhi"]["value"] == pytest.approx(5000.0)


def test_concentration_without_priced_rows_is_null() -> None:
    out = ph.concentration({})
    assert out["hhi"]["value"] is None and out["hhi"]["reason"]


def test_risk_block_beta_is_one_when_book_is_the_benchmark() -> None:
    rng = np.random.default_rng(7)
    closes = 100 * np.cumprod(1 + rng.normal(0.0005, 0.01, 300))
    frame = _frame(closes)
    risk = ph.risk_block(weights={"SPY": 1000.0}, gross_mv={"SPY": 1000.0},
                         frames={"SPY": frame}, benchmark=frame, as_of="2026-01-01T00:00:00+00:00")
    beta = risk["metrics"]["beta"]
    assert beta["value"] == pytest.approx(1.0, abs=1e-9)
    assert risk["metrics"]["sharpe"]["value"] is not None
    assert risk["metrics"]["max_drawdown"]["value"] <= 0
    assert risk["metrics"]["var_1d_95"]["value"] >= 0
    assert risk["coverage_pct"] == pytest.approx(100.0)
    assert risk["benchmark"] == "SPY"


def test_risk_block_without_history_reports_reasons_not_zeros() -> None:
    risk = ph.risk_block(weights={"AAPL": 500.0}, gross_mv={"AAPL": 500.0},
                         frames={}, benchmark=None, as_of="x")
    assert risk["coverage_pct"] == pytest.approx(0.0)
    for key in ("sharpe", "beta", "max_drawdown", "vol_30d", "var_1d_95"):
        assert risk["metrics"][key]["value"] is None, key
        assert risk["metrics"][key]["reason"], key
    # Concentration needs only the book, so it is still known.
    assert risk["metrics"]["hhi"]["value"] == pytest.approx(10000.0)


def test_risk_block_short_history_withholds_sharpe() -> None:
    frame = _frame(np.linspace(10, 11, 30))
    risk = ph.risk_block(weights={"X": 1.0}, gross_mv={"X": 1.0}, frames={"X": frame},
                         benchmark=None, as_of="x")
    assert risk["metrics"]["sharpe"]["value"] is None
    assert "60" in risk["metrics"]["sharpe"]["reason"]
    assert risk["metrics"]["beta"]["reason"]


def test_income_block_sums_trailing_dividends_times_shares() -> None:
    # 300 business days is ~14 months: index 5 is outside the trailing 12 months.
    frame = _frame(np.full(300, 50.0), dividends={295: 0.5, 290: 0.5, 5: 9.0})
    inc = ph.income_block(
        holdings={"KO": {"quantity": 10.0, "fx": 1.0, "cost_basis": 400.0, "market_value": 500.0}},
        frames={"KO": frame}, as_of="x",
    )
    assert inc["income_ttm"] == pytest.approx(10.0)
    assert inc["yield_on_cost_pct"] == pytest.approx(2.5)
    assert inc["yield_on_market_pct"] == pytest.approx(2.0)
    assert inc["missing_symbols"] == []


def test_income_block_missing_history_is_unknown() -> None:
    inc = ph.income_block(
        holdings={"ZZZ": {"quantity": 2.0, "fx": 1.0, "cost_basis": 10.0, "market_value": 12.0}},
        frames={}, as_of="x",
    )
    assert inc["income_ttm"] is None
    assert inc["yield_on_cost_pct"] is None
    assert inc["missing_symbols"] == ["ZZZ"]
    assert inc["reason"]


# --- fetch cache -------------------------------------------------------------

def test_fetch_histories_caches_and_reports_provider_failures() -> None:
    frame = _frame(np.linspace(1, 2, 50))
    yf = _FakeYF({"AAPL": frame})
    deps = FunctionDeps(yfinance=yf)
    aapl = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)
    nope = Instrument(symbol="NOPE", asset_class=AssetClass.EQUITY)
    frames, errors = asyncio.run(ph.fetch_histories(deps, [aapl, nope], timeout=2.0))
    assert "AAPL" in frames and "NOPE" not in frames
    assert "NOPE" in errors and errors["NOPE"]
    asyncio.run(ph.fetch_histories(deps, [aapl], timeout=2.0))
    assert [s for _, s in yf.calls].count("AAPL") == 1  # second call served from cache


def test_fetch_histories_without_adapter_gives_reason() -> None:
    frames, errors = asyncio.run(ph.fetch_histories(FunctionDeps(yfinance=None),
                                                    [Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)]))
    assert frames == {}
    assert "not configured" in errors["AAPL"]


# --- PORT integration -----------------------------------------------------------

def test_port_payload_carries_risk_sparkline_and_income(tmp_path: Path) -> None:
    today = datetime.now(timezone.utc).date()
    rng = np.random.default_rng(3)
    aapl = _frame(100 * np.cumprod(1 + rng.normal(0.0004, 0.012, 300)), dividends={295: 0.25})
    spy = _frame(100 * np.cumprod(1 + rng.normal(0.0003, 0.010, 300)))
    yf = _FakeYF({"AAPL": aapl, "SPY": spy}, quotes={"AAPL": 150.0})
    book = _book(tmp_path, _eq("AAPL", 10, 100.0))
    fn = PORTFunction(deps=FunctionDeps(yfinance=yf))
    result = _run(fn, _portfolio_override=book)
    assert result.data["positions"], "book must produce a row"
    row = result.data["positions"][0]
    assert row["spark_1y"]["values"] and len(row["spark_1y"]["values"]) <= ph.SPARK_POINTS
    assert row["spark_1y"]["to"] <= today.isoformat()
    risk = result.data["risk"]
    assert risk["metrics"]["sharpe"]["value"] is not None
    assert risk["metrics"]["hhi"]["value"] == pytest.approx(10000.0)
    assert risk["benchmark"] == "SPY"
    assert "yfinance" in result.sources
    income = result.data["income"]
    assert income["income_ttm"] == pytest.approx(10 * 0.25)
    assert income["yield_on_cost_pct"] is not None


def test_port_marks_missing_history_honestly(tmp_path: Path) -> None:
    yf = _FakeYF({}, quotes={"FOO": 20.0})  # quotes work, history does not
    book = _book(tmp_path, _eq("FOO", 5, 10.0))
    result = _run(PORTFunction(deps=FunctionDeps(yfinance=yf)), _portfolio_override=book)
    row = result.data["positions"][0]
    assert row["spark_1y"]["values"] is None
    assert row["spark_1y"]["reason"]
    risk = result.data["risk"]
    assert risk["coverage_pct"] == pytest.approx(0.0)
    assert risk["metrics"]["beta"]["value"] is None
    assert result.data["income"]["income_ttm"] is None
    assert any("price history unavailable" in w for w in result.warnings)


def test_port_is_registered_in_the_function_registry() -> None:
    # Unit tests that instantiate the class do not prove the app can route to it.
    assert FunctionRegistry.get("PORT") is not None


def test_history_timeout_produces_reason_not_exception(monkeypatch) -> None:
    async def _slow(*args, **kwargs):  # noqa: ANN002, ANN003
        await asyncio.sleep(5)

    monkeypatch.setattr(ph, "_fetch_one", _slow)
    frames, errors = asyncio.run(ph.fetch_histories(
        FunctionDeps(yfinance=object()),
        [Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)], timeout=0.2,
    ))
    assert frames == {}
    assert "AAPL" in errors and errors["AAPL"]
