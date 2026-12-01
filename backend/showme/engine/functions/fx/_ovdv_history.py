"""OVDV realized-vol history window: lookback presets and an optional start/end range.

The OVDV ATM anchor is realized volatility of free daily closes. These inputs choose
how much trailing history those closes are drawn from. Pure functions only. An invalid
value is named in the warnings and ignored; nothing is guessed.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Any, Mapping

# Lookback presets in calendar days back from the window end. 5D is 7 calendar days
# (about five trading days). 1M is 31 days so a month holds about 21 daily returns.
# 1Y is 400 days: the 252-trading-day tenor window keeps a holiday buffer. This is the
# same span OVDV always fetched, so the seed default changes no existing number.
LOOKBACK_DAYS: dict[str, int] = {"1D": 1, "5D": 7, "1M": 31, "3M": 92, "1Y": 400}
DEFAULT_LOOKBACK = "1Y"
# With no lookback, date range or history_days given, the trailing history is this many days.
LEGACY_HISTORY_DAYS = 400
_MIN_HISTORY_DAYS = 40


@dataclass(frozen=True)
class OvdvHistoryRequest:
    """The validated history window for one OVDV request.

    ``source`` is ``default`` (no lookback or dates given), ``lookback`` (a trailing
    preset ending on ``end`` or today) or ``date_range`` (an explicit ``start``).
    """

    source: str
    lookback: str | None
    lookback_source: str | None
    start: date | None
    end: date | None
    fetch_start: date
    warnings: tuple[str, ...]

    @property
    def dates_applied(self) -> bool:
        return self.start is not None or self.end is not None

    def contains(self, day: date) -> bool:
        """True when a daily close on ``day`` lies inside the requested range."""
        if self.start is not None and day < self.start:
            return False
        return not (self.end is not None and day > self.end)

    def payload(self) -> dict[str, Any]:
        return {
            "applied": self.source != "default",
            "source": self.source,
            "lookback": self.lookback,
            "lookback_days": LOOKBACK_DAYS[self.lookback] if self.lookback else None,
            "lookback_source": self.lookback_source,
            "start_date": self.start.isoformat() if self.start else None,
            "end_date": self.end.isoformat() if self.end else None,
            "fetch_start": self.fetch_start.isoformat(),
            "warnings": list(self.warnings),
        }


def _iso_day(raw: Any, name: str) -> tuple[date | None, str | None]:
    text = str(raw or "").strip()
    if not text:
        return None, None
    try:
        return date.fromisoformat(text), None
    except ValueError:
        return None, f"{name}={text} is not a YYYY-MM-DD date, so it is ignored."


def _legacy_days(params: Mapping[str, Any]) -> int:
    try:
        return max(_MIN_HISTORY_DAYS, int(float(params.get("history_days", LEGACY_HISTORY_DAYS))))
    except (TypeError, ValueError):
        return LEGACY_HISTORY_DAYS


def ovdv_history_request(params: Mapping[str, Any], today: date | None = None) -> OvdvHistoryRequest:
    """Parse ``lookback``, ``start_date`` and ``end_date`` into one history window."""
    now_day = today or datetime.now(timezone.utc).date()
    warnings: list[str] = []
    raw_lookback = str(params.get("lookback") or "").strip().upper()
    lookback: str | None = None
    if raw_lookback:
        if raw_lookback in LOOKBACK_DAYS:
            lookback = raw_lookback
        else:
            warnings.append(
                f"lookback={raw_lookback} is not a preset (use {', '.join(LOOKBACK_DAYS)}), so it is ignored."
            )
    start, start_error = _iso_day(params.get("start_date"), "start_date")
    end, end_error = _iso_day(params.get("end_date"), "end_date")
    warnings.extend(error for error in (start_error, end_error) if error)
    if start is not None and end is not None and start > end:
        warnings.append(f"start_date {start.isoformat()} is after end_date {end.isoformat()}, so the date range is ignored.")
        start = None
        end = None
    if start is not None and lookback is not None:
        warnings.append("start_date overrides the lookback, so the lookback is ignored.")
        lookback = None

    if start is None and end is None and lookback is None:
        # Nothing requested: the legacy trailing window, reported as the seed default lookback.
        return OvdvHistoryRequest(
            source="default",
            lookback=DEFAULT_LOOKBACK,
            lookback_source="seed_default",
            start=None,
            end=None,
            fetch_start=now_day - timedelta(days=_legacy_days(params)),
            warnings=tuple(warnings),
        )
    if start is not None:
        return OvdvHistoryRequest(
            source="date_range",
            lookback=None,
            lookback_source=None,
            start=start,
            end=end,
            fetch_start=start,
            warnings=tuple(warnings),
        )
    effective = lookback or DEFAULT_LOOKBACK
    anchor = end or now_day
    return OvdvHistoryRequest(
        source="lookback",
        lookback=effective,
        lookback_source="user" if lookback else "seed_default",
        start=None,
        end=end,
        fetch_start=anchor - timedelta(days=LOOKBACK_DAYS[effective]),
        warnings=tuple(warnings),
    )


__all__ = [
    "DEFAULT_LOOKBACK",
    "LEGACY_HISTORY_DAYS",
    "LOOKBACK_DAYS",
    "OvdvHistoryRequest",
    "ovdv_history_request",
]
