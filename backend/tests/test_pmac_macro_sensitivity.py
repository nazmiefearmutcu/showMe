"""PMAC portfolio macro sensitivity (parity portfolio-macro-factor-sensitivity).

No network: the yfinance adapter and the FRED CSV fetch are replaced with in-memory fakes.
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
from showme.engine.functions.portfolio import pmac as pmac_mod  # noqa: E402
from showme.engine.portfolio.state import PortfolioPosition, PortfolioState  # noqa: E402
from showme.engine.services import portfolio_history as ph  # noqa: E402
from showme.manifest import REGISTRY, load_seeds  # noqa: E402


@pytest.fixture(scope="module", autouse=True)
def _seeds() -> None:
    load_seeds()


@pytest.fixture(autouse=True)
def _clear_history_cache():
    ph.clear_cache()
    yield
    ph.clear_cache()


def _daily_index(n: int) -> pd.DatetimeIndex:
    end = pd.Timestamp(datetime.now(timezone.utc).date()) - pd.Timedelta(days=3)
    # A weekend end date can yield one business day fewer: take the last n of a longer range.
    return pd.bdate_range(end=end, periods=n + 5)[-n:]


class _YF:
    def __init__(self, closes: dict[str, np.ndarray]) -> None:
        self.closes = closes

    async def fetch(self, request):  # noqa: ANN001
        assert request.kind == DataKind.OHLCV
        sym = request.instrument.symbol
        if sym not in self.closes:
            raise RuntimeError(f"no history for {sym}")
        idx = _daily_index(len(self.closes[sym]))
        return pd.DataFrame({"close": self.closes[sym]}, index=idx)


def _book(*positions: PortfolioPosition) -> PortfolioState:
    import tempfile

    book = PortfolioState(Path(tempfile.mkdtemp()) / "portfolio.json")
    book.positions = []
    for p in positions:
        book.add_position(p)
    book.cash = {}
    return book


def _pos(symbol: str, qty: float) -> PortfolioPosition:
    return PortfolioPosition(
        instrument=Instrument(symbol=symbol, asset_class=AssetClass.EQUITY, exchange="NASDAQ",
                              currency="USD", metadata={}),
        quantity=qty, avg_cost=1.0, currency="USD", account="main",
    )


def _fred_frame(values: np.ndarray, *, monthly: bool) -> pd.DataFrame:
    # End where the price series ends (three days ago), so every observation is in the past and the
    # overlap with the prices does not shrink as the calendar moves on.
    end = pd.Timestamp(datetime.now(timezone.utc).date()) - pd.Timedelta(days=3)
    if monthly:
        idx = pd.date_range(end=end.to_period("M").to_timestamp(), periods=len(values), freq="MS")
    else:
        # A weekend end date can yield one business day fewer: take the last n of a longer range.
        idx = pd.bdate_range(end=end, periods=len(values) + 5)[-len(values):]
    return pd.DataFrame({"value": values}, index=idx)


# --- regression maths -----------------------------------------------------------

def test_ols_recovers_a_known_slope_exactly() -> None:
    rng = np.random.default_rng(1)
    x = rng.normal(0, 1, 60)
    y = 0.5 + 2.0 * x
    res = pmac_mod.ols(x, y)
    assert res["coef"] == pytest.approx(2.0, abs=1e-9)
    assert res["r_squared"] == pytest.approx(1.0, abs=1e-9)
    assert res["n"] == 60


def test_ols_with_no_factor_variation_is_none_not_zero() -> None:
    res = pmac_mod.ols(np.ones(10), np.arange(10, dtype=float))
    assert res["coef"] is None
    assert res["t_stat"] is None


def test_regress_factor_flags_short_samples_as_indicative() -> None:
    idx = pd.date_range("2020-01-31", periods=12, freq="ME")
    sleeve = pd.Series(np.linspace(-0.02, 0.03, 12), index=idx)
    change = pd.Series(np.linspace(-1.0, 1.0, 12), index=idx)
    out = pmac_mod.regress_factor(sleeve, change)
    assert out["n"] == 12
    assert out["sample_warning"] and "indicative" in out["sample_warning"]


def test_factor_changes_use_percent_for_cpi_and_difference_otherwise() -> None:
    idx = pd.date_range("2020-01-01", periods=4, freq="MS")
    levels = pd.Series([100.0, 110.0, 99.0, 99.0], index=idx)
    pct = pmac_mod.factor_changes(levels, "pct_change")
    assert pct.iloc[0] == pytest.approx(10.0)
    diff = pmac_mod.factor_changes(levels, "diff")
    assert diff.iloc[0] == pytest.approx(10.0)


# --- handler ---------------------------------------------------------------------

def _run(fn, **params):
    return asyncio.run(fn.execute(**params))


def test_pmac_is_registered_and_has_a_manifest() -> None:
    assert FunctionRegistry.get("PMAC") is not None
    assert REGISTRY.get("PMAC") is not None


def test_empty_book_is_status_empty(monkeypatch) -> None:
    fn = pmac_mod.PMACFunction(deps=FunctionDeps(yfinance=_YF({})))
    res = _run(fn, _portfolio_override=_book())
    assert res.data["status"] == "empty"
    assert res.data["factors"] == []


def test_factor_rows_carry_values_and_sample_size(monkeypatch) -> None:
    rng = np.random.default_rng(11)
    n_days = 1400
    closes = 100 * np.cumprod(1 + rng.normal(0.0003, 0.01, n_days))
    yf = _YF({"AAA": closes})

    n_months = 70
    fred = {
        "CPIAUCSL": _fred_frame(np.cumsum(rng.normal(0.2, 0.1, n_months)) + 100, monthly=True),
        "UNRATE": _fred_frame(rng.normal(5.0, 0.3, n_months), monthly=True),
        "DGS10": _fred_frame(rng.normal(2.0, 0.2, n_days // 4), monthly=False),
        "BAMLH0A0HYM2": _fred_frame(rng.normal(4.0, 0.5, n_days // 4), monthly=False),
    }

    async def _fake_fred(series_id, *, client=None, timeout=8.0, lookback_days=None):  # noqa: ANN001
        return fred.get(series_id)

    monkeypatch.setattr(pmac_mod, "fetch_fred_csv_series", _fake_fred)
    fn = pmac_mod.PMACFunction(deps=FunctionDeps(yfinance=yf))
    res = _run(fn, _portfolio_override=_book(_pos("AAA", 10)))
    assert res.data["status"] == "ok"
    rows = {r["id"]: r for r in res.data["factors"]}
    assert set(rows) == {"cpi", "unemployment", "ust10y", "hy_spread"}
    assert rows["unemployment"]["coef"] is not None
    assert rows["unemployment"]["n"] > 10
    assert rows["unemployment"]["sample_warning"] is None or rows["unemployment"]["n"] < pmac_mod.MIN_MONTHS
    assert res.data["sleeve_coverage_pct"] == pytest.approx(100.0)
    assert "Historical association" in res.data["disclaimer"]


def test_missing_fred_series_is_a_reason_not_a_zero(monkeypatch) -> None:
    rng = np.random.default_rng(5)
    closes = 100 * np.cumprod(1 + rng.normal(0.0003, 0.01, 1400))
    yf = _YF({"AAA": closes})

    async def _no_fred(series_id, *, client=None, timeout=8.0, lookback_days=None):  # noqa: ANN001
        return None

    monkeypatch.setattr(pmac_mod, "fetch_fred_csv_series", _no_fred)
    fn = pmac_mod.PMACFunction(deps=FunctionDeps(yfinance=yf))
    res = _run(fn, _portfolio_override=_book(_pos("AAA", 3)))
    assert res.data["status"] == "insufficient"
    for row in res.data["factors"]:
        assert row["coef"] is None
        assert row["reason"]


def test_missing_price_history_is_reported(monkeypatch) -> None:
    async def _no_fred(series_id, *, client=None, timeout=8.0, lookback_days=None):  # noqa: ANN001
        return _fred_frame(np.arange(40, dtype=float), monthly=True)

    monkeypatch.setattr(pmac_mod, "fetch_fred_csv_series", _no_fred)
    fn = pmac_mod.PMACFunction(deps=FunctionDeps(yfinance=_YF({})))
    res = _run(fn, _portfolio_override=_book(_pos("NOPE", 1)))
    assert res.data["sleeve_coverage_pct"] == pytest.approx(0.0)
    assert res.data["status"] == "insufficient"
    assert all(r["reason"] for r in res.data["factors"])
