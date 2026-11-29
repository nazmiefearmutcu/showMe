"""FRED-linked risk-free rate for the pricing explorer.

Only an allowlisted set of Treasury constant-maturity series is accepted, so the explorer
never becomes a general FRED proxy. The keyless fredgraph CSV is used (see the FRED adapter);
the latest non-missing observation is returned as a decimal rate (FRED quotes percent).

A provider failure is a named state with ``rate: None``. A missing observation is never a zero.
"""

from __future__ import annotations

import math
from datetime import UTC, datetime
from typing import Any

from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer import fred

# Allowlisted FRED series: id -> label. All are percent-quoted yields.
FRED_RATE_SERIES: dict[str, str] = {
    "DGS3MO": "3-month Treasury constant maturity",
    "DGS2": "2-year Treasury constant maturity",
    "DGS10": "10-year Treasury constant maturity",
}
DEFAULT_RATE_SERIES = "DGS3MO"
STATUS_OK = "ok"


def _latest(observations: list[dict[str, Any]]) -> tuple[str, float] | None:
    for row in reversed(observations):
        value = row.get("value")
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
            return str(row.get("date")), float(value)
    return None


async def latest_rate(series_id: str) -> dict[str, Any]:
    """Return the latest allowlisted FRED yield as a decimal rate, with its source and date."""
    as_of = datetime.now(UTC).isoformat()
    sid = (series_id or "").strip().upper()
    if sid not in FRED_RATE_SERIES:
        return {
            "status": "input_error", "series": sid, "rate": None, "percent": None, "date": None,
            "label": None, "source": fred.SOURCE, "as_of": as_of,
            "reason": "Pick one of the allowed FRED series: " + ", ".join(FRED_RATE_SERIES) + ".",
        }
    try:
        result = await fred.fetch_series(sid, start=None)
    except common.ProviderError as exc:
        return {
            "status": exc.state if exc.state in {"rate_limited", "key_missing", "not_found", "empty"} else "provider_unavailable",
            "series": sid, "rate": None, "percent": None, "date": None, "label": FRED_RATE_SERIES[sid],
            "source": fred.SOURCE, "as_of": as_of,
            "reason": exc.message + (" " + exc.next_action if exc.next_action else ""),
        }
    except Exception as exc:  # noqa: BLE001 - a network failure is a named state, not a zero
        return {
            "status": "provider_unavailable", "series": sid, "rate": None, "percent": None, "date": None,
            "label": FRED_RATE_SERIES[sid], "source": fred.SOURCE, "as_of": as_of,
            "reason": f"FRED could not be reached: {exc}",
        }
    latest = _latest(result.series.get("observations") or [])
    if latest is None:
        return {
            "status": "needs_input", "series": sid, "rate": None, "percent": None, "date": None,
            "label": FRED_RATE_SERIES[sid], "source": result.source, "as_of": as_of,
            "reason": "FRED has no usable observation for this series yet.",
        }
    date, percent = latest
    return {
        "status": STATUS_OK, "series": sid, "rate": percent / 100.0, "percent": percent, "date": date,
        "label": FRED_RATE_SERIES[sid], "source": result.source, "as_of": as_of, "reason": None,
    }


__all__ = ["DEFAULT_RATE_SERIES", "FRED_RATE_SERIES", "latest_rate"]
