"""PERF — gross versus net-of-fees performance for a user-entered return series.

The PERF pane's fee view calls this handler. ``returns`` is a list of monthly
returns in percent (``1.5`` means +1.5%), separated by commas, spaces or new
lines, or a JSON list. Management and performance fees are percentages; the
performance fee is charged above a high-water mark unless it is switched off.

Statistics come from ``showme.analytical.return_stats`` (the same code as the
ALTV hedge-fund analyser), so the two panes agree. No market data is fetched:
the series is the user's own. A value that cannot be computed is null.
"""

from __future__ import annotations

import json
import math
import re
from datetime import UTC, datetime
from typing import Any

from showme.analytical.return_stats import gross_vs_net
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument

MIN_OBSERVATIONS = 2
SHORT_HISTORY_MONTHS = 12
MAX_OBSERVATIONS = 600
MAX_MANAGEMENT_PCT = 20.0
MAX_PERFORMANCE_PCT = 100.0
RISK_FREE_RANGE_PCT = (-10.0, 50.0)

_METHODOLOGY = (
    "Gross returns are the series as entered. Net returns accrue the management fee monthly on opening NAV "
    "(annual rate / 12) and charge the performance fee on NAV above the high-water mark, which then moves to "
    "the net NAV. With the high-water mark switched off the fee is charged on any gain over opening NAV. This "
    "is an accrual model; annual crystallisation would give different numbers. Fee drag is gross minus net "
    "for each statistic."
)

_TABLE_ROWS = (
    ("cagr", "CAGR", "pct"),
    ("volatility", "Volatility (annualised)", "pct"),
    ("sharpe", "Sharpe ratio", "ratio"),
    ("max_drawdown", "Maximum drawdown", "pct"),
)


def _parse_returns(raw: Any) -> list[float]:
    """Parse a percent-per-month series into decimals. Raises ValueError naming the bad item."""
    if raw is None or raw == "":
        raise ValueError("'returns' is required: monthly returns in percent, e.g. 1.2, -0.8, 2.1.")
    if isinstance(raw, str):
        text = raw.strip()
        if text.startswith("["):
            try:
                items: list[Any] = json.loads(text)
            except json.JSONDecodeError as exc:
                raise ValueError(f"'returns' is not a valid JSON list: {exc.msg}.") from None
        else:
            items = [tok for tok in re.split(r"[\s,;]+", text) if tok]
    elif isinstance(raw, (list, tuple)):
        items = list(raw)
    else:
        raise ValueError("'returns' must be a list of monthly percentages or text of them.")
    values: list[float] = []
    for i, item in enumerate(items, start=1):
        token = item if isinstance(item, (int, float)) else str(item).strip().rstrip("%").strip()
        try:
            pct = float(token)
        except (TypeError, ValueError):
            raise ValueError(f"monthly return {i} ('{item}') is not a number.") from None
        if not math.isfinite(pct) or pct <= -100.0:
            raise ValueError(f"monthly return {i} must be finite and greater than -100%.")
        values.append(pct / 100.0)
    if len(values) < MIN_OBSERVATIONS:
        raise ValueError(f"At least {MIN_OBSERVATIONS} monthly returns are needed.")
    if len(values) > MAX_OBSERVATIONS:
        raise ValueError(f"At most {MAX_OBSERVATIONS} monthly returns are accepted ({len(values)} given).")
    return values


def _bounded(params: dict[str, Any], key: str, default: float, lo: float, hi: float) -> float:
    raw = params.get(key, default)
    if raw is None or raw == "":
        raw = default
    try:
        value = float(raw)
    except (TypeError, ValueError):
        raise ValueError(f"'{key}' must be a number.") from None
    if not math.isfinite(value) or value < lo or value > hi:
        raise ValueError(f"'{key}' must be between {lo:g} and {hi:g}.")
    return value


def _flag(params: dict[str, Any], key: str, default: bool) -> bool:
    raw = params.get(key, default)
    if isinstance(raw, bool):
        return raw
    text = str(raw).strip().lower()
    if text in ("true", "1", "yes", "on"):
        return True
    if text in ("false", "0", "no", "off"):
        return False
    raise ValueError(f"'{key}' must be true or false.")


def _table(result: dict[str, Any]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for key, label, unit in _TABLE_ROWS:
        rows.append({
            "key": key,
            "label": label,
            "unit": unit,
            "gross": result["gross"][key],
            "net": result["net"][key],
            "drag": result["fee_drag"][key],
        })
    gross_nav = result["ending_nav_gross"]
    net_nav = result["ending_nav_net"]
    rows.append({
        "key": "ending_nav",
        "label": "Ending NAV (start = 1.00)",
        "unit": "multiple",
        "gross": gross_nav,
        "net": net_nav,
        "drag": gross_nav - net_nav,
    })
    return rows


@FunctionRegistry.register
class PERFFunction(BaseFunction):
    code = "PERF"
    name = "Performance"
    asset_classes = (AssetClass.FUND,)
    category = "portfolio"
    description = (
        "Gross versus net-of-fees performance for a user-entered monthly return series: CAGR, volatility, "
        "Sharpe and maximum drawdown before and after a management fee and a performance fee with a "
        "high-water mark, with the fee drag per statistic."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        try:
            values = _parse_returns(params.get("returns"))
            management_pct = _bounded(params, "management_fee_pct", 2.0, 0.0, MAX_MANAGEMENT_PCT)
            performance_pct = _bounded(params, "performance_fee_pct", 20.0, 0.0, MAX_PERFORMANCE_PCT)
            risk_free_pct = _bounded(params, "risk_free_rate_pct", 0.0, *RISK_FREE_RANGE_PCT)
            high_water = _flag(params, "high_water_mark", True)
        except ValueError as exc:
            return self._error(instrument, str(exc))

        result = gross_vs_net(
            values,
            management_fee=management_pct / 100.0,
            performance_fee=performance_pct / 100.0,
            risk_free_rate=risk_free_pct / 100.0,
            high_water_mark=high_water,
        )
        data: dict[str, Any] = {
            "status": "ok",
            "observations": result["observations"],
            "short_history": result["short_history"],
            "short_history_months": SHORT_HISTORY_MONTHS,
            "inputs": {
                "management_fee_pct": management_pct,
                "performance_fee_pct": performance_pct,
                "high_water_mark": high_water,
                "risk_free_rate_pct": risk_free_pct,
            },
            "gross": result["gross"],
            "net": result["net"],
            "fee_drag": result["fee_drag"],
            "table": _table(result),
            "total_management_fees": result["total_management_fees"],
            "total_performance_fees": result["total_performance_fees"],
            "net_returns": result["net_returns"],
            "as_of": datetime.now(UTC).isoformat(),
            "methodology": _METHODOLOGY,
            "source": "user_input",
        }
        warnings: list[str] = []
        if result["net_wiped_out"]:
            warnings.append(
                "The fee schedule takes the NAV to zero within the series: net statistics are gaps, "
                "not computed. Gross statistics are shown unchanged."
            )
        if result["short_history"]:
            warnings.append(
                f"Only {result['observations']} months entered; statistics under {SHORT_HISTORY_MONTHS} months "
                "are indicative."
            )
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=data,
            sources=["user_input"],
            warnings=warnings,
            metadata={"data_mode": "user_input", "input_source": "user_input", "live": False},
        )

    def _error(self, instrument: Instrument | None, reason: str) -> FunctionResult:
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={"status": "input_error", "reason": reason, "as_of": datetime.now(UTC).isoformat(),
                  "methodology": _METHODOLOGY},
            sources=["user_input"],
            warnings=[reason],
            metadata={"data_mode": "user_input", "input_source": "user_input", "live": False},
        )
