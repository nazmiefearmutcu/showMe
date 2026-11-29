"""Documented factor library for QLAB: named expressions with a description and a citation.

Every expression is written in the factor_expr whitelist (fields open, high, low,
close, volume; functions ts_mean, ts_std, delay, delta, ts_max, ts_min, ts_corr,
rank, zscore, abs, log, sign) and is validated by a test, so the library can never
drift outside the parser. The citation names the published study the factor
family comes from; the factor itself is a transparent formula, not a copy of any
vendor model.
"""

from __future__ import annotations

from typing import Any

FACTOR_LIBRARY_ENTRIES: tuple[dict[str, str], ...] = (
    {
        "name": "mom_12_1",
        "family": "momentum",
        "expression": "delay(close, 21) / delay(close, 250) - 1",
        "description": "About twelve-month return (250 bars) skipping the most recent month (12-1 momentum).",
        "citation": "Jegadeesh and Titman (1993), Returns to Buying Winners and Selling Losers, Journal of Finance.",
    },
    {
        "name": "mom_20",
        "family": "momentum",
        "expression": "close / delay(close, 20) - 1",
        "description": "One-month price momentum over 20 bars.",
        "citation": "Jegadeesh and Titman (1993), Journal of Finance.",
    },
    {
        "name": "mom_60",
        "family": "momentum",
        "expression": "close / delay(close, 60) - 1",
        "description": "Three-month price momentum over 60 bars.",
        "citation": "Jegadeesh and Titman (1993), Journal of Finance.",
    },
    {
        "name": "rank_mom_20",
        "family": "momentum",
        "expression": "rank(close / delay(close, 20))",
        "description": "Cross-sectional percentile rank of 20-bar gross return.",
        "citation": "Jegadeesh and Titman (1993), Journal of Finance.",
    },
    {
        "name": "tsmom_sign_5",
        "family": "trend",
        "expression": "sign(close - delay(close, 5))",
        "description": "Sign of the 5-bar change: a time-series momentum indicator.",
        "citation": "Moskowitz, Ooi and Pedersen (2012), Time Series Momentum, Journal of Financial Economics.",
    },
    {
        "name": "dist_52w_high",
        "family": "anchoring",
        "expression": "close / ts_max(high, 250) - 1",
        "description": "Distance from the 250-bar high; near zero means close to a 52-week high.",
        "citation": "George and Hwang (2004), The 52-Week High and Momentum Investing, Journal of Finance.",
    },
    {
        "name": "rev_5",
        "family": "reversal",
        "expression": "-(close / delay(close, 5) - 1)",
        "description": "Negated 5-bar return: short-term reversal.",
        "citation": "Jegadeesh (1990), Evidence of Predictable Behavior of Security Returns, Journal of Finance.",
    },
    {
        "name": "rev_zscore_20",
        "family": "reversal",
        "expression": "-zscore(close / delay(close, 20) - 1)",
        "description": "Cross-sectionally standardised, negated 20-bar return.",
        "citation": "Jegadeesh (1990), Journal of Finance.",
    },
    {
        "name": "ma_gap_20",
        "family": "trend",
        "expression": "close / ts_mean(close, 20) - 1",
        "description": "Price deviation from its 20-bar moving average.",
        "citation": "Brock, Lakonishok and LeBaron (1992), Simple Technical Trading Rules and the Stochastic Properties of Stock Returns, Journal of Finance.",
    },
    {
        "name": "ma_gap_60",
        "family": "trend",
        "expression": "close / ts_mean(close, 60) - 1",
        "description": "Price deviation from its 60-bar moving average.",
        "citation": "Brock, Lakonishok and LeBaron (1992), Journal of Finance.",
    },
    {
        "name": "low_vol_20",
        "family": "volatility",
        "expression": "-ts_std(close / delay(close, 1) - 1, 20)",
        "description": "Negated 20-bar daily-return volatility: prefers calm names (low-volatility anomaly).",
        "citation": "Ang, Hodrick, Xing and Zhang (2006), The Cross-Section of Volatility and Expected Returns, Journal of Finance.",
    },
    {
        "name": "low_range_20",
        "family": "volatility",
        "expression": "-(ts_max(high, 20) - ts_min(low, 20)) / close",
        "description": "Negated 20-bar high-low range relative to price.",
        "citation": "Parkinson (1980), The Extreme Value Method for Estimating the Variance of the Rate of Return, Journal of Business.",
    },
    {
        "name": "hl_log_range",
        "family": "volatility",
        "expression": "log(high / low)",
        "description": "Single-bar log high-low range, a range-based volatility proxy.",
        "citation": "Parkinson (1980), Journal of Business.",
    },
    {
        "name": "range_position_20",
        "family": "oscillator",
        "expression": "(close - ts_min(low, 20)) / (ts_max(high, 20) - ts_min(low, 20))",
        "description": "Where the close sits inside its 20-bar range, from 0 (low) to 1 (high).",
        "citation": "Achelis (2001), Technical Analysis from A to Z, McGraw-Hill (stochastic oscillator %K).",
    },
    {
        "name": "volume_ratio_10",
        "family": "volume",
        "expression": "volume / ts_mean(volume, 10)",
        "description": "Today's volume relative to its 10-bar average (abnormal volume).",
        "citation": "Lee and Swaminathan (2000), Price Momentum and Trading Volume, Journal of Finance.",
    },
    {
        "name": "volume_trend_5_20",
        "family": "volume",
        "expression": "ts_mean(volume, 5) / ts_mean(volume, 20)",
        "description": "Five-bar against twenty-bar average volume: a rising-activity indicator.",
        "citation": "Lee and Swaminathan (2000), Journal of Finance.",
    },
    {
        "name": "pv_corr_20",
        "family": "volume",
        "expression": "-ts_corr(close, volume, 20)",
        "description": "Negated 20-bar correlation between price and volume.",
        "citation": "Campbell, Grossman and Wang (1993), Trading Volume and Serial Correlation in Stock Returns, Quarterly Journal of Economics.",
    },
    {
        "name": "dvol_corr_10",
        "family": "volume",
        "expression": "ts_corr(delta(close, 1), delta(volume, 1), 10)",
        "description": "10-bar correlation between daily price changes and volume changes.",
        "citation": "Campbell, Grossman and Wang (1993), Quarterly Journal of Economics.",
    },
    {
        "name": "attention_abs_ret_20",
        "family": "attention",
        "expression": "ts_mean(abs(close / delay(close, 1) - 1), 20)",
        "description": "Mean absolute daily return over 20 bars, a proxy for attention-driven trading.",
        "citation": "Barber and Odean (2008), All That Glitters: The Effect of Attention and News on the Buying Behavior of Individual and Institutional Investors, Review of Financial Studies.",
    },
    {
        "name": "overnight_gap",
        "family": "overnight",
        "expression": "open / delay(close, 1) - 1",
        "description": "Overnight gap from the previous close to today's open.",
        "citation": "Berkman, Koch, Tuttle and Zhang (2012), Paying Attention: Overnight Returns and the Hidden Cost of Buying at the Open, Journal of Financial and Quantitative Analysis.",
    },
    {
        "name": "log_price_level",
        "family": "size",
        "expression": "zscore(log(close))",
        "description": "Cross-sectional z-score of log price, a crude low-price (size-like) proxy.",
        "citation": "Banz (1981), The Relationship between Return and Market Value of Common Stocks, Journal of Financial Economics.",
    },
)


def library_entries() -> list[dict[str, Any]]:
    """A fresh list of library entries (copies, so callers cannot mutate the catalogue)."""
    return [dict(entry) for entry in FACTOR_LIBRARY_ENTRIES]


def library_entry(name: str) -> dict[str, Any] | None:
    key = str(name).strip()
    for entry in FACTOR_LIBRARY_ENTRIES:
        if entry["name"] == key:
            return dict(entry)
    return None


__all__ = ["FACTOR_LIBRARY_ENTRIES", "library_entries", "library_entry"]
