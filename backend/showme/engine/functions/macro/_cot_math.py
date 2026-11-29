"""Pure maths for the COT function: row normalisation, weekly changes, percentiles, reads.

Gaps stay gaps. A missing long or short leg makes the net null, a missing
prior week makes the change null, and a percentile is only computed when the
window holds at least ``MIN_PERCENTILE_WEEKS`` real observations. Nothing here
reads a zero in place of a value that was not published.
"""

from __future__ import annotations

import datetime as dt
from collections.abc import Mapping
from typing import Any

PERCENTILE_WINDOW_WEEKS = 156  # three years of weekly reports
MIN_PERCENTILE_WEEKS = 52  # below this a percentile is not offered

# Logical position fields per report type. Each candidate list is tried in order;
# the first column present in the row wins. Column names follow the CFTC Socrata schema.
_GROUPS: dict[str, dict[str, dict[str, Any]]] = {
    "legacy": {
        "commercial": {
            "label": "Commercial (hedgers)",
            "long": ("comm_positions_long_all",),
            "short": ("comm_positions_short_all",),
        },
        "speculative": {
            "label": "Non-commercial (speculators)",
            "long": ("noncomm_positions_long_all",),
            "short": ("noncomm_positions_short_all",),
        },
        "nonreportable": {
            "label": "Non-reportable (small)",
            "long": ("nonrept_positions_long_all",),
            "short": ("nonrept_positions_short_all",),
        },
    },
    "disaggregated": {
        "commercial": {
            "label": "Producer / merchant (hedgers)",
            "long": ("prod_merc_positions_long", "prod_merc_positions_long_all"),
            "short": ("prod_merc_positions_short", "prod_merc_positions_short_all"),
        },
        "speculative": {
            "label": "Managed money (speculators)",
            "long": ("m_money_positions_long_all",),
            "short": ("m_money_positions_short_all",),
        },
        "nonreportable": {
            "label": "Non-reportable (small)",
            "long": ("nonrept_positions_long_all",),
            "short": ("nonrept_positions_short_all",),
        },
    },
    "tff": {
        "commercial": {
            "label": "Dealer / intermediary",
            "long": ("dealer_positions_long_all",),
            "short": ("dealer_positions_short_all",),
        },
        "speculative": {
            "label": "Leveraged funds (speculators)",
            "long": ("lev_money_positions_long", "lev_money_positions_long_all"),
            "short": ("lev_money_positions_short", "lev_money_positions_short_all"),
        },
        "nonreportable": {
            "label": "Non-reportable (small)",
            "long": ("nonrept_positions_long_all",),
            "short": ("nonrept_positions_short_all",),
        },
    },
}

_SPREAD_COLUMNS: dict[str, tuple[str, ...]] = {
    "legacy": ("noncomm_postions_spread_all", "noncomm_positions_spread_all"),
    "disaggregated": ("m_money_positions_spread", "m_money_positions_spread_all"),
    "tff": ("lev_money_positions_spread", "lev_money_positions_spread_all"),
}

GROUP_IDS = ("commercial", "speculative", "nonreportable")


def group_labels(report_type: str) -> dict[str, str]:
    """Display labels for the three trader groups of one report type."""
    return {gid: str(_GROUPS[report_type][gid]["label"]) for gid in GROUP_IDS}


def _to_int(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    text = str(value).strip().replace(",", "")
    if not text:
        return None
    try:
        return int(round(float(text)))
    except (TypeError, ValueError, OverflowError):
        return None


def _first_int(row: Mapping[str, Any], columns: tuple[str, ...]) -> int | None:
    for column in columns:
        if column in row:
            value = _to_int(row.get(column))
            if value is not None:
                return value
    return None


def report_date(value: Any) -> str | None:
    """``2026-11-17T00:00:00.000`` -> ``2026-11-17``; anything else -> None."""
    text = str(value or "").strip()[:10]
    try:
        return dt.date.fromisoformat(text).isoformat()
    except ValueError:
        return None


def normalise_row(raw: Mapping[str, Any], report_type: str) -> dict[str, Any] | None:
    """One weekly CFTC row as a flat record. Rows without a valid report date are dropped."""
    date = report_date(raw.get("report_date_as_yyyy_mm_dd"))
    if date is None:
        return None
    record: dict[str, Any] = {
        "date": date,
        "market": str(raw.get("market_and_exchange_names") or "").strip() or None,
        "commodity": str(raw.get("commodity_name") or "").strip() or None,
        "open_interest": _first_int(raw, ("open_interest_all",)),
    }
    for gid in GROUP_IDS:
        spec = _GROUPS[report_type][gid]
        long_leg = _first_int(raw, tuple(spec["long"]))
        short_leg = _first_int(raw, tuple(spec["short"]))
        record[f"{gid}_long"] = long_leg
        record[f"{gid}_short"] = short_leg
        record[f"{gid}_net"] = long_leg - short_leg if long_leg is not None and short_leg is not None else None
    record["spread"] = _first_int(raw, _SPREAD_COLUMNS[report_type])
    return record


def build_history(raw_rows: list[Mapping[str, Any]], report_type: str) -> list[dict[str, Any]]:
    """Chronological, de-duplicated by report date, with week-on-week changes.

    The first kept week has no prior week, so its changes are null, not zero.
    """
    by_date: dict[str, dict[str, Any]] = {}
    for raw in raw_rows:
        record = normalise_row(raw, report_type)
        if record is not None and record["date"] not in by_date:
            by_date[record["date"]] = record
    ordered = [by_date[key] for key in sorted(by_date)]
    change_fields = [f"{gid}_{leg}" for gid in GROUP_IDS for leg in ("long", "short", "net")]
    change_fields += ["open_interest"]
    previous: dict[str, Any] | None = None
    for record in ordered:
        for field in change_fields:
            current = record.get(field)
            prior = previous.get(field) if previous is not None else None
            record[f"{field}_chg"] = current - prior if current is not None and prior is not None else None
        previous = record
    return ordered


def percentile_of(values: list[int], current: int) -> float:
    """Share of observations at or below ``current``, 0-100, one decimal."""
    below_or_equal = sum(1 for value in values if value <= current)
    return round(100.0 * below_or_equal / len(values), 1)


def rolling_percentile(history: list[dict[str, Any]], field: str) -> list[float | None]:
    """Per-week percentile of ``field`` over the trailing three-year window.

    A week is ranked only when it has a value and the window holds at least
    ``MIN_PERCENTILE_WEEKS`` real observations; otherwise the entry is None.
    """
    out: list[float | None] = []
    for index, record in enumerate(history):
        current = record.get(field)
        if current is None:
            out.append(None)
            continue
        start = max(0, index - PERCENTILE_WINDOW_WEEKS + 1)
        window = [row[field] for row in history[start : index + 1] if row.get(field) is not None]
        out.append(percentile_of(window, current) if len(window) >= MIN_PERCENTILE_WEEKS else None)
    return out


def sample_size(history: list[dict[str, Any]], field: str) -> int:
    """Count of real observations of ``field`` in the trailing three-year window."""
    window = history[-PERCENTILE_WINDOW_WEEKS:]
    return sum(1 for row in window if row.get(field) is not None)


def _side(net: float | None) -> str:
    if net is None:
        return "not published"
    if net > 0:
        return "net long"
    if net < 0:
        return "net short"
    return "flat"


def commercial_read(percentile: float | None, net: float | None = None) -> dict[str, str]:
    """Contrarian reading of the commercial (hedger) net position.

    The side comes from the sign of ``net``; the percentile places it in its own
    three-year range (a net short at its 3-year high is "net short, top of range").
    """
    side = _side(net)
    if percentile is None:
        return {"bias": "insufficient history" if net is None else f"{side}, insufficient history",
                "reading": "contrarian: not computed"}
    if percentile >= 80:
        return {"bias": f"{side}, top of 3-year range", "reading": "contrarian bearish"}
    if percentile <= 20:
        return {"bias": f"{side}, bottom of 3-year range", "reading": "contrarian bullish"}
    return {"bias": f"{side}, mid-range", "reading": "contrarian neutral"}


def speculative_read(percentile: float | None, net: float | None = None) -> dict[str, str]:
    """Trend reading of the speculative net position (side from the sign, crowding from the percentile)."""
    side = _side(net)
    if percentile is None:
        return {"bias": "insufficient history" if net is None else f"{side}, insufficient history",
                "reading": "trend: not computed"}
    if percentile >= 80:
        return {"bias": f"{side}, crowded long end", "reading": "trend bullish"}
    if percentile >= 60:
        return {"bias": f"{side}, leaning long", "reading": "trend bullish"}
    if percentile > 40:
        return {"bias": f"{side}, mid-range", "reading": "trend neutral"}
    if percentile > 20:
        return {"bias": f"{side}, leaning short", "reading": "trend bearish"}
    return {"bias": f"{side}, crowded short end", "reading": "trend bearish"}


__all__ = [
    "GROUP_IDS",
    "MIN_PERCENTILE_WEEKS",
    "PERCENTILE_WINDOW_WEEKS",
    "build_history",
    "commercial_read",
    "group_labels",
    "normalise_row",
    "percentile_of",
    "report_date",
    "rolling_percentile",
    "sample_size",
    "speculative_read",
]
