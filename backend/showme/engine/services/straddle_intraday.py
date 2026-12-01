"""Intraday short-ATM-straddle run: real underlying bars, real chain IV, the straddle simulator.

Inputs come from two keyless sources and are never fabricated:

* underlying 5-minute bars through ``YFinanceAdapter.fetch`` (Yahoo chart endpoint);
* the option chain snapshot through the OMON chain fetcher, from which the ATM implied
  vol is the mean of the call and put implied vols at the listed strike nearest spot.

Missing inputs are reported by name in ``missing`` with status ``needs_input``; a
provider failure is ``provider_unavailable``; too few usable bars is
``insufficient_bars`` (passed through from the simulator). The simulation itself is
``simulate_short_straddle`` and its MODEL_LABEL is returned verbatim with every result.
"""

from __future__ import annotations

import math
import re
from datetime import UTC, datetime, timedelta
from typing import Any, Awaitable, Callable

from showme.engine.core.base_data_source import DataKind, DataRequest
from zoneinfo import ZoneInfo

from showme.engine.services.straddle_sim import MODEL_LABEL, simulate_short_straddle

SOURCE_BARS = "yfinance intraday 5m bars (keyless Yahoo chart endpoint)"
SOURCE_CHAIN = "yfinance option chain snapshot (keyless; implied vols as listed)"
BAR_INTERVAL = "5m"
MAX_WINDOW_DAYS = 5
WINDOW_DAYS_DEFAULT = 1
THRESHOLD_DEFAULT = 0.01
THRESHOLD_RANGE = (0.001, 0.2)
SLIPPAGE_DEFAULT = 0.0
SLIPPAGE_RANGE = (0.0, 0.05)
RATE_DEFAULT = 0.04
DIVIDEND_DEFAULT = 0.0

# Listed US equity options stop trading at 16:00 US Eastern on the expiry date. Same-day (0DTE)
# expiries are valid for an intraday run, so the clock is the expiry close instant, not a day count.
EXPIRY_TZ = "America/New_York"
EXPIRY_CLOSE_HOUR = 16
YEAR_SECONDS = 365.0 * 86400.0

BarsLoader = Callable[[str, int, datetime], Awaitable[list[dict[str, Any]]]]
ChainLoader = Callable[[str, str | None], Awaitable[dict[str, Any]]]


def _finite_pos(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) and v > 0 else None


def atm_iv(calls: list[dict[str, Any]], puts: list[dict[str, Any]], spot: float | None) -> dict[str, Any] | None:
    """Mean call and put implied vol at the listed strike nearest spot. None when no strike has a valid IV."""
    if spot is None or not math.isfinite(spot) or spot <= 0:
        return None
    by_strike: dict[float, dict[str, float]] = {}
    for side, rows in (("call", calls), ("put", puts)):
        for row in rows or []:
            strike = _finite_pos(row.get("strike"))
            vol = _finite_pos(row.get("impliedVolatility"))
            if strike is None or vol is None:
                continue
            by_strike.setdefault(strike, {})[side] = vol
    if not by_strike:
        return None
    strike = min(by_strike, key=lambda k: (abs(k - spot), k))
    sides = by_strike[strike]
    vol = sum(sides.values()) / len(sides)
    return {"strike": strike, "iv": vol, "sides": sorted(sides.keys())}


def bars_from_frame(frame: Any) -> list[dict[str, Any]]:
    """Close-price bars with ISO timestamps from a yfinance-style frame; missing closes are dropped."""
    out: list[dict[str, Any]] = []
    if frame is None or getattr(frame, "empty", True) or "close" not in getattr(frame, "columns", []):
        return out
    for stamp, close in zip(frame.index, frame["close"].tolist()):
        value = _finite_pos(close)
        if value is None:
            continue
        ts = stamp.to_pydatetime() if hasattr(stamp, "to_pydatetime") else stamp
        if isinstance(ts, datetime):
            if ts.tzinfo is None:
                ts = ts.replace(tzinfo=UTC)
            out.append({"ts": ts.astimezone(UTC).isoformat(), "close": value})
    return out


def expiry_close(expiry: str | None) -> datetime | None:
    """The UTC instant of the listed expiry close (16:00 US Eastern); None for a missing or bad date."""
    if not expiry or not EXPIRY_RE.match(expiry):
        return None
    try:
        day = datetime.strptime(expiry, "%Y-%m-%d").date()
    except ValueError:
        return None
    local = datetime(day.year, day.month, day.day, EXPIRY_CLOSE_HOUR, 0, tzinfo=ZoneInfo(EXPIRY_TZ))
    return local.astimezone(UTC)


def _parse_bar_ts(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or not raw:
        return None
    try:
        stamp = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    return stamp if stamp.tzinfo is not None else stamp.replace(tzinfo=UTC)


async def load_bars_yahoo(symbol: str, window_days: int, as_of: datetime) -> list[dict[str, Any]]:
    """Intraday 5m bars for the window ending at ``as_of`` through the yfinance adapter."""
    from showme.engine.data_sources.equity.yfinance_adapter import YFinanceAdapter

    start = as_of - timedelta(days=window_days)
    req = DataRequest(kind=DataKind.OHLCV, symbols=[symbol], interval=BAR_INTERVAL, start=start, end=as_of)
    frame = await YFinanceAdapter().fetch(req)
    return bars_from_frame(frame)


async def load_chain_yahoo(symbol: str, expiry: str | None) -> dict[str, Any]:
    """Chain snapshot for one expiry through the OMON chain fetcher (blocking call run in a thread)."""
    import asyncio

    from showme.engine.functions.derivative.omon import _fetch_chain_sync

    return await asyncio.to_thread(_fetch_chain_sync, symbol, expiry)


SYMBOL_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9.\-^=]{0,19}$")
EXPIRY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _float_in(name: str, raw: str | None, default: float, low: float, high: float) -> tuple[float | None, str | None]:
    if raw is None or raw.strip() == "":
        return default, None
    try:
        value = float(raw)
    except ValueError:
        return None, f"{name} must be a number."
    if not math.isfinite(value) or value < low or value > high:
        return None, f"{name} must be between {low:g} and {high:g}."
    return value, None


def parse_straddle_query(
    symbol: str,
    expiry: str | None,
    threshold: str | None,
    slippage_pct: str | None,
    window_days: str | None,
    as_of: str | None,
    rate: str | None,
    dividend: str | None,
) -> tuple[dict[str, Any], list[dict[str, str]]]:
    errors: list[dict[str, str]] = []
    sym = (symbol or "").strip().upper()
    if not SYMBOL_RE.match(sym):
        errors.append({"param": "symbol", "message": "Symbol is required (letters, digits, dot, dash)."})
    exp = (expiry or "").strip() or None
    if exp is not None and not EXPIRY_RE.match(exp):
        errors.append({"param": "expiry", "message": "Expiry must be YYYY-MM-DD."})
    thr, err = _float_in("threshold", threshold, THRESHOLD_DEFAULT, *THRESHOLD_RANGE)
    if err:
        errors.append({"param": "threshold", "message": err})
    slip, err = _float_in("slippage_pct", slippage_pct, SLIPPAGE_DEFAULT, *SLIPPAGE_RANGE)
    if err:
        errors.append({"param": "slippage_pct", "message": err})
    days_f, err = _float_in("window_days", window_days, WINDOW_DAYS_DEFAULT, 1, MAX_WINDOW_DAYS)
    if err:
        errors.append({"param": "window_days", "message": err})
    r, err = _float_in("rate", rate, RATE_DEFAULT, -0.2, 1.0)
    if err:
        errors.append({"param": "rate", "message": err})
    q, err = _float_in("dividend", dividend, DIVIDEND_DEFAULT, -0.2, 1.0)
    if err:
        errors.append({"param": "dividend", "message": err})
    when = datetime.now(UTC)
    if as_of and as_of.strip():
        try:
            parsed = datetime.fromisoformat(as_of.strip().replace("Z", "+00:00"))
            when = parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)
        except ValueError:
            errors.append({"param": "as_of", "message": "as_of must be an ISO-8601 timestamp."})
    params = {
        "symbol": sym,
        "expiry": exp,
        "threshold": thr,
        "slippage_pct": slip,
        "window_days": int(days_f) if days_f is not None else None,
        "as_of": when,
        "rate": r,
        "dividend": q,
    }
    return params, errors


def _window(as_of: datetime, window_days: int) -> tuple[datetime, datetime]:
    return as_of - timedelta(days=window_days), as_of


def _base(symbol: str, expiry: str | None, as_of: datetime, window_days: int) -> dict[str, Any]:
    return {
        "symbol": symbol,
        "expiry": expiry,
        "as_of": as_of.isoformat(),
        "window_days": window_days,
        "bar_interval": BAR_INTERVAL,
        "model": MODEL_LABEL,
        "sources": {"bars": SOURCE_BARS, "chain": SOURCE_CHAIN},
        "pnl": [],
        "trades": [],
        "summary": None,
        "missing": [],
        "warnings": [],
    }


async def run_straddle(
    symbol: str,
    *,
    expiry: str | None,
    threshold: float,
    slippage_pct: float,
    window_days: int,
    as_of: datetime,
    rate: float,
    dividend: float,
    bars_loader: BarsLoader | None = None,
    chain_loader: ChainLoader | None = None,
) -> dict[str, Any]:
    """Run the simulator on real inputs. Every missing input is named in ``missing``."""
    bars_loader = bars_loader or load_bars_yahoo
    chain_loader = chain_loader or load_chain_yahoo
    out = _base(symbol, expiry, as_of, window_days)
    start, end = _window(as_of, window_days)
    try:
        bars = await bars_loader(symbol, window_days, end)
    except Exception as exc:  # noqa: BLE001 - provider outages become a named state
        return {**out, "status": "provider_unavailable", "reason": f"Intraday bars could not be loaded: {exc}",
                "missing": [f"intraday {BAR_INTERVAL} bars for {symbol} ({start.date()} to {end.date()})"]}
    if not bars:
        return {**out, "status": "needs_input", "reason": "No intraday underlying bars were returned for this window.",
                "missing": [f"intraday {BAR_INTERVAL} bars for {symbol} over the last {window_days} day(s)"]}
    try:
        chain = await chain_loader(symbol, expiry)
    except Exception as exc:  # noqa: BLE001
        return {**out, "status": "provider_unavailable", "reason": f"The option chain could not be loaded: {exc}",
                "missing": [f"option chain for {symbol}" + (f" expiry {expiry}" if expiry else "")]}
    resolved_expiry = chain.get("expiry") or expiry
    out["expiry"] = resolved_expiry
    spot = _finite_pos(chain.get("spot")) or bars[-1]["close"]
    atm = atm_iv(chain.get("calls") or [], chain.get("puts") or [], spot)
    if atm is None:
        return {**out, "status": "needs_input",
                "reason": "The chain has no listed strike with a usable implied vol for this expiry.",
                "missing": [f"ATM implied vol for {symbol} expiry {resolved_expiry or 'unknown'}"]}
    close = expiry_close(resolved_expiry)
    if close is None or close <= end:
        return {**out, "status": "needs_input",
                "reason": "The expiry has no listed close after the window end (16:00 US Eastern).",
                "missing": [f"a future expiry date for {symbol} (YYYY-MM-DD)"]}
    first_ts = _parse_bar_ts(bars[0].get("ts"))
    if first_ts is None or close <= first_ts:
        return {**out, "status": "needs_input",
                "reason": "The expiry closes before the first bar of the window.",
                "missing": [f"an expiry on or after the first bar for {symbol}"]}
    # The simulator counts time from its first bar, so it is given the time left at that bar;
    # the reported time to expiry is measured at the window end.
    t_end = (close - end).total_seconds() / YEAR_SECONDS
    t_first = (close - first_ts).total_seconds() / YEAR_SECONDS
    dte = (close.astimezone(UTC).date() - end.astimezone(UTC).date()).days
    if resolved_expiry and expiry and resolved_expiry != expiry:
        out["warnings"] = [f"Expiry {expiry} is not listed; the nearest listed expiry {resolved_expiry} is used."]
    result = simulate_short_straddle(
        bars,
        iv=atm["iv"],
        time_to_expiry_years=t_first,
        risk_free=rate,
        dividend_yield=dividend,
        threshold=threshold,
        slippage_pct=slippage_pct,
    )
    status = result.get("status", "error")
    payload = {
        **out,
        "status": status,
        "reason": result.get("reason"),
        "iv": atm["iv"],
        "atm_strike": atm["strike"],
        "iv_sides": atm["sides"],
        "spot": spot,
        "time_to_expiry_years": t_end,
        "days_to_expiry": dte,
        "rate": rate,
        "dividend_yield": dividend,
        "bars_used": len(bars),
        "skipped_bars": result.get("skipped_bars", 0),
        "pnl": result.get("pnl", []),
        "trades": result.get("trades", []),
        "summary": result.get("summary"),
    }
    if status == "insufficient_bars":
        payload["missing"] = [f"at least two valid timestamped {BAR_INTERVAL} bars for {symbol}"]
    return payload
