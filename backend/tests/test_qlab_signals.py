"""QLAB 'signals' mode: the ranked universe table with null scores for missing data.

The model is the MLSIG classifier (ml_signals.fit_predict). Bars come from QLAB's
RUNTIME hook, so nothing hits the network.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone

import numpy as np
import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.quant import qlab
from showme.engine.quantlab import signals
from showme.engine.services.ml_signals import fit_predict, make_features


def _ohlcv(seed: int, n: int = 320, end: str | None = None) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    last = pd.Timestamp(end) if end else pd.Timestamp("2025-06-30")
    idx = pd.date_range(end=last, periods=n, freq="D")
    close = 100 * np.exp(np.cumsum(rng.normal(0.0003, 0.012, n)))
    volume = rng.uniform(900, 1100, n)
    return pd.DataFrame(
        {"open": close, "high": close * 1.01, "low": close * 0.99, "close": close, "volume": volume},
        index=idx,
    )


@pytest.fixture(autouse=True)
def _reset_runtime():
    qlab.RUNTIME.ohlcv = None
    yield
    qlab.RUNTIME.ohlcv = None


def _run(**params):
    cls = FunctionRegistry.get("QLAB")
    return asyncio.run(cls().execute(**params)).data


# ---------- pure helpers ----------

def test_interval_seconds_reads_common_bar_sizes():
    assert signals.interval_seconds("1d") == 86400
    assert signals.interval_seconds("4h") == 4 * 3600
    assert signals.interval_seconds("15m") == 900
    assert signals.interval_seconds("1w") == 604800
    assert signals.interval_seconds("tick") is None


def test_fit_predict_exposes_a_bounded_latest_score():
    features = make_features(_ohlcv(seed=2), horizon=1)
    report = fit_predict(features)
    assert "latest_score" in report
    score = report["latest_score"]
    assert score is not None
    assert -1.0 <= score <= 1.0


def test_missing_bars_give_a_null_score_not_zero():
    row = signals.build_row("NOPE", None, horizon=1, interval="1d", load_state="provider_unavailable")
    assert row["score"] is None
    assert row["status"] == "provider_unavailable"
    assert row["stale"] is None
    assert row["links"][0]["code"] == "MLSIG"


def test_short_history_is_named_and_unscored():
    row = signals.build_row("SHORT", _ohlcv(seed=4, n=60), horizon=1, interval="1d")
    assert row["score"] is None
    assert row["status"] == "insufficient_history"


def test_scored_row_carries_hit_rate_interval_last_bar_and_freshness():
    now = datetime(2025, 6, 30, 12, tzinfo=timezone.utc)
    row = signals.build_row("AAA", _ohlcv(seed=7), horizon=1, interval="1d", now=now)
    assert row["status"] == "ok"
    assert -1.0 <= row["score"] <= 1.0
    assert row["oos_hit_rate"] is not None
    low, high = row["oos_hit_rate_ci95"]
    assert low <= row["oos_hit_rate"] <= high
    assert row["oos_scored"] > 0
    assert row["last_bar"].startswith("2025-06-30")
    assert row["stale"] is False


def test_stale_flag_is_set_when_the_last_bar_is_older_than_the_interval():
    now = datetime(2025, 7, 10, tzinfo=timezone.utc)
    row = signals.build_row("AAA", _ohlcv(seed=7), horizon=1, interval="1d", now=now)
    assert row["stale"] is True
    assert row["age_seconds"] > 86400


def test_rank_rows_sorts_by_score_and_leaves_unscored_rows_unranked():
    rows = [
        {"symbol": "A", "score": 0.1},
        {"symbol": "B", "score": None},
        {"symbol": "C", "score": 0.7},
    ]
    ranked = signals.rank_rows(rows)
    assert [r["symbol"] for r in ranked] == ["C", "A", "B"]
    assert [r["rank"] for r in ranked] == [1, 2, None]


# ---------- QLAB signals mode ----------

def test_signals_mode_ranks_the_universe_and_nulls_the_missing_symbol():
    async def _fetch(symbol, days, interval):
        if symbol == "GONE":
            return None
        return _ohlcv(seed=sum(map(ord, symbol)))

    qlab.RUNTIME.ohlcv = _fetch
    data = _run(mode="signals", universe="AAA,BBB,GONE", signal_horizon=1)
    assert data["mode"] == "signals"
    assert data["status"] == "ok"
    assert data["source"] == "yfinance"
    rows = data["rows"]
    assert [r["symbol"] for r in rows][-1] == "GONE"
    gone = rows[-1]
    assert gone["score"] is None
    assert gone["rank"] is None
    assert data["missing_symbols"] == ["GONE"]
    scored = [r for r in rows if r["score"] is not None]
    assert [r["rank"] for r in scored] == list(range(1, len(scored) + 1))
    assert scored == sorted(scored, key=lambda r: -r["score"])


def test_signals_mode_with_no_provider_is_empty_not_zero():
    async def _boom(symbol, days, interval):
        raise RuntimeError("down")

    qlab.RUNTIME.ohlcv = _boom
    data = _run(mode="signals", universe="AAA,BBB")
    assert data["status"] == "empty"
    assert all(r["score"] is None for r in data["rows"])
    assert data["scored"] == 0


def test_signals_mode_needs_a_universe():
    data = _run(mode="signals", universe="")
    assert data["status"] == "needs_input"


def test_signals_rows_link_to_mlsig_and_factor_ic():
    async def _fetch(symbol, days, interval):
        return _ohlcv(seed=sum(map(ord, symbol)))

    qlab.RUNTIME.ohlcv = _fetch
    data = _run(mode="signals", universe="AAA,BBB")
    links = data["rows"][0]["links"]
    codes = {(link["code"], link.get("mode")) for link in links}
    assert ("MLSIG", None) in codes
    assert ("QLAB", "factor") in codes
    assert all(link["symbol"] == data["rows"][0]["symbol"] for link in links)


# ---------- trading-day staleness and score provenance ----------

@pytest.mark.parametrize(
    ("now", "last_bar", "expected"),
    [
        (datetime(2025, 7, 5, 12, tzinfo=timezone.utc), datetime(2025, 7, 4, tzinfo=timezone.utc), False),  # Saturday, Friday bar
        (datetime(2025, 7, 7, 6, tzinfo=timezone.utc), datetime(2025, 7, 4, tzinfo=timezone.utc), False),  # Monday pre-open, Friday bar
        (datetime(2025, 7, 8, 9, tzinfo=timezone.utc), datetime(2025, 7, 7, tzinfo=timezone.utc), False),  # Tuesday, Monday bar still valid
        (datetime(2025, 7, 9, 9, tzinfo=timezone.utc), datetime(2025, 7, 7, tzinfo=timezone.utc), True),   # Wednesday, Tuesday bar missing
        (datetime(2025, 7, 6, 9, tzinfo=timezone.utc), datetime(2025, 7, 3, tzinfo=timezone.utc), True),   # Sunday, Thursday bar missing
    ],
)
def test_daily_staleness_counts_trading_days(now, last_bar, expected):
    assert signals.is_stale(last_bar, now, 86400) is expected


def test_staleness_is_unknown_without_a_bar_or_interval():
    now = datetime(2025, 7, 9, tzinfo=timezone.utc)
    assert signals.is_stale(None, now, 86400) is None
    assert signals.is_stale(now, now, None) is None


def test_scored_row_names_its_score_method():
    row = signals.build_row("AAA", _ohlcv(seed=7), horizon=1, interval="1d")
    if row["score"] is None:
        assert row["score_method"] is None
    else:
        # The model zoo picks one model on walk-forward folds; the score says which and how.
        assert isinstance(row["backend"], str) and row["backend"]
        assert "2 * P(up) - 1" in row["score_method"]
        assert row["backend"] in row["score_method"]


def test_without_tree_libraries_the_zoo_still_scores_within_bounds(monkeypatch):
    import sys

    # Hide the optional tree backends: the NumPy members of the zoo still run.
    for name in ("lightgbm", "xgboost", "sklearn", "sklearn.ensemble"):
        monkeypatch.setitem(sys.modules, name, None)
    features = make_features(_ohlcv(seed=3, n=400), horizon=1)
    report = fit_predict(features)
    assert report["backend"] and "lightgbm" not in report["backend"] and "xgboost" not in report["backend"]
    assert report["latest_score"] is not None
    assert -1.0 <= report["latest_score"] <= 1.0
    # The signed score is the selected model's probability of an up move, rescaled.
    assert report["latest_score"] == pytest.approx(2.0 * report["latest_prob_up"] - 1.0, abs=1e-5)
    assert report["scored_samples"] <= report["test_samples"]


def test_signals_mode_names_invalid_input_for_oversized_universe_or_horizon():
    too_many = ",".join(f"S{i:02d}" for i in range(16))
    data = _run(mode="signals", universe=too_many)
    assert data["status"] == "invalid_input"
    assert data["rows"] is None
    data = _run(mode="signals", universe="AAA", signal_horizon=500)
    assert data["status"] == "invalid_input"
    assert "signal_horizon" in data["reason"]


def test_factor_link_is_labelled_factor_ic_not_quant_lab():
    # The row link text is what the user clicks; it must name the factor IC view the mode opens.
    async def _fetch(symbol, days, interval):
        return _ohlcv(seed=sum(map(ord, symbol)))

    qlab.RUNTIME.ohlcv = _fetch
    data = _run(mode="signals", universe="AAA,BBB")
    labels = {(link["code"], link.get("mode")): link["label"] for link in data["rows"][0]["links"]}
    assert labels[("QLAB", "factor")] == "Factor IC"
    assert labels[("MLSIG", None)] == "Model detail"
