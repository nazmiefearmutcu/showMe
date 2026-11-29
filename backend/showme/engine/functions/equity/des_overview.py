"""DES overview blocks: key stats, short interest, ownership, verdicts, sector KPIs, filings.

Every builder here is pure: it takes the provider payload (the yfinance ``info``
dict, or SEC submission rows) and returns a JSON-ready block. Nothing is filled
from defaults. A field the provider did not return is omitted (key stats) or
reported as ``None`` with a reason (verdict inputs), so the UI can say
"not enough data" instead of showing a verdict built from zeros.

Units travel with each value so the renderer never guesses:
  ``x``     multiple or ratio (P/E 18.2 = 18.2x)
  ``pct``   decimal fraction (0.215 = 21.5%)
  ``ccy``   amount in the quote currency
  ``count`` shares, volume or headcount
  ``days``  days (days to cover)
  ``date``  ISO date (YYYY-MM-DD)
"""

from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any, Callable

# ---------------------------------------------------------------------------
# Thresholds. One place, so a reviewer can read every rule the verdicts use.
# Decimal fractions for percentages (0.15 = 15%).
# ---------------------------------------------------------------------------
VERDICT_THRESHOLDS: dict[str, float] = {
    "growth_strong": 0.15,  # revenue AND earnings growth at or above this -> STRONG
    "growth_solid": 0.05,  # every available growth input at or above this -> SOLID
    "margin_excellent": 0.20,  # net margin at or above this (with ROE check) -> EXCELLENT
    "roe_strong": 0.15,  # return on equity at or above this
    "margin_solid": 0.10,  # net margin at or above this -> SOLID
    "leverage_high": 2.0,  # debt / equity ratio above this -> LEVERAGED
    "leverage_sound": 1.0,  # debt / equity ratio at or below this -> SOUND
    "current_ratio_min": 1.0,  # current ratio below this -> TIGHT LIQUIDITY
    "pe_cheap": 15.0,
    "pe_fair": 25.0,
    "pe_stretched": 40.0,
    "beta_low": 0.8,
    "beta_moderate": 1.2,
    "beta_elevated": 1.5,
    "short_heavy": 0.10,  # short interest at or above 10% of float
    "analyst_bullish": 2.0,  # recommendationMean (1 strong buy .. 5 sell)
    "analyst_positive": 2.5,
    "analyst_neutral": 3.5,
    "analyst_min_count": 3,
    "rule_of_40": 0.40,
}


def _num(value: Any) -> float | None:
    """A finite float, or None. Booleans and NaN/inf are not values."""
    if value is None or isinstance(value, bool):
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if math.isfinite(out) else None


def _positive_num(value: Any) -> float | None:
    """A finite non-zero number. Zero counts (volume, shares, headcount) are placeholders."""
    out = _num(value)
    return out if out not in (None, 0.0) else None


def _epoch_to_date(value: Any) -> str | None:
    ts = _positive_num(value)
    if ts is None:
        return None
    if ts > 1e11:  # milliseconds
        ts /= 1000.0
    try:
        return datetime.fromtimestamp(ts, tz=timezone.utc).date().isoformat()
    except (OverflowError, OSError, ValueError):
        return None


def _item(key: str, label: str, value: float | str | None, unit: str) -> dict[str, Any]:
    return {"key": key, "label": label, "value": value, "unit": unit}


def _pct_text(value: float) -> str:
    return f"{value * 100:.0f}%"


# ---------------------------------------------------------------------------
# Key stats
# ---------------------------------------------------------------------------
_KEY_STAT_GROUPS: tuple[tuple[str, str, tuple[tuple[str, str, str, Callable[[Any], float | None] | None], ...]], ...] = (
    (
        "valuation",
        "Valuation",
        (
            ("trailingPE", "P/E (TTM)", "x", _num),
            ("forwardPE", "Forward P/E", "x", _num),
            ("priceToBook", "Price / book", "x", _num),
            ("priceToSalesTrailing12Months", "Price / sales (TTM)", "x", _num),
            ("enterpriseToRevenue", "EV / revenue", "x", _num),
            ("enterpriseToEbitda", "EV / EBITDA", "x", _num),
            ("enterpriseValue", "Enterprise value", "ccy", _positive_num),
            ("pegRatio", "PEG ratio", "x", _num),
        ),
    ),
    (
        "profitability",
        "Profitability",
        (
            ("grossMargins", "Gross margin", "pct", _num),
            ("operatingMargins", "Operating margin", "pct", _num),
            ("ebitdaMargins", "EBITDA margin", "pct", _num),
            ("profitMargins", "Net margin", "pct", _num),
            ("returnOnEquity", "Return on equity", "pct", _num),
            ("returnOnAssets", "Return on assets", "pct", _num),
        ),
    ),
    (
        "growth",
        "Growth",
        (
            ("revenueGrowth", "Revenue growth (YoY)", "pct", _num),
            ("earningsGrowth", "Earnings growth (YoY)", "pct", _num),
            ("earningsQuarterlyGrowth", "Quarterly earnings growth", "pct", _num),
        ),
    ),
    (
        "balance_sheet",
        "Balance sheet and cash flow",
        (
            ("totalCash", "Cash", "ccy", _positive_num),
            ("totalDebt", "Total debt", "ccy", _positive_num),
            ("currentRatio", "Current ratio", "x", _num),
            ("quickRatio", "Quick ratio", "x", _num),
            ("totalRevenue", "Revenue (TTM)", "ccy", _positive_num),
            ("freeCashflow", "Free cash flow (TTM)", "ccy", _num),
            ("operatingCashflow", "Operating cash flow (TTM)", "ccy", _num),
        ),
    ),
    (
        "dividends",
        "Dividends",
        (
            ("dividendRate", "Annual dividend", "ccy", _positive_num),
            ("payoutRatio", "Payout ratio", "pct", _num),
            ("exDividendDate", "Ex-dividend date", "date", None),
        ),
    ),
    (
        "trading",
        "Trading and shares",
        (
            ("averageVolume", "Average volume", "count", _positive_num),
            ("sharesOutstanding", "Shares outstanding", "count", _positive_num),
            ("floatShares", "Float", "count", _positive_num),
        ),
    ),
)


def _debt_to_equity_ratio(raw: dict[str, Any]) -> float | None:
    """yfinance debtToEquity is a percent (84.3 = 0.84x)."""
    pct = _num(raw.get("debtToEquity"))
    return pct / 100.0 if pct is not None else None


def _dividend_yield_decimal(raw: dict[str, Any]) -> float | None:
    trailing = _num(raw.get("trailingAnnualDividendYield"))
    if trailing is not None and trailing >= 0:
        return trailing
    pct = _num(raw.get("dividendYield"))
    return pct / 100.0 if pct is not None and pct >= 0 else None


def build_key_stats(raw: dict[str, Any], *, as_of: str) -> dict[str, Any]:
    """Overview key stats, grouped. Only fields the provider returned appear."""
    groups: list[dict[str, Any]] = []
    for group_id, group_label, fields in _KEY_STAT_GROUPS:
        items: list[dict[str, Any]] = []
        for key, label, unit, reader in fields:
            if reader is None:  # date fields
                value: float | str | None = _epoch_to_date(raw.get(key))
            else:
                value = reader(raw.get(key))
            if value is not None:
                items.append(_item(key, label, value, unit))
        if group_id == "balance_sheet":
            de = _debt_to_equity_ratio(raw)
            if de is not None:
                items.insert(2, _item("debtToEquity", "Debt / equity", de, "x"))
        if group_id == "dividends":
            dy = _dividend_yield_decimal(raw)
            if dy is not None:
                items.insert(1, _item("dividendYield", "Dividend yield", dy, "pct"))
            five = _num(raw.get("fiveYearAvgDividendYield"))
            if five is not None and five >= 0:
                items.append(_item("fiveYearAvgDividendYield", "5-year average yield", five / 100.0, "pct"))
        if items:
            groups.append({"id": group_id, "label": group_label, "items": items})
    return {
        "source": "yfinance",
        "as_of": as_of,
        "groups": groups,
        "methodology": (
            "Values as reported by the provider's company statistics. Percent-form fields are "
            "converted to decimal fractions. Fields the provider did not return are omitted."
        ),
    }


# ---------------------------------------------------------------------------
# Short interest
# ---------------------------------------------------------------------------
SHORT_INTEREST_STALE_DAYS = 45
FINRA_SHORT_SOURCE = "FINRA consolidated short interest"


def _age_in_days(settlement: str | None, as_of: str) -> int | None:
    if not settlement:
        return None
    try:
        return (datetime.fromisoformat(as_of[:10]).date() - datetime.fromisoformat(settlement[:10]).date()).days
    except ValueError:
        return None


def _finra_short_interest(raw: dict[str, Any], finra: dict[str, Any], *, as_of: str) -> dict[str, Any]:
    """Short interest from the FINRA settlement file, dated by its settlement date."""
    settlement = str(finra["settlement_date"])
    shares = _num(finra.get("shares_short"))
    shares = shares if shares is not None and shares >= 0 else None
    float_shares = _positive_num(raw.get("floatShares"))
    pct: float | None = None
    pct_note: str | None = None
    if shares is None:
        pct_note = "FINRA returned no shares-short value for this symbol."
    elif float_shares is None:
        pct_note = "Float not reported by the market-data provider; percent of float is not computed."
    elif shares / float_shares > 1.0:
        pct_note = "Shares short exceed the reported float; percent of float is not computed (float data may be stale)."
    else:
        pct = shares / float_shares
    published = _positive_num(finra.get("days_to_cover_published"))
    adv = _positive_num(finra.get("average_daily_volume"))
    days_to_cover: float | None = None
    dtc_basis: str | None = None
    if published is not None:
        days_to_cover, dtc_basis = published, "FINRA published days to cover"
    elif shares is not None and adv is not None:
        days_to_cover, dtc_basis = shares / adv, "computed: FINRA shares short / FINRA average daily volume"
    age = _age_in_days(settlement, as_of)
    prior = _num(finra.get("shares_short_prior"))
    return {
        "status": "ok",
        "source": FINRA_SHORT_SOURCE,
        "source_url": finra.get("source_url"),
        "as_of": as_of,
        "settlement_date": settlement,
        "settlement_date_note": None,
        "age_days": age,
        "is_stale": age is not None and age > SHORT_INTEREST_STALE_DAYS,
        "stale_after_days": SHORT_INTEREST_STALE_DAYS,
        "short_percent_of_float": pct,
        "short_percent_note": pct_note,
        "percent_of_float_basis": "FINRA shares short / floatShares from the market-data provider" if pct is not None else None,
        "float_shares": float_shares,
        "shares_short": shares,
        "shares_short_prior_month": prior if prior is not None and prior >= 0 else None,
        "shares_short_prior_note": "Shares short at the previous FINRA settlement date.",
        "days_to_cover": days_to_cover,
        "days_to_cover_basis": dtc_basis,
    }


def _provider_short_interest(raw: dict[str, Any], *, as_of: str) -> dict[str, Any]:
    """Fallback from the market-data provider. Values without a settlement date are withheld."""
    pct = _num(raw.get("shortPercentOfFloat"))
    shares_short = _positive_num(raw.get("sharesShort"))
    if pct is None and shares_short is None:
        return {
            "status": "unavailable",
            "reason": "The market-data provider did not return short-interest fields for this ticker.",
            "source": "yfinance",
            "as_of": as_of,
        }
    settlement = _epoch_to_date(raw.get("dateShortInterest"))
    if settlement is None:
        return {
            "status": "unavailable",
            "reason": ("The market-data provider returned short-interest values without a settlement date. "
                       "They are withheld because a value that cannot be dated is not shown."),
            "source": "yfinance",
            "as_of": as_of,
            "settlement_date": None,
        }
    prior = _positive_num(raw.get("sharesShortPriorMonth"))
    ratio_days = _positive_num(raw.get("shortRatio"))
    avg_volume = _positive_num(raw.get("averageVolume"))
    days_to_cover: float | None = None
    dtc_basis: str | None = None
    if ratio_days is not None:
        days_to_cover, dtc_basis = ratio_days, "provider"
    elif shares_short is not None and avg_volume is not None:
        days_to_cover, dtc_basis = shares_short / avg_volume, "computed: shares short / average volume"
    age = _age_in_days(settlement, as_of)
    return {
        "status": "ok",
        "source": "yfinance (fallback)",
        "as_of": as_of,
        "settlement_date": settlement,
        "settlement_date_note": None,
        "age_days": age,
        "is_stale": age is not None and age > SHORT_INTEREST_STALE_DAYS,
        "stale_after_days": SHORT_INTEREST_STALE_DAYS,
        "short_percent_of_float": pct if pct is not None and pct >= 0 else None,
        "short_percent_note": None,
        "percent_of_float_basis": "provider-reported percent of float",
        "shares_short": shares_short,
        "shares_short_prior_month": prior,
        "days_to_cover": days_to_cover,
        "days_to_cover_basis": dtc_basis,
    }


def build_short_interest(
    raw: dict[str, Any], *, as_of: str, finra: dict[str, Any] | None = None
) -> dict[str, Any]:
    """Short interest, dated by its settlement date.

    FINRA's consolidated settlement file is the primary source when it lists the
    symbol. Otherwise the market-data provider is used as a labelled fallback, and
    only when that fallback carries a settlement date. ``finra`` is the lookup result
    from ``FINRAShortInterest.short_interest_for`` (or None when not attempted).
    """
    if finra is not None and finra.get("status") == "ok":
        return _finra_short_interest(raw, finra, as_of=as_of)
    block = _provider_short_interest(raw, as_of=as_of)
    if finra is not None:
        block["primary_source"] = {
            "source": FINRA_SHORT_SOURCE,
            "status": finra.get("status"),
            "reason": finra.get("reason"),
            "settlement_date": finra.get("settlement_date"),
        }
    return block


# ---------------------------------------------------------------------------
# Ownership
# ---------------------------------------------------------------------------
def build_ownership(raw: dict[str, Any], *, as_of: str) -> dict[str, Any] | None:
    """Insider and institutional share of shares outstanding. None when neither is reported."""
    insiders = _num(raw.get("heldPercentInsiders"))
    institutions = _num(raw.get("heldPercentInstitutions"))
    insiders = insiders if insiders is not None and 0 <= insiders <= 1 else None
    institutions = institutions if institutions is not None and 0 <= institutions <= 1 else None
    if insiders is None and institutions is None:
        return None
    remainder: float | None = None
    if insiders is not None and institutions is not None and insiders + institutions <= 1:
        remainder = 1.0 - insiders - institutions
    float_shares = _positive_num(raw.get("floatShares"))
    shares_out = _positive_num(raw.get("sharesOutstanding"))
    float_pct = (
        float_shares / shares_out
        if float_shares is not None and shares_out is not None and float_shares <= shares_out
        else None
    )
    return {
        "source": "yfinance",
        "as_of": as_of,
        "insiders_pct": insiders,
        "institutions_pct": institutions,
        "other_pct": remainder,
        "float_pct_of_shares_out": float_pct,
    }


# ---------------------------------------------------------------------------
# Verdict cards
# ---------------------------------------------------------------------------
_TONES = frozenset({"positive", "neutral", "warn", "negative"})


def _rule(text: str, threshold: str, matched: bool) -> dict[str, Any]:
    return {"rule": text, "threshold": threshold, "matched": bool(matched)}


def _verdict(
    dimension: str,
    label: str,
    verdict: str | None,
    tone: str,
    inputs: list[dict[str, Any]],
    rules: list[dict[str, Any]],
    reason: str,
) -> dict[str, Any]:
    assert tone in _TONES
    missing = [i["key"] for i in inputs if i["value"] is None]
    return {
        "dimension": dimension,
        "label": label,
        "verdict": verdict,
        "tone": tone if verdict else "neutral",
        "reason": reason if verdict else "Not enough data: the provider did not return the inputs this rule needs.",
        "inputs": inputs,
        "missing_inputs": missing,
        "rules": rules,
    }


def _empty(dimension: str, label: str, inputs: list[dict[str, Any]]) -> dict[str, Any]:
    return _verdict(dimension, label, None, "neutral", inputs, [], "")


def _growth_verdict(raw: dict[str, Any]) -> dict[str, Any]:
    t = VERDICT_THRESHOLDS
    rev = _num(raw.get("revenueGrowth"))
    eps = _num(raw.get("earningsGrowth"))
    inputs = [
        _item("revenueGrowth", "Revenue growth (YoY)", rev, "pct"),
        _item("earningsGrowth", "Earnings growth (YoY)", eps, "pct"),
    ]
    available = [v for v in (rev, eps) if v is not None]
    if not available:
        return _empty("growth", "Growth", inputs)
    strong = _rule(
        "Revenue and earnings growth both at or above threshold",
        f"each >= {_pct_text(t['growth_strong'])}",
        rev is not None and eps is not None and rev >= t["growth_strong"] and eps >= t["growth_strong"],
    )
    contracting = _rule("Every available growth input is negative", "each < 0%", all(v < 0 for v in available))
    solid = _rule(
        "Every available growth input at or above threshold",
        f"each >= {_pct_text(t['growth_solid'])}",
        all(v >= t["growth_solid"] for v in available),
    )
    rules = [strong, contracting, solid]
    if strong["matched"]:
        return _verdict("growth", "Growth", "STRONG", "positive", inputs, rules, "Revenue and earnings are both growing fast.")
    if contracting["matched"]:
        return _verdict("growth", "Growth", "CONTRACTING", "negative", inputs, rules, "Reported growth is negative on every input available.")
    if solid["matched"]:
        return _verdict("growth", "Growth", "SOLID", "positive", inputs, rules, "Growth is positive on every input available.")
    return _verdict("growth", "Growth", "MIXED", "warn", inputs, rules, "Growth is uneven between revenue and earnings, or weak.")


def _profitability_verdict(raw: dict[str, Any]) -> dict[str, Any]:
    t = VERDICT_THRESHOLDS
    margin = _num(raw.get("profitMargins"))
    roe = _num(raw.get("returnOnEquity"))
    inputs = [
        _item("profitMargins", "Net margin", margin, "pct"),
        _item("returnOnEquity", "Return on equity", roe, "pct"),
    ]
    if margin is None and roe is None:
        return _empty("profitability", "Profitability", inputs)
    loss = _rule("Net margin below 0%", "< 0%", margin is not None and margin < 0)
    excellent = _rule(
        "Net margin and return on equity both strong",
        f"margin >= {_pct_text(t['margin_excellent'])}, ROE >= {_pct_text(t['roe_strong'])}",
        margin is not None and margin >= t["margin_excellent"] and (roe is None or roe >= t["roe_strong"]),
    )
    solid = _rule("Net margin at or above solid threshold", f">= {_pct_text(t['margin_solid'])}", margin is not None and margin >= t["margin_solid"])
    rules = [loss, excellent, solid]
    if margin is None:
        # Only ROE reported: judge on it and say so in the reason.
        if roe is not None and roe < 0:
            return _verdict("profitability", "Profitability", "LOSS-MAKING", "negative", inputs, rules, "Return on equity is negative and no net margin was reported.")
        if roe is not None and roe >= t["roe_strong"]:
            return _verdict("profitability", "Profitability", "SOLID", "positive", inputs, rules, "Return on equity is strong; no net margin was reported to confirm it.")
        return _verdict("profitability", "Profitability", "THIN", "warn", inputs, rules, "Return on equity is below threshold; no net margin was reported.")
    if loss["matched"]:
        return _verdict("profitability", "Profitability", "LOSS-MAKING", "negative", inputs, rules, "The company reports a net loss on its latest trailing figures.")
    if excellent["matched"]:
        return _verdict("profitability", "Profitability", "EXCELLENT", "positive", inputs, rules, "High net margin with a strong return on equity.")
    if solid["matched"]:
        return _verdict("profitability", "Profitability", "SOLID", "positive", inputs, rules, "Net margin clears the solid threshold.")
    return _verdict("profitability", "Profitability", "THIN", "warn", inputs, rules, "Net margin is positive but below the solid threshold.")


def _health_verdict(raw: dict[str, Any]) -> dict[str, Any]:
    t = VERDICT_THRESHOLDS
    fcf = _num(raw.get("freeCashflow"))
    de = _debt_to_equity_ratio(raw)
    cr = _num(raw.get("currentRatio"))
    cash = _num(raw.get("totalCash"))
    debt = _num(raw.get("totalDebt"))
    inputs = [
        _item("freeCashflow", "Free cash flow (TTM)", fcf, "ccy"),
        _item("debtToEquity", "Debt / equity", de, "x"),
        _item("currentRatio", "Current ratio", cr, "x"),
        _item("totalCash", "Cash", cash, "ccy"),
        _item("totalDebt", "Total debt", debt, "ccy"),
    ]
    if all(i["value"] is None for i in inputs):
        return _empty("financial_health", "Financial health", inputs)
    burning = _rule("Free cash flow below 0", "< 0", fcf is not None and fcf < 0)
    leveraged = _rule("Debt / equity above threshold", f"> {t['leverage_high']:.1f}x", de is not None and de > t["leverage_high"])
    tight = _rule("Current ratio below threshold", f"< {t['current_ratio_min']:.1f}x", cr is not None and cr < t["current_ratio_min"])
    sound = _rule(
        "Debt / equity low, or cash at least debt",
        f"<= {t['leverage_sound']:.1f}x or cash >= debt",
        (de is not None and de <= t["leverage_sound"]) or (cash is not None and debt is not None and cash >= debt),
    )
    rules = [burning, leveraged, tight, sound]
    if burning["matched"]:
        return _verdict("financial_health", "Financial health", "BURNING CASH", "negative", inputs, rules, "Free cash flow is negative on trailing figures.")
    if leveraged["matched"]:
        return _verdict("financial_health", "Financial health", "LEVERAGED", "negative", inputs, rules, "Debt is high relative to equity.")
    if tight["matched"]:
        return _verdict("financial_health", "Financial health", "TIGHT LIQUIDITY", "warn", inputs, rules, "Current assets do not cover current liabilities.")
    if sound["matched"]:
        return _verdict("financial_health", "Financial health", "SOUND", "positive", inputs, rules, "Leverage is contained or the company holds net cash.")
    return _verdict("financial_health", "Financial health", "ADEQUATE", "neutral", inputs, rules, "No rule flagged the balance sheet; leverage sits between the sound and high thresholds.")


def _valuation_verdict(raw: dict[str, Any]) -> dict[str, Any]:
    t = VERDICT_THRESHOLDS
    trailing = _num(raw.get("trailingPE"))
    forward = _num(raw.get("forwardPE"))
    pb = _num(raw.get("priceToBook"))
    inputs = [
        _item("trailingPE", "P/E (TTM)", trailing, "x"),
        _item("forwardPE", "Forward P/E", forward, "x"),
        _item("priceToBook", "Price / book", pb, "x"),
    ]
    basis = trailing if trailing is not None else forward
    if basis is None:
        return _empty("valuation", "Valuation", inputs)
    basis_label = "trailing P/E" if trailing is not None else "forward P/E (trailing not reported)"
    negative = _rule("Earnings basis is zero or negative", "<= 0", basis <= 0)
    cheap = _rule("P/E at or below cheap threshold", f"<= {t['pe_cheap']:.0f}x", 0 < basis <= t["pe_cheap"])
    fair = _rule("P/E above cheap, at or below fair", f"<= {t['pe_fair']:.0f}x", t["pe_cheap"] < basis <= t["pe_fair"])
    stretched = _rule("P/E above fair, at or below stretched", f"<= {t['pe_stretched']:.0f}x", t["pe_fair"] < basis <= t["pe_stretched"])
    expensive = _rule("P/E above stretched threshold", f"> {t['pe_stretched']:.0f}x", basis > t["pe_stretched"])
    rules = [negative, cheap, fair, stretched, expensive]
    if negative["matched"]:
        return _verdict("valuation", "Valuation", "NEGATIVE EARNINGS", "warn", inputs, rules, f"The {basis_label} is not meaningful because earnings are not positive.")
    for rule, name, tone in (
        (cheap, "CHEAP", "positive"),
        (fair, "FAIR", "neutral"),
        (stretched, "STRETCHED", "warn"),
        (expensive, "EXPENSIVE", "negative"),
    ):
        if rule["matched"]:
            return _verdict("valuation", "Valuation", name, tone, inputs, rules, f"Based on the {basis_label}.")
    return _empty("valuation", "Valuation", inputs)  # pragma: no cover - the bands cover every positive basis


_RISK_LEVELS = ("LOW", "MODERATE", "ELEVATED", "HIGH")


def _risk_verdict(raw: dict[str, Any]) -> dict[str, Any]:
    t = VERDICT_THRESHOLDS
    beta = _num(raw.get("beta"))
    short = _num(raw.get("shortPercentOfFloat"))
    inputs = [
        _item("beta", "Beta (5y monthly)", beta, "x"),
        _item("shortPercentOfFloat", "Short interest, % of float", short, "pct"),
    ]
    if beta is None and short is None:
        return _empty("risk", "Risk", inputs)
    if beta is None:
        level = 1
        beta_rule = _rule("Beta not reported: risk judged on short interest only", "n/a", False)
    else:
        if beta < t["beta_low"]:
            level = 0
        elif beta <= t["beta_moderate"]:
            level = 1
        elif beta <= t["beta_elevated"]:
            level = 2
        else:
            level = 3
        beta_rule = _rule(
            "Beta band",
            f"< {t['beta_low']:.1f} LOW, <= {t['beta_moderate']:.1f} MODERATE, <= {t['beta_elevated']:.1f} ELEVATED, else HIGH",
            True,
        )
    heavy = _rule("Short interest at or above threshold", f">= {_pct_text(t['short_heavy'])} of float", short is not None and short >= t["short_heavy"])
    if heavy["matched"]:
        level = max(level, 2)
    reason = f"Beta reads {_RISK_LEVELS[level].lower()} risk" + (
        "; heavy short interest raises the read." if heavy["matched"] else "."
    )
    return _verdict("risk", "Risk", _RISK_LEVELS[level], "warn" if level >= 2 else "neutral", inputs, [beta_rule, heavy], reason)


def _sentiment_verdict(raw: dict[str, Any]) -> dict[str, Any]:
    t = VERDICT_THRESHOLDS
    mean = _num(raw.get("recommendationMean"))
    count = _num(raw.get("numberOfAnalystOpinions"))
    short = _num(raw.get("shortPercentOfFloat"))
    inputs = [
        _item("recommendationMean", "Analyst mean rating (1 strong buy .. 5 sell)", mean, "x"),
        _item("numberOfAnalystOpinions", "Analyst count", count, "count"),
        _item("shortPercentOfFloat", "Short interest, % of float", short, "pct"),
    ]
    if mean is None:
        return _empty("sentiment", "Sentiment", inputs)
    thin = _rule("Fewer analysts than the minimum", f">= {t['analyst_min_count']:.0f} analysts", count is not None and count < t["analyst_min_count"])
    bullish = _rule("Analyst mean at or below bullish threshold", f"<= {t['analyst_bullish']:.1f}", mean <= t["analyst_bullish"])
    positive = _rule("Analyst mean at or below positive threshold", f"<= {t['analyst_positive']:.1f}", mean <= t["analyst_positive"])
    neutral = _rule("Analyst mean at or below neutral threshold", f"<= {t['analyst_neutral']:.1f}", mean <= t["analyst_neutral"])
    heavy = _rule("Short interest at or above threshold", f">= {_pct_text(t['short_heavy'])} of float", short is not None and short >= t["short_heavy"])
    if bullish["matched"]:
        label, tone = "BULLISH", "positive"
    elif positive["matched"]:
        label, tone = "POSITIVE", "positive"
    elif neutral["matched"]:
        label, tone = "NEUTRAL", "neutral"
    else:
        label, tone = "NEGATIVE", "negative"
    reason = "Analyst consensus mean." + (" Few analysts cover the stock, so the consensus is thin." if thin["matched"] else "")
    if heavy["matched"]:
        reason += " Heavy short interest signals bearish positioning."
    return _verdict("sentiment", "Sentiment", label, tone, inputs, [thin, bullish, positive, neutral, heavy], reason)


def build_verdicts(raw: dict[str, Any]) -> list[dict[str, Any]]:
    """Six rule-based verdicts. Each lists its inputs, the rules it tested and the threshold for each."""
    return [
        _growth_verdict(raw),
        _profitability_verdict(raw),
        _health_verdict(raw),
        _valuation_verdict(raw),
        _risk_verdict(raw),
        _sentiment_verdict(raw),
    ]


# ---------------------------------------------------------------------------
# Sector-specific metrics
# ---------------------------------------------------------------------------
def sector_kind(sector: str | None, industry: str | None) -> str | None:
    ind = (industry or "").lower()
    sec = (sector or "").lower()
    if "bank" in ind:
        return "banks"
    if "insurance" in ind:
        return "insurance"
    if "reit" in ind:
        return "reit"
    if "software" in ind and sec in ("technology", ""):
        return "software"
    return None


def build_sector_metrics(
    raw: dict[str, Any], *, sector: str | None, industry: str | None, as_of: str
) -> dict[str, Any] | None:
    """Sector KPIs the provider can supply. None when the sector warrants none or none are reported.

    Banks: net interest margin and efficiency ratio are not in the provider's company
    statistics, so they are omitted; price-to-book, ROE and payout are shown. REITs: FFO is
    not provided, so no card is built.
    """
    kind = sector_kind(sector, industry)
    metrics: list[dict[str, Any]] = []
    label = ""
    if kind == "banks":
        label = "Bank KPIs"
        for key, lab, unit in (
            ("priceToBook", "Price / book", "x"),
            ("returnOnEquity", "Return on equity", "pct"),
            ("payoutRatio", "Payout ratio", "pct"),
        ):
            value = _num(raw.get(key))
            if value is not None:
                metrics.append(_item(key, lab, value, unit))
        for key, lab in (("netInterestMargin", "Net interest margin"), ("efficiencyRatio", "Efficiency ratio")):
            value = _num(raw.get(key))
            if value is not None:
                metrics.append(_item(key, lab, value, "pct"))
    elif kind == "insurance":
        label = "Insurance KPIs"
        for key, lab, unit in (("priceToBook", "Price / book", "x"), ("returnOnEquity", "Return on equity", "pct")):
            value = _num(raw.get(key))
            if value is not None:
                metrics.append(_item(key, lab, value, unit))
    elif kind == "software":
        label = "Software KPIs"
        growth = _num(raw.get("revenueGrowth"))
        ebitda_margin = _num(raw.get("ebitdaMargins"))
        ev_rev = _num(raw.get("enterpriseToRevenue"))
        if ev_rev is not None:
            metrics.append(_item("enterpriseToRevenue", "EV / revenue", ev_rev, "x"))
        if growth is not None and ebitda_margin is not None:
            score = growth + ebitda_margin
            metrics.append(
                {
                    "key": "rule_of_40",
                    "label": "Rule of 40 (revenue growth + EBITDA margin)",
                    "value": score,
                    "unit": "pct",
                    "basis": "computed",
                    "inputs": [
                        _item("revenueGrowth", "Revenue growth", growth, "pct"),
                        _item("ebitdaMargins", "EBITDA margin", ebitda_margin, "pct"),
                    ],
                    "threshold": f">= {_pct_text(VERDICT_THRESHOLDS['rule_of_40'])}",
                    "passes": score >= VERDICT_THRESHOLDS["rule_of_40"],
                }
            )
    if not metrics:
        return None
    return {"kind": kind, "label": label, "source": "yfinance", "as_of": as_of, "metrics": metrics}


# ---------------------------------------------------------------------------
# Periodic filings
# ---------------------------------------------------------------------------
_FILING_CLASSES: tuple[tuple[str, str, Callable[[str], bool]], ...] = (
    ("annual", "Annual reports", lambda f: f in {"10-K", "10-K/A", "10-KT", "10-K405", "20-F", "40-F"}),
    ("quarterly", "Quarterly reports", lambda f: f in {"10-Q", "10-Q/A"}),
    ("proxy", "Proxy statements", lambda f: f in {"DEF 14A", "DEFA14A", "PRE 14A", "DEF 14C"}),
    (
        "registration",
        "Registrations and prospectuses",
        lambda f: f.startswith(("S-1", "S-3", "S-4", "F-1", "F-3", "424B")),
    ),
)
FILINGS_PER_GROUP = 8


def build_filings(rows: list[dict[str, Any]], *, cik: str, as_of: str) -> dict[str, Any]:
    """Group SEC submission rows (newest first) into annual, quarterly, proxy and registration classes."""
    groups: list[dict[str, Any]] = []
    cik_int = int(cik) if str(cik).isdigit() else None
    for class_id, class_label, matches in _FILING_CLASSES:
        picked: list[dict[str, Any]] = []
        for row in rows:
            form = str(row.get("form") or "").strip().upper()
            if not form or not matches(form):
                continue
            acc = str(row.get("accession") or "").replace("-", "")
            url = f"https://www.sec.gov/Archives/edgar/data/{cik_int}/{acc}/" if cik_int is not None and acc else None
            picked.append(
                {
                    "form": form,
                    "filed": row.get("filingDate"),
                    "period_end": row.get("reportDate") or None,
                    "description": row.get("primaryDocDescription") or None,
                    "url": url,
                }
            )
            if len(picked) >= FILINGS_PER_GROUP:
                break
        if picked:
            groups.append({"id": class_id, "label": class_label, "rows": picked})
    return {
        "status": "ok" if groups else "empty",
        "source": "sec_edgar",
        "as_of": as_of,
        "groups": groups,
        "reason": None if groups else "No annual, quarterly, proxy or registration filings in the latest SEC submissions.",
    }


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


__all__ = [
    "VERDICT_THRESHOLDS",
    "build_filings",
    "build_key_stats",
    "build_ownership",
    "build_sector_metrics",
    "build_short_interest",
    "build_verdicts",
    "now_iso",
    "sector_kind",
]
