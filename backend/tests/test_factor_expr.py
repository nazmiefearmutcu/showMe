"""Factor expression language: parser safety, grammar errors and hand-computed evaluation.

The panels are tiny and built by hand so every expected value can be checked
with arithmetic in the comment next to it. No network, no adapters.
"""

from __future__ import annotations

import math
import re

import numpy as np
import pandas as pd
import pytest

from showme.engine.services import factor_expr as fx


def _panel(rows: list[list[float]]) -> pd.DataFrame:
    dates = pd.bdate_range("2026-01-05", periods=len(rows))
    return pd.DataFrame(rows, index=dates, columns=["A", "B", "C"], dtype=float)


CLOSE = _panel([
    [10.0, 20.0, 30.0],
    [11.0, 19.0, 33.0],
    [12.0, 18.0, 36.0],
    [13.0, 21.0, 39.0],
    [14.0, 22.0, 42.0],
])
FIELDS = {
    "close": CLOSE,
    "open": CLOSE * 2.0,
    "returns": CLOSE.pct_change(fill_method=None),
}


def _eval(text: str) -> pd.DataFrame:
    return fx.evaluate_text(text, FIELDS)


# ---------------------------------------------------------------- valid grammar


@pytest.mark.parametrize(
    "text",
    [
        "close",
        "-close",
        "close * 2 + open / 4",
        "(close - open) / (close + open)",
        "rank(close)",
        "zscore(returns)",
        "delay(close, 3)",
        "delta(close, 1)",
        "ts_mean(close, 5) / ts_std(close, 20)",
        "ts_max(close, 2)",
        "ts_rank(returns, 10)",
        "corr(close, open, 20)",
        "log(close) + abs(delta(close, 2)) * sign(returns)",
        "  -delta( close ,5)/ts_std(returns,20) ",
    ],
)
def test_valid_expressions_parse(text):
    node = fx.parse(text)
    assert node is not None


def test_referenced_fields_lists_only_data_fields():
    node = fx.parse("corr(close, open, 20) + delay(returns, 1) * 2")
    assert fx.referenced_fields(node) == {"close", "open", "returns"}


# ------------------------------------------------------------ invalid grammar


@pytest.mark.parametrize(
    "text, fragment",
    [
        ("", "empty"),
        ("   ", "empty"),
        ("close +", "ends too early"),
        ("(close", "expected ')'"),
        ("close)", "unexpected ')'"),
        ("close;", "unexpected character ';'"),
        ("'abc'", "unexpected character"),
        ("close[0]", "unexpected character '['"),
        ("close.shift(1)", "attribute access"),
        ("os.system('x')", "attribute access"),
        ("__import__(close)", "unknown function '__import__'"),
        ("exec(close)", "unknown function 'exec'"),
        ("eval(close)", "unknown function 'eval'"),
        ("open(close)", "open is a field, not a function"),
        ("__import__('os')", "unexpected character"),  # string literals never reach the parser
        ("price", "unknown name 'price'"),
        ("rank", "rank is a function"),
        ("rank()", "takes 1 argument"),
        ("corr(close, open)", "takes 3 argument"),
        ("ts_mean(close, 0)", "from 1 to 252"),
        ("ts_mean(close, 300)", "from 1 to 252"),
        ("ts_mean(close, close)", "whole-number literal"),
        ("ts_mean(close, 2.5)", "whole-number literal"),
        ("ts_std(close, 1)", "from 2 to 252"),
        ("close @ open", "unexpected character '@'"),
        ("1e5 * close", "unexpected 'e5'"),
    ],
)
def test_invalid_expressions_are_rejected_with_a_reason(text, fragment):
    with pytest.raises(fx.FactorExprError, match=re.escape(fragment)):
        fx.parse(text)


def test_expression_length_is_capped():
    with pytest.raises(fx.FactorExprError, match="longer than"):
        fx.parse("close + " * 60 + "close")


def test_expression_size_is_capped():
    # 45 literals joined by + is 89 nodes (over 80) and 177 characters (under the length cap).
    text = " + ".join(["1"] * 45)
    with pytest.raises(fx.FactorExprError, match="more than"):
        fx.parse(text)


def test_non_text_is_rejected():
    with pytest.raises(fx.FactorExprError):
        fx.parse(None)  # type: ignore[arg-type]


def test_grammar_summary_lists_fields_and_functions():
    summary = fx.grammar_summary()
    assert "close" in summary["fields"] and "returns" in summary["fields"]
    assert summary["functions"]["corr"] == 3
    assert summary["functions"]["rank"] == 1


# -------------------------------------------------------- evaluation: values


def test_arithmetic_is_element_wise_with_precedence():
    # close + 2 * 3 = close + 6
    out = _eval("close + 2 * 3")
    assert out.loc[out.index[0], "A"] == pytest.approx(16.0)
    # -close * 2 = -20 for A on day 0
    out2 = _eval("-close * 2")
    assert out2.iloc[0]["A"] == pytest.approx(-20.0)


def test_delta_and_delay_hand_values():
    # delta(close,1) on day 1 for B = 19 - 20 = -1; day 0 has no prior day -> gap
    out = _eval("delta(close, 1)")
    assert math.isnan(out.iloc[0]["B"])
    assert out.iloc[1]["B"] == pytest.approx(-1.0)
    # delay(close,2) on day 2 for A is day 0's close, 10
    assert _eval("delay(close, 2)").iloc[2]["A"] == pytest.approx(10.0)


def test_rank_is_cross_sectional_percentile_per_date():
    # Day 0 closes are 10, 20, 30: percentile ranks 1/3, 2/3, 1.
    out = _eval("rank(close)").iloc[0]
    assert out["A"] == pytest.approx(1 / 3)
    assert out["B"] == pytest.approx(2 / 3)
    assert out["C"] == pytest.approx(1.0)


def test_zscore_is_population_standardised_per_date():
    # Day 0: mean 20, population sd sqrt(200/3); A -> -10 / sqrt(200/3)
    out = _eval("zscore(close)").iloc[0]
    expected = -10.0 / math.sqrt(200.0 / 3.0)
    assert out["A"] == pytest.approx(expected)
    assert out["B"] == pytest.approx(0.0, abs=1e-12)
    assert out["C"] == pytest.approx(-expected)


def test_trailing_means_and_extremes_need_full_windows():
    mean2 = _eval("ts_mean(close, 2)")
    # A over days 0..1: (10 + 11) / 2
    assert mean2.iloc[1]["A"] == pytest.approx(10.5)
    assert math.isnan(mean2.iloc[0]["A"])  # window not full yet is a gap
    assert _eval("ts_max(close, 3)").iloc[2]["A"] == pytest.approx(12.0)
    assert _eval("ts_min(close, 3)").iloc[2]["A"] == pytest.approx(10.0)


def test_ts_std_is_sample_standard_deviation():
    # A over days 0..1 is [10, 11]; sample sd = sqrt(0.5)
    assert _eval("ts_std(close, 2)").iloc[1]["A"] == pytest.approx(math.sqrt(0.5))


def test_ts_rank_is_share_of_window_at_or_below_latest():
    # B over days 0..2 is [20, 19, 18]; latest 18 is the smallest: 1/3
    out = _eval("ts_rank(close, 3)")
    assert out.iloc[2]["B"] == pytest.approx(1 / 3)
    # B over days 1..3 is [19, 18, 21]; latest 21 is the largest: 1
    assert out.iloc[3]["B"] == pytest.approx(1.0)


def test_corr_of_a_series_with_its_double_is_one():
    out = _eval("corr(close, open, 3)")
    assert out.iloc[2]["A"] == pytest.approx(1.0)
    assert out.iloc[4]["C"] == pytest.approx(1.0)
    assert math.isnan(out.iloc[1]["A"])


def test_log_abs_and_sign_hand_values():
    assert _eval("log(close)").iloc[0]["A"] == pytest.approx(math.log(10.0))
    # sign(delta(close,1)) for B on day 1 is -1 (19 < 20)
    assert _eval("sign(delta(close, 1))").iloc[1]["B"] == pytest.approx(-1.0)
    assert _eval("abs(delta(close, 1))").iloc[1]["B"] == pytest.approx(1.0)


def test_returns_field_is_daily_change_and_gap_on_first_day():
    out = _eval("returns")
    assert math.isnan(out.iloc[0]["A"])
    assert out.iloc[1]["A"] == pytest.approx(11.0 / 10.0 - 1.0)


def test_division_by_zero_is_a_gap_not_inf():
    out = _eval("close / (close - close)")
    assert out.isna().all().all()


def test_division_by_zero_is_a_gap_on_a_panel():
    # Dividing a series by a constant zero is a gap, never inf and never a fabricated number.
    assert _eval("close / 0").isna().all().all()


def test_constant_division_by_zero_is_an_error():
    with pytest.raises(fx.FactorExprError, match="constant zero"):
        fx.evaluate(fx.parse("2 / 0"), FIELDS)


def test_constant_only_expression_is_an_error():
    with pytest.raises(fx.FactorExprError, match="must depend on the price data"):
        _eval("2 + 3 * 4")


def test_function_on_constant_is_an_error():
    with pytest.raises(fx.FactorExprError, match="not a constant"):
        _eval("rank(3)")


def test_missing_field_is_named_not_zeroed():
    with pytest.raises(fx.FactorExprError, match="'volume' has no data"):
        _eval("volume / close")


def test_momentum_expression_matches_the_fact_definition():
    # Built-in momentum_12_1 is shift(21) / shift(252) - 1; the same text on a longer panel must match.
    rng = np.random.default_rng(11)
    dates = pd.bdate_range("2024-01-01", periods=400)
    close = pd.DataFrame(
        100 * np.exp(np.cumsum(0.01 * rng.normal(size=(400, 4)), axis=0)),
        index=dates,
        columns=list("WXYZ"),
    )
    expr = fx.evaluate_text("delay(close, 21) / delay(close, 252) - 1", {"close": close})
    expected = close.shift(21) / close.shift(252) - 1.0
    pd.testing.assert_frame_equal(expr, expected, check_names=False)
