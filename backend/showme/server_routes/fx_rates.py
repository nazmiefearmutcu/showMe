"""Read-only FX reference rates: GET /api/fx/rates.

Source: the ECB euro reference rates (free, keyless) through the existing
``ECBAdapter``. Every rate is "units of currency per 1 EUR" as published, with
the fixing date it was published for, so the client can judge staleness.

Honesty: a currency the ECB did not return is listed under ``missing`` with a
null rate, never zero. When no currency can be fetched, ``state`` is
``unavailable`` and ``error`` says why. Results are cached in memory for six
hours when every currency came back. A result with a missing currency or an
outage is not cached, so the next request retries (the ECB publishes once per
working day).
"""

from __future__ import annotations

import asyncio
import re
import time
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException, Query

from . import AppDeps

SOURCE = "ECB"
DEFAULT_CURRENCIES = ("USD", "GBP", "JPY", "CHF", "CAD", "AUD", "CNY", "TRY")
MAX_CURRENCIES = 20
CACHE_TTL_SECONDS = 6 * 60 * 60
LOOKBACK_DAYS = 14
_CODE_RE = re.compile(r"^[A-Z]{3}$")

_adapter: Any = None
_cache: dict[str, tuple[float, dict[str, Any]]] = {}


def clear_cache() -> None:
    _cache.clear()


def _get_adapter() -> Any:
    global _adapter
    if _adapter is None:
        from showme.engine.data_sources.fx.ecb_adapter import ECBAdapter

        _adapter = ECBAdapter()
    return _adapter


async def _fetch_euro_rate(currency: str) -> tuple[float, str] | None:
    """(units of ``currency`` per 1 EUR, ISO fixing date) or None when missing."""
    # Only a recent window is requested: the ECB series runs back to 1999 and
    # the latest fixing is all that is shown.
    start = (datetime.now(UTC).date() - timedelta(days=LOOKBACK_DAYS)).isoformat()
    df = await _get_adapter().euro_rate(currency, start=start)
    if df is None or getattr(df, "empty", True) or "value" not in df.columns:
        return None
    df = df.sort_index()
    value = float(df["value"].iloc[-1])
    stamp = df.index[-1]
    if value != value or value <= 0:  # NaN or non-positive: not a usable rate
        return None
    as_of = stamp.date().isoformat() if hasattr(stamp, "date") else str(stamp)[:10]
    return value, as_of


def parse_currencies(raw: str | None) -> list[str]:
    if not raw:
        return list(DEFAULT_CURRENCIES)
    codes = [c.strip().upper() for c in raw.split(",") if c.strip()]
    if not codes:
        return list(DEFAULT_CURRENCIES)
    if len(codes) > MAX_CURRENCIES:
        raise ValueError(f"at most {MAX_CURRENCIES} currencies")
    bad = [c for c in codes if not _CODE_RE.match(c)]
    if bad:
        raise ValueError(f"not an ISO 4217 code: {bad[0]}")
    return list(dict.fromkeys(codes))


async def build_rates(currencies: list[str]) -> dict[str, Any]:
    key = ",".join(currencies)
    now = time.monotonic()
    hit = _cache.get(key)
    if hit and now - hit[0] < CACHE_TTL_SECONDS:
        return hit[1]

    async def one(code: str) -> tuple[str, tuple[float, str] | None, str | None]:
        if code == "EUR":
            return code, (1.0, datetime.now(UTC).date().isoformat()), None
        try:
            return code, await _fetch_euro_rate(code), None
        except Exception as exc:  # noqa: BLE001 - provider errors become a state
            return code, None, str(exc) or type(exc).__name__

    results = await asyncio.gather(*(one(c) for c in currencies))
    rates: dict[str, dict[str, Any]] = {}
    missing: list[str] = []
    errors: list[str] = []
    for code, got, err in results:
        if got is None:
            missing.append(code)
            if err:
                errors.append(f"{code}: {err}")
            continue
        rates[code] = {"rate": got[0], "as_of": got[1]}

    # EUR is the base, not a fixing: its "as of" is the fixing of the other rates, never
    # today's date. Otherwise an outdated table would look fresh to the client.
    as_of_values = [r["as_of"] for code, r in rates.items() if code != "EUR"]
    fixing_date = max(as_of_values) if as_of_values else None
    if "EUR" in rates:
        rates["EUR"]["as_of"] = fixing_date
    if rates:
        state = "ok" if not missing else "partial"
        error = None
    else:
        state = "unavailable"
        error = "; ".join(errors) or "the ECB returned no rates"
    payload: dict[str, Any] = {
        "source": SOURCE,
        "base": "EUR",
        "state": state,
        "error": error,
        "as_of": fixing_date,
        "fetched_at": datetime.now(UTC).isoformat(),
        "rates": rates,
        "missing": missing,
    }
    # Only a complete ok result is cached. A provider outage or a partial table
    # is retried on the next request instead of being held for six hours.
    if state == "ok":
        _cache[key] = (now, payload)
    return payload


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    @router.get("/api/fx/rates")
    async def get_fx_rates(
        currencies: str | None = Query(default=None, max_length=200),
    ) -> dict[str, Any]:
        try:
            codes = parse_currencies(currencies)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return await build_rates(codes)

    app.include_router(router)
