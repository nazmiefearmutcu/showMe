"""ECST overlays: multi-series compare list and NBER recession periods.

Pure helpers plus one keyless-capable fetch. The recession periods come from
FRED ``USREC`` (a monthly 0/1 flag: 1 = the month sits inside a US recession).
A run of consecutive 1-months becomes one period that starts on the first day of
its first month and ends on the last day of its last month. Missing observations
break a run; they are never bridged. When USREC cannot be read the response says
so; no shading is invented.
"""

from __future__ import annotations

import asyncio
import re
from typing import Any

import pandas as pd

MAX_COMPARE_SERIES = 4
RECESSION_SERIES_ID = "USREC"
RECESSION_SOURCE = "FRED USREC (NBER-dated recessions)"

_SERIES_ID_RE = re.compile(r"^[A-Z0-9_]{1,40}$")


def parse_compare_series(value: Any, *, main_sid: str, single_compare: str | None = None) -> list[str]:
    """Return the extra FRED ids for ``compare_series`` (comma separated).

    The main series and the single ``compare_with`` id are dropped (they are
    already plotted), duplicates collapse, and the order is kept. An invalid id
    or more than ``MAX_COMPARE_SERIES`` ids raises ``ValueError`` so the caller
    reports an explicit input error.
    """
    text = str(value or "").strip()
    if not text:
        return []
    taken = {str(main_sid or "").upper()}
    if single_compare:
        taken.add(str(single_compare).strip().upper())
    out: list[str] = []
    for part in text.split(","):
        sid = part.strip().upper()
        if not sid:
            continue
        if not _SERIES_ID_RE.match(sid):
            raise ValueError(
                f"unsupported compare_series id {part.strip()!r}: use FRED series ids such as GDPC1"
            )
        if sid in taken or sid in out:
            continue
        out.append(sid)
    if len(out) > MAX_COMPARE_SERIES:
        raise ValueError(
            f"compare_series takes at most {MAX_COMPARE_SERIES} ids, got {len(out)}"
        )
    return out


def _month_frame(frame: pd.DataFrame) -> pd.DataFrame:
    """Date/value frame with missing values dropped and rows sorted by date."""
    if frame is None or frame.empty or "value" not in frame.columns:
        return pd.DataFrame(columns=["date", "value"])
    data = frame.reset_index() if "date" not in frame.columns else frame.copy()
    data = data[["date", "value"]].copy()
    data["date"] = pd.to_datetime(data["date"], errors="coerce")
    data["value"] = pd.to_numeric(data["value"], errors="coerce")
    data = data.dropna(subset=["date", "value"]).sort_values("date")
    return data.reset_index(drop=True)


def recession_periods(frame: pd.DataFrame) -> list[dict[str, str]]:
    """Contiguous recession runs from a monthly USREC frame.

    Each period is ``{"start": "YYYY-MM-DD", "end": "YYYY-MM-DD"}``: the first day
    of the first recession month through the last day of the last one. A month
    that is missing from the series ends the run.
    """
    data = _month_frame(frame)
    if data.empty:
        return []
    flagged = sorted({d.to_period("M") for d, v in zip(data["date"], data["value"]) if v >= 0.5})
    periods: list[dict[str, str]] = []
    run_first = None
    run_last = None
    for month in flagged:
        if run_last is not None and month == run_last + 1:
            run_last = month
            continue
        if run_first is not None:
            periods.append(_period_dict(run_first, run_last))
        run_first = month
        run_last = month
    if run_first is not None:
        periods.append(_period_dict(run_first, run_last))
    return periods


def _period_dict(first: pd.Period, last: pd.Period) -> dict[str, str]:
    return {
        "start": first.start_time.strftime("%Y-%m-%d"),
        "end": last.end_time.normalize().strftime("%Y-%m-%d"),
    }


def _unavailable(reason: str) -> dict[str, Any]:
    return {
        "status": "unavailable",
        "source": RECESSION_SOURCE,
        "reason": reason,
        "as_of": None,
        "periods": [],
        "last_period": None,
    }


def recessions_wanted(params: dict[str, Any]) -> bool:
    """Recession shading is on unless the caller sends ``recessions=off``."""
    raw = params.get("recessions", "on")
    if isinstance(raw, bool):
        return raw
    return str(raw if raw is not None else "on").strip().lower() not in {"0", "false", "no", "off"}


def recessions_skipped() -> dict[str, Any]:
    """The state for a request that turned shading off: USREC is not read, and nothing is shaded."""
    return {
        "status": "off",
        "source": RECESSION_SOURCE,
        "reason": "recession shading is off, so USREC was not read",
        "as_of": None,
        "periods": [],
        "last_period": None,
    }


async def fetch_recessions(fred: Any, *, start_date: str | None, timeout: float) -> dict[str, Any]:
    """Recession periods overlapping the window, or an explicit unavailable state.

    USREC is read from its full history (about one thousand monthly rows, so cheap):
    a recession that began before the window must keep its true start date, not the
    window's first month. The window filter is applied to the periods afterwards.
    """
    if fred is None:
        return _unavailable("no FRED source is configured, so recession dates are unavailable")
    try:
        frame = await asyncio.wait_for(
            fred.series(RECESSION_SERIES_ID, start=None), timeout=timeout
        )
    except Exception as exc:  # noqa: BLE001 - any failure is reported as unavailable
        return _unavailable(f"{RECESSION_SERIES_ID} unavailable: {str(exc) or type(exc).__name__}")
    data = _month_frame(frame)
    if data.empty:
        return _unavailable(f"{RECESSION_SERIES_ID} returned no observations")
    as_of = data["date"].iloc[-1].strftime("%Y-%m-%d")
    periods = recession_periods(frame)
    if start_date:
        periods = [p for p in periods if p["end"] >= start_date]
    return {
        "status": "ok",
        "source": RECESSION_SOURCE,
        "reason": None,
        "as_of": as_of,
        "periods": periods,
        "last_period": periods[-1] if periods else None,
    }
