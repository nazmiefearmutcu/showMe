"""SURF pure maths: contracts, spreads, vol, VaR, beta, drawdown, PCA, stress and CSV import.

No network. Each helper keeps gaps as None and never turns a missing value into zero.
"""

from __future__ import annotations

import math
from datetime import date

import numpy as np
import pandas as pd
import pytest

from showme.engine.functions.misc import _surf_math as m


def _series(values, start="2026-01-01"):
    idx = pd.bdate_range(start, periods=len(values))
    return pd.Series(values, index=idx, dtype=float)


def test_contract_symbol_uses_month_code_and_exchange():
    assert m.contract_symbol("CL", "NYM", 2026, 12) == "CLZ26.NYM"
    assert m.contract_symbol("ZS", "CBT", 2027, 1) == "ZSF27.CBT"


def test_contract_symbol_rejects_bad_month():
    with pytest.raises(ValueError):
        m.contract_symbol("CL", "NYM", 2026, 13)


def test_contract_months_wrap_the_year():
    months = m.contract_months(date(2026, 11, 5), 3)
    assert [(y, mo) for y, mo, _ in months] == [(2026, 11), (2026, 12), (2027, 1)]
    assert months[0][2] == "Nov 26"


def test_forward_curve_marks_missing_contracts_and_structure():
    labels = ["Jan 27", "Feb 27", "Mar 27"]
    dates = ["2026-11-02", "2026-11-03"]
    closes = {
        "Jan 27": pd.Series([70.0, 71.0], index=pd.to_datetime(dates)),
        "Feb 27": pd.Series([71.5, 72.0], index=pd.to_datetime(dates)),
        "Mar 27": pd.Series(dtype=float),
    }
    out = m.forward_curve(closes, labels, dates)
    assert out["missing_contracts"] == ["Mar 27"]
    assert out["surface"]["z"][1][2] is None  # missing contract is a gap
    assert out["structure"] == "contango"
    assert out["front_spread"] == pytest.approx(1.0)


def test_forward_curve_backwardation_when_second_is_lower():
    labels = ["A", "B"]
    dates = ["2026-11-02"]
    closes = {
        "A": pd.Series([80.0], index=pd.to_datetime(dates)),
        "B": pd.Series([78.0], index=pd.to_datetime(dates)),
    }
    out = m.forward_curve(closes, labels, dates)
    assert out["structure"] == "backwardation"


def test_oas_grid_converts_percent_to_bp_and_keeps_gaps():
    raw = {"AAA": {"2026-01-02": 0.8, "2026-01-05": 0.85}, "BBB": {"2026-01-02": 1.2}}
    out = m.oas_grid(raw, ["AAA", "BBB", "CCC"])
    assert out["x_labels"] == ["2026-01-02", "2026-01-05"]
    assert out["z"][0] == [pytest.approx(80.0), pytest.approx(85.0)]
    assert out["z"][1] == [pytest.approx(120.0), None]
    assert out["z"][2] == [None, None]  # no CCC data: empty row, not zeros


def test_crack_321_uses_only_days_with_all_three_legs():
    rb = {"2026-01-02": 2.0, "2026-01-05": 2.1}
    ho = {"2026-01-02": 2.2}
    cl = {"2026-01-02": 70.0, "2026-01-05": 71.0}
    out = m.crack_321(rb, ho, cl)
    assert list(out) == ["2026-01-02"]
    expected = (2 * 2.0 * 42 + 1 * 2.2 * 42) / 3 - 70.0
    assert out["2026-01-02"] == pytest.approx(expected)


def test_crush_board_formula_and_alignment():
    out = m.crush_board({"2026-01-02": 1200.0}, {"2026-01-02": 350.0}, {"2026-01-02": 50.0})
    assert out["2026-01-02"] == pytest.approx(0.022 * 350 + 0.11 * 50 - 12.0)


def test_rolling_mean_is_none_until_window_fills():
    out = m.rolling_mean({"d1": 1.0, "d2": 3.0, "d3": 5.0}, 2)
    assert out == {"d1": None, "d2": pytest.approx(2.0), "d3": pytest.approx(4.0)}


def test_realised_vol_matches_sample_std_and_needs_full_window():
    rng = np.random.default_rng(7)
    prices = _series(100 * np.exp(np.cumsum(rng.normal(0, 0.01, 120))))
    out = m.realised_vol_grid(prices, [21], last_n=120)
    row = out["surface"]["z"][0]
    assert row[0] is None and row[20] is None  # not enough returns yet: gaps
    assert row[21] is not None and row[21] > 0
    logret = np.log(prices).diff().dropna()
    expected = logret.iloc[:21].std(ddof=1) * math.sqrt(252) * 100
    assert row[21] == pytest.approx(expected, rel=1e-9)


def test_implied_rate_is_hundred_minus_price_and_none_for_gaps():
    assert m.implied_rate(95.5) == pytest.approx(4.5)
    assert m.implied_rate(None) is None
    assert m.implied_rate(float("nan")) is None


def test_asof_value_respects_max_age():
    series = {"2026-01-02": 4.0}
    assert m.asof_value(series, "2026-01-20", 45) == pytest.approx(4.0)
    assert m.asof_value(series, "2026-03-20", 45) is None
    assert m.asof_value(series, "2025-12-01", 45) is None


def test_cip_forward_points_positive_when_quote_rate_is_higher():
    out = m.cip_forward_points(1.10, base_rate_pct=3.0, quote_rate_pct=5.0, tenor_days=91, pip=1e-4)
    assert out["forward"] > 1.10
    assert out["points"] > 0
    expected_fwd = 1.10 * (1 + 0.05 * 91 / 360) / (1 + 0.03 * 91 / 360)
    assert out["forward"] == pytest.approx(expected_fwd)


def test_historical_var_grid_gaps_when_sample_is_short():
    rng = np.random.default_rng(1)
    rets = _series(rng.normal(0, 0.01, 300))
    grid = m.historical_var_grid(rets, [0.95], [1, 5, 10, 20])
    assert all(v is not None and v > 0 for v in grid["z"][0])
    short = m.historical_var_grid(rets.iloc[:30], [0.95], [1, 5])
    assert short["z"][0] == [None, None]


def test_parametric_var_matches_normal_formula():
    rng = np.random.default_rng(2)
    rets = _series(rng.normal(0.0, 0.01, 500))
    grid = m.parametric_var_grid(rets, [0.99], [1, 10])
    sigma = rets.std(ddof=1)
    mu = rets.mean()
    from statistics import NormalDist

    z = NormalDist().inv_cdf(0.99)
    assert grid["z"][0][0] == pytest.approx((sigma * z - mu) * 100)
    assert grid["z"][0][1] == pytest.approx((sigma * math.sqrt(10) * z - mu * 10) * 100)


def test_rolling_beta_recovers_known_beta():
    rng = np.random.default_rng(3)
    bench = _series(rng.normal(0, 0.01, 400))
    asset = bench * 1.5 + pd.Series(rng.normal(0, 0.0005, 400), index=bench.index)
    grid = m.rolling_beta_grid(asset, bench, [63], last_n=50)
    last = grid["surface"]["z"][0][-1]
    assert last == pytest.approx(1.5, abs=0.1)
    assert grid["surface"]["x_labels"][-1] == bench.index[-1].date().isoformat()


def test_rolling_drawdown_is_worst_fall_inside_window():
    prices = _series([100.0, 120.0, 90.0, 95.0, 130.0])
    dd = m.rolling_drawdown(prices, 3)
    # window ending at index 2 (90): peak 120 -> 90 = -25%
    assert dd.iloc[0] == pytest.approx(90 / 120 - 1)
    assert dd.iloc[-1] == pytest.approx(0.0)  # window ending at 130 has no fall after its peak
    assert (dd <= 0).all()


def test_rolling_drawdown_grid_reports_worst_per_window():
    prices = _series(list(np.linspace(100, 50, 80)))
    out = m.rolling_drawdown_grid(prices, [21], last_n=30)
    assert out["worst"]["21D"] < 0
    assert len(out["surface"]["x_labels"]) == 30


def test_pca_explained_sums_to_one_and_first_component_dominates_correlated_assets():
    rng = np.random.default_rng(4)
    base = rng.normal(0, 0.01, 300)
    frame = pd.DataFrame({
        "A": base + rng.normal(0, 0.001, 300),
        "B": base + rng.normal(0, 0.001, 300),
        "C": base * 0.9 + rng.normal(0, 0.001, 300),
    })
    out = m.pca_decomposition(frame)
    assert out["status"] == "ok"
    assert sum(out["explained"]) == pytest.approx(1.0)
    assert out["explained"][0] > 0.9
    assert out["cumulative"][-1] == pytest.approx(1.0)
    assert len(out["loadings"]) == 3


def test_pca_insufficient_data_is_reported():
    out = m.pca_decomposition(pd.DataFrame({"A": [0.1, 0.2]}))
    assert out["status"] == "insufficient_data"


def test_stress_pnl_gap_for_position_without_beta():
    out = m.stress_pnl({"SPY": 1000.0, "XYZ": 500.0}, {"SPY": 1.0, "XYZ": None}, {"Down 10%": -0.10})
    assert out["surface"]["z"][0] == [pytest.approx(-100.0), None]
    assert out["totals"]["Down 10%"] == pytest.approx(-100.0)


def test_stress_pnl_total_is_none_when_nothing_priced():
    out = m.stress_pnl({"XYZ": 500.0}, {"XYZ": None}, {"Down 10%": -0.10})
    assert out["totals"]["Down 10%"] is None


CSV_OK = "strike,dte,iv\n100,30,0.20\n110,30,0.22\n100,60,0.25\n"


def test_csv_import_builds_grid_with_gap_for_missing_pair():
    out = m.parse_surface_csv(CSV_OK)
    assert out["status"] == "ok"
    surface = out["surface"]
    assert surface["x_labels"] == ["100", "110"]
    assert surface["y_labels"] == ["30", "60"]
    assert surface["z"][0] == [pytest.approx(0.20), pytest.approx(0.22)]
    assert surface["z"][1] == [pytest.approx(0.25), None]


def test_csv_import_accepts_semicolon_and_tab_delimiters():
    semi = m.parse_surface_csv("strike;dte;iv\n100;30;0.20\n")
    assert semi["status"] == "ok" and semi["rows"] == 1
    tab = m.parse_surface_csv("strike\tdte\tiv\n100\t30\t0.2\n")
    assert tab["status"] == "ok" and tab["rows"] == 1


def test_csv_import_reports_line_numbers_for_bad_rows():
    out = m.parse_surface_csv("strike,dte,iv\n100,30,abc\n,30,0.1\n100,30,0.2\n100,30,0.3\n")
    lines = [e["line"] for e in out["errors"]]
    assert lines == [2, 3, 5]
    assert out["rows"] == 1
    assert out["surface"]["z"][0][0] == pytest.approx(0.2)


def test_csv_import_missing_column_is_input_error_naming_it():
    out = m.parse_surface_csv("strike,iv\n100,0.2\n")
    assert out["status"] == "input_error"
    assert "Missing column(s): y" in out["errors"][0]["message"]


def test_csv_import_empty_is_input_error():
    assert m.parse_surface_csv("   \n")["status"] == "input_error"


def test_grid_cell_count_counts_gaps():
    surface = m.grid(["a", "b"], ["r"], {"r": {"a": 1.0, "b": None}})
    assert m.cell_count(surface) == (1, 2)


def test_csv_with_utf8_bom_header_is_still_validated():
    # Excel's UTF-8 export prefixes the first header with a byte-order mark.
    text = "﻿strike,dte,iv\n100,30,0.20\n110,30,0.22\n"
    parsed = m.parse_surface_csv(text)
    assert parsed["status"] == "ok"
    assert parsed["surface"]["x_labels"] == ["100", "110"]
    assert parsed["errors"] == []
