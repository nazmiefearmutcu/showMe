"""SURFCMP: BETA horizon-by-end-date grid on the same benchmark as the headline beta."""
from __future__ import annotations

import numpy as np
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.equity import beta as beta_mod
from showme.manifest import load_seeds
from tests.test_beta_honesty import _RecordingYF, _execute, _simple_returns


def test_beta_is_registered_for_the_app_catalog():
    load_seeds()
    assert FunctionRegistry.get("BETA") is not None


def test_beta_grid_has_one_row_per_horizon_and_month_spaced_dates():
    res = _execute(_RecordingYF())
    grid = res.data["beta_grid"]
    assert grid["horizon_labels"] == ["1M", "3M", "6M", "1Y"]
    assert len(grid["values"]) == 4
    assert all(len(row) == len(grid["dates"]) for row in grid["values"])
    assert grid["step_days"] == 21
    assert len(grid["dates"]) <= 24


def test_beta_grid_cell_matches_a_direct_regression_on_the_trailing_window():
    yf = _RecordingYF()
    res = _execute(yf)
    grid = res.data["beta_grid"]
    target = _simple_returns(yf.target)
    bench = _simple_returns(yf.bench)
    # The last column is the end of the sample; 63 days ending there.
    end = len(target)
    t, b = target[end - 63:end], bench[end - 63:end]
    expected = float(np.cov(t, b, ddof=1)[0, 1] / np.var(b, ddof=1))
    assert grid["values"][1][-1] == pytest.approx(expected, rel=1e-6)


def test_beta_grid_short_history_leaves_long_horizon_as_gap_not_zero():
    t = np.linspace(0.0, 1.0, 130)
    b = np.sin(t * 9.0)
    joined = beta_mod.pd.DataFrame({"t": t, "b": b})
    grid = beta_mod._beta_horizon_grid(joined)
    assert grid["values"][3] == [None] * len(grid["dates"])  # 1Y needs 252 obs
    assert grid["values"][0][-1] is not None
    assert all(v != 0.0 for v in grid["values"][0] if v is not None)


def test_beta_grid_zero_variance_benchmark_is_a_gap():
    joined = beta_mod.pd.DataFrame({"t": np.arange(300.0), "b": np.ones(300)})
    grid = beta_mod._beta_horizon_grid(joined)
    assert all(v is None for row in grid["values"] for v in row)


def test_beta_grid_states_its_as_of_date_from_the_last_joined_bar():
    res = _execute(_RecordingYF())
    grid = res.data["beta_grid"]
    assert isinstance(grid["as_of"], str) and grid["as_of"]
    assert grid["as_of"] >= grid["dates"][-1]
