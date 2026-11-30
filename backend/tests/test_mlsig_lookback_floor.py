"""MLSIG lookback floor (wave 5 finish).

The routed and pane defaults send a one-year lookback, which gives about 230 labelled rows and an
input error with four walk-forward folds. The handler raises the lookback to MIN_LOOKBACK_DAYS and
says so in the warnings. A longer explicit lookback is left alone. No network: a fake provider.
"""

from __future__ import annotations

import asyncio
import sys
from datetime import datetime, timezone

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps
from showme.engine.functions.portfolio import mlsig


@pytest.fixture()
def no_ml_backends(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("lightgbm", "xgboost", "sklearn", "sklearn.ensemble"):
        monkeypatch.setitem(sys.modules, name, None)


def _ohlcv(n: int, seed: int = 9) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    close = 100.0 * np.exp(np.cumsum(rng.normal(0.0002, 0.011, n)))
    idx = pd.bdate_range(end=datetime.now(timezone.utc).date(), periods=n)
    return pd.DataFrame({"open": close, "high": close * 1.005, "low": close * 0.995, "close": close,
                         "volume": rng.integers(1_000, 5_000, n).astype(float)}, index=idx)


class _CapturingYfinance:
    def __init__(self, df: pd.DataFrame) -> None:
        self.df = df
        self.starts: list[datetime] = []

    async def fetch(self, request) -> pd.DataFrame:  # noqa: ANN001 - matches the provider call shape
        self.starts.append(request.start)
        return self.df


def _run(days: int | None, df: pd.DataFrame) -> tuple[dict, _CapturingYfinance]:
    provider = _CapturingYfinance(df)
    params: dict = {"symbol": "AAPL", "asset_class": "EQUITY", "live": True, "model_family": "ridge",
                    "label_horizon": 1}
    if days is not None:
        params["days"] = days
    out = asyncio.run(mlsig.MLSIGFunction(FunctionDeps(yfinance=provider)).execute(**params))
    return out.data, provider


def test_one_year_default_is_raised_to_the_floor_and_reported(no_ml_backends: None) -> None:
    data, provider = _run(365, _ohlcv(1300))
    assert mlsig.MIN_LOOKBACK_DAYS > 365
    assert data["lookback_days"] == mlsig.MIN_LOOKBACK_DAYS
    span = (datetime.now(timezone.utc) - provider.starts[0]).days
    assert span >= mlsig.MIN_LOOKBACK_DAYS - 2
    assert any("Lookback raised from 365" in w for w in data["warnings"])
    assert data["status"] == "ok", data.get("reason")


def test_longer_explicit_lookback_is_kept_without_a_warning(no_ml_backends: None) -> None:
    data, _ = _run(2000, _ohlcv(1300))
    assert data["lookback_days"] == 2000
    assert not any("Lookback raised" in w for w in data["warnings"])
