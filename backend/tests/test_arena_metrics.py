"""Alpha Arena metric definitions: null for small samples, never zero."""
from __future__ import annotations

import math

import pytest

from showme.engine.functions.quant import arena_metrics as m


def test_return_is_null_without_equity_and_uses_start_capital():
    assert m.total_return_pct(10_000, None) is None
    assert m.total_return_pct(10_000, 11_000) == pytest.approx(10.0)
    assert m.total_return_pct(0, 11_000) is None


def test_max_drawdown_is_peak_to_trough_and_non_positive():
    assert m.max_drawdown_pct([100, 120, 90, 110]) == pytest.approx(-25.0)
    assert m.max_drawdown_pct([100, 101, 102]) == 0.0
    assert m.max_drawdown_pct([]) is None


def test_sharpe_requires_ten_returns_and_reports_the_count():
    equities = [100 + i * 0.1 + (0.5 if i % 2 else -0.5) for i in range(6)]
    value, n = m.sharpe_ratio(equities, round_seconds=900)
    assert value is None
    assert n == 5


def test_sharpe_annualises_by_round_length():
    equities = [100.0]
    for i in range(1, 15):
        equities.append(equities[-1] * (1.01 if i % 3 else 0.995))
    value, n = m.sharpe_ratio(equities, round_seconds=3600)
    assert n == 14
    rets = m.round_returns(equities)
    mean = sum(rets) / len(rets)
    sd = math.sqrt(sum((r - mean) ** 2 for r in rets) / (len(rets) - 1))
    expected = mean / sd * math.sqrt(365 * 24)
    assert value == pytest.approx(expected)


def test_sharpe_is_null_for_flat_equity():
    value, n = m.sharpe_ratio([100.0] * 20, round_seconds=900)
    assert value is None
    assert n == 19


def test_win_rate_is_null_without_closing_fills():
    assert m.win_rate_pct([]) == (None, 0)
    assert m.win_rate_pct([5.0, -1.0, 2.0, -3.0]) == (50.0, 4)


def test_turnover_divides_by_starting_capital():
    assert m.turnover_ratio(25_000, 10_000) == pytest.approx(2.5)
    assert m.turnover_ratio(1.0, 0) is None


def test_definitions_cover_every_leaderboard_metric():
    for key in ("equity", "return_pct", "max_drawdown_pct", "sharpe", "turnover", "win_rate_pct", "unrealised_pnl", "fees_paid", "tokens"):
        assert m.METRIC_DEFINITIONS[key]
