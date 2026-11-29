"""One-year daily closes for PORT holdings, cached in process, and the risk
block that PORT derives from them.

Sources: the free yfinance adapter (daily OHLCV, no key). Nothing here invents
history: a symbol with no provider answer has no series, and every metric that
needs the series is reported as ``None`` with a reason rather than a zero.

The risk figures apply the book's CURRENT weights to the past year of returns
("current-weight back-cast"). That is a standard risk read of today's book, not
a record of what the book actually held, and the block says so.
"""

from __future__ import annotations

import asyncio
import math
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable

import numpy as np
import pandas as pd

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.instrument import AssetClass, Instrument

HISTORY_DAYS = 380          # calendar days requested; ~252 trading sessions remain
WINDOW_DAYS = 365           # the one-year window used for every metric
SPARK_POINTS = 252          # trading sessions kept per holding for the sparkline
TRADING_DAYS = 252
TTL_SECONDS = 6 * 3600
BENCHMARK = "SPY"
RISK_SOURCE = "yfinance daily closes; current weights applied to the past year (back-cast)"

_CACHE: dict[str, tuple[float, pd.DataFrame]] = {}


def clear_cache() -> None:
    """Drop every cached history (tests and manual reset)."""
    _CACHE.clear()


def _key(instrument: Instrument) -> str:
    return f"{instrument.asset_class.value}:{str(instrument.symbol).upper()}"


def normalize_frame(frame: Any) -> pd.DataFrame:
    """Tz-naive daily frame with ``close`` and ``dividends`` columns, one row per date."""
    if frame is None or not isinstance(frame, pd.DataFrame) or frame.empty or "close" not in frame.columns:
        return pd.DataFrame(columns=["close", "dividends"], dtype=float)
    out = pd.DataFrame(index=pd.to_datetime(frame.index, errors="coerce"))
    close = pd.to_numeric(frame["close"], errors="coerce").to_numpy(dtype=float)
    out["close"] = close
    if "dividends" in frame.columns:
        out["dividends"] = pd.to_numeric(frame["dividends"], errors="coerce").fillna(0.0).to_numpy(dtype=float)
    else:
        out["dividends"] = 0.0
    try:
        out.index = out.index.tz_convert(None)  # type: ignore[union-attr]
    except (AttributeError, TypeError):
        try:
            out.index = out.index.tz_localize(None)  # type: ignore[union-attr]
        except (AttributeError, TypeError):
            pass
    out.index = pd.DatetimeIndex(out.index).normalize()
    out = out[~out.index.isna()]
    out = out[np.isfinite(out["close"].to_numpy()) & (out["close"].to_numpy() > 0)]
    out = out[~out.index.duplicated(keep="last")].sort_index()
    return out


async def _fetch_one(deps: Any, instrument: Instrument, timeout: float,
                     days: int = HISTORY_DAYS) -> pd.DataFrame:
    start = datetime.now(timezone.utc) - timedelta(days=days)
    frame = await asyncio.wait_for(
        deps.yfinance.fetch(DataRequest(
            kind=DataKind.OHLCV,
            instrument=instrument,
            start=start,
            interval="1d",
            extra={"timeout": timeout},
        )),
        timeout=timeout + 1,
    )
    return normalize_frame(frame)


async def fetch_histories(
    deps: Any,
    instruments: Iterable[Instrument],
    *,
    timeout: float = 6.0,
    now: float | None = None,
) -> tuple[dict[str, pd.DataFrame], dict[str, str]]:
    """Daily frames keyed by upper-cased symbol, plus a reason for every symbol that has none.

    Cached per asset class and symbol for ``TTL_SECONDS``. A failed or empty answer
    is not cached, so the next poll retries it.
    """
    stamp = time.monotonic() if now is None else now
    frames: dict[str, pd.DataFrame] = {}
    errors: dict[str, str] = {}
    pending: list[Instrument] = []
    seen: set[str] = set()
    for inst in instruments:
        sym = str(inst.symbol).upper()
        if sym in seen:
            continue
        seen.add(sym)
        hit = _CACHE.get(_key(inst))
        if hit is not None and stamp - hit[0] < TTL_SECONDS:
            frames[sym] = hit[1]
        else:
            pending.append(inst)
    if not pending:
        return frames, errors
    if deps is None or getattr(deps, "yfinance", None) is None:
        for inst in pending:
            errors[str(inst.symbol).upper()] = "yfinance adapter is not configured"
        return frames, errors

    async def _one(inst: Instrument) -> tuple[Instrument, pd.DataFrame | None, str | None]:
        try:
            frame = await _fetch_one(deps, inst, timeout)
            return inst, frame, None
        except Exception as exc:  # noqa: BLE001 - every provider failure becomes a reason
            return inst, None, f"{type(exc).__name__}: {str(exc)[:120] or 'no answer'}"

    try:
        results = await asyncio.wait_for(
            asyncio.gather(*(_one(i) for i in pending)), timeout=timeout + 2
        )
    except asyncio.TimeoutError:
        for inst in pending:
            errors[str(inst.symbol).upper()] = "price history request timed out"
        return frames, errors
    for inst, frame, problem in results:
        sym = str(inst.symbol).upper()
        if problem is not None or frame is None or frame.empty:
            errors[sym] = problem or "provider returned no daily closes"
            continue
        _CACHE[_key(inst)] = (stamp, frame)
        frames[sym] = frame
    return frames, errors


async def fetch_histories_long(
    deps: Any,
    instruments: Iterable[Instrument],
    *,
    days: int,
    timeout: float = 10.0,
) -> tuple[dict[str, pd.DataFrame], dict[str, str]]:
    """Daily frames over a longer lookback (uncached: used by slower, less frequent analyses).

    Same honesty rules as ``fetch_histories``: a failed symbol is a reason, never a zero.
    """
    frames: dict[str, pd.DataFrame] = {}
    errors: dict[str, str] = {}
    seen: set[str] = set()
    todo: list[Instrument] = []
    for inst in instruments:
        sym = str(inst.symbol).upper()
        if sym not in seen:
            seen.add(sym)
            todo.append(inst)
    if not todo:
        return frames, errors
    if deps is None or getattr(deps, "yfinance", None) is None:
        return frames, {str(i.symbol).upper(): "yfinance adapter is not configured" for i in todo}

    async def _one(inst: Instrument) -> tuple[str, pd.DataFrame | None, str | None]:
        sym = str(inst.symbol).upper()
        try:
            return sym, await _fetch_one(deps, inst, timeout, days=days), None
        except Exception as exc:  # noqa: BLE001 - a provider failure becomes a reason
            return sym, None, f"{type(exc).__name__}: {str(exc)[:120] or 'no answer'}"

    results = await asyncio.gather(*(_one(i) for i in todo))
    for sym, frame, problem in results:
        if problem is not None or frame is None or frame.empty:
            errors[sym] = problem or "provider returned no daily closes"
        else:
            frames[sym] = frame
    return frames, errors


def _window(frame: pd.DataFrame, days: int = WINDOW_DAYS) -> pd.DataFrame:
    if frame.empty:
        return frame
    last = frame.index.max()
    return frame[frame.index >= last - pd.Timedelta(days=days)]


def _daily_returns(closes: pd.Series) -> pd.Series:
    return closes.pct_change().dropna()


def _finite(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _metric(value: float | None, n: int, reason: str | None = None, **extra: Any) -> dict[str, Any]:
    out: dict[str, Any] = {"value": value, "n": int(n), "reason": None if value is not None else reason}
    out.update(extra)
    return out


def sparkline_for(frame: pd.DataFrame | None) -> dict[str, Any]:
    """Last ``SPARK_POINTS`` closes of the one-year window, with their dates; ``values`` is None when missing."""
    if frame is None or frame.empty:
        return {"values": None, "from": None, "to": None, "n": 0,
                "reason": "no daily closes returned for this symbol"}
    win = _window(frame).tail(SPARK_POINTS)
    if len(win) < 2:
        return {"values": None, "from": None, "to": None, "n": int(len(win)),
                "reason": "fewer than two daily closes in the window"}
    return {
        "values": [round(float(v), 6) for v in win["close"].to_numpy()],
        "from": win.index[0].date().isoformat(),
        "to": win.index[-1].date().isoformat(),
        "n": int(len(win)),
        "reason": None,
    }


def concentration(market_values: dict[str, float]) -> dict[str, Any]:
    """HHI and effective number of holdings over the absolute market values (no history needed)."""
    gross = {k: abs(v) for k, v in market_values.items() if v is not None and math.isfinite(v) and v != 0}
    total = sum(gross.values())
    if not gross or total <= 0:
        return {"hhi": _metric(None, len(gross), "no priced holding to measure concentration"),
                "effective_n": _metric(None, len(gross), "no priced holding to measure concentration")}
    hhi = sum((v / total) ** 2 for v in gross.values()) * 10000.0
    return {
        "hhi": _metric(hhi, len(gross)),
        "effective_n": _metric(10000.0 / hhi, len(gross)),
    }


def risk_block(
    *,
    weights: dict[str, float],
    gross_mv: dict[str, float],
    frames: dict[str, pd.DataFrame],
    benchmark: pd.DataFrame | None,
    as_of: str,
) -> dict[str, Any]:
    """Risk KPIs from the past year of closes, weighted by the current book.

    ``weights`` are signed base-currency market values per symbol (only their ratios
    matter); ``gross_mv`` is the same book for the denominator. Only symbols with a usable history are used; the rest show up in
    ``missing_symbols`` and lower ``coverage_pct``. Metrics need enough observations
    and return ``None`` with a reason below that threshold.
    """
    total_gross = sum(abs(v) for v in gross_mv.values() if v is not None)
    covered = [s for s in weights if s in frames and not _window(frames[s]).empty]
    missing = sorted(s for s in weights if s not in covered)
    covered_gross = sum(abs(gross_mv.get(s, 0.0)) for s in covered)
    coverage = (covered_gross / total_gross * 100.0) if total_gross > 0 else None
    out: dict[str, Any] = {
        "as_of": as_of,
        "window_days": WINDOW_DAYS,
        "benchmark": BENCHMARK,
        "source": RISK_SOURCE,
        "fx_basis": "returns are in each holding's trading currency; currency moves are not in the series",
        "coverage_pct": coverage,
        "covered_symbols": sorted(covered),
        "missing_symbols": missing,
        "n_obs": 0,
        "from": None,
        "to": None,
        "metrics": {},
    }
    cc = concentration(gross_mv)
    out["metrics"].update(cc)
    no_sleeve = "no holding has a usable one-year history"
    if not covered or covered_gross <= 0:
        for key in ("sharpe", "beta", "max_drawdown", "vol_30d", "var_1d_95"):
            out["metrics"][key] = _metric(None, 0, no_sleeve)
        return out

    closes = pd.DataFrame({s: _window(frames[s])["close"] for s in covered}).sort_index()
    returns = closes.pct_change().dropna(how="any")
    if returns.empty:
        for key in ("sharpe", "beta", "max_drawdown", "vol_30d", "var_1d_95"):
            out["metrics"][key] = _metric(None, 0, "holdings do not share enough common trading days")
        return out
    raw = np.array([weights[s] for s in covered], dtype=float)
    gross_cov = float(np.abs(raw).sum())
    if gross_cov <= 0:
        for key in ("sharpe", "beta", "max_drawdown", "vol_30d", "var_1d_95"):
            out["metrics"][key] = _metric(None, 0, no_sleeve)
        return out
    # Normalise to the covered sleeve so the series is that sleeve's own return.
    port = pd.Series(returns.to_numpy() @ (raw / gross_cov), index=returns.index)
    n = int(port.size)
    out["n_obs"] = n
    out["from"] = port.index[0].date().isoformat()
    out["to"] = port.index[-1].date().isoformat()
    sleeve_mv = covered_gross

    std = float(port.std(ddof=1)) if n > 1 else 0.0
    mean = float(port.mean()) if n else 0.0
    sharpe_reason = f"needs at least 60 common trading days (have {n})"
    if n >= 60 and std > 0:
        sharpe = mean * TRADING_DAYS / (std * math.sqrt(TRADING_DAYS))
        out["metrics"]["sharpe"] = _metric(sharpe, n, rf="0%")
    else:
        out["metrics"]["sharpe"] = _metric(None, n, sharpe_reason)

    if n >= 20:
        vol = float(port.tail(30).std(ddof=1)) * math.sqrt(TRADING_DAYS)
        out["metrics"]["vol_30d"] = _metric(vol, min(n, 30))
    else:
        out["metrics"]["vol_30d"] = _metric(None, n, f"needs at least 20 trading days (have {n})")

    if n >= 2:
        # Equity starts at 1.0 before the first return, so a fall on day one counts.
        cum = pd.Series(np.concatenate([[1.0], (1.0 + port.to_numpy()).cumprod()]))
        drawdown = cum / cum.cummax() - 1.0
        out["metrics"]["max_drawdown"] = _metric(float(drawdown.min()), n)
    else:
        out["metrics"]["max_drawdown"] = _metric(None, n, "needs at least 2 trading days")

    if n >= 20:
        loss_pct = max(0.0, -float(np.percentile(port.to_numpy(), 5)))
        out["metrics"]["var_1d_95"] = _metric(
            loss_pct, n, value_amount=loss_pct * sleeve_mv, basis="historical, covered sleeve",
        )
    else:
        out["metrics"]["var_1d_95"] = _metric(None, n, f"needs at least 20 trading days (have {n})")

    beta_reason = "benchmark SPY history is unavailable"
    if benchmark is not None and not benchmark.empty:
        bret = _daily_returns(_window(benchmark)["close"])
        joined = pd.concat([port.rename("p"), bret.rename("b")], axis=1, join="inner").dropna()
        m = int(len(joined))
        if m >= 60 and float(joined["b"].var(ddof=1)) > 0:
            cov = float(np.cov(joined["p"], joined["b"], ddof=1)[0, 1])
            beta = cov / float(joined["b"].var(ddof=1))
            out["metrics"]["beta"] = _metric(beta, m, benchmark=BENCHMARK)
        else:
            out["metrics"]["beta"] = _metric(None, m, f"needs at least 60 days shared with {BENCHMARK} (have {m})")
    else:
        out["metrics"]["beta"] = _metric(None, 0, beta_reason)
    return out


def income_block(
    *,
    holdings: dict[str, dict[str, Any]],
    frames: dict[str, pd.DataFrame],
    as_of: str,
) -> dict[str, Any]:
    """Trailing-12-month dividends per share times CURRENT shares, in base currency.

    ``holdings[symbol]`` carries ``quantity`` (units), ``fx`` (native to base rate),
    ``cost_basis`` and ``market_value`` in base currency. This is not reconstructed
    from trade dates: the ledger does not yet hold the quantity held on each
    ex-date, so the figure is labelled as such. A symbol with no history at all
    makes the total unknown (None) instead of understated.
    """
    cutoff = pd.Timestamp(datetime.now(timezone.utc).date()) - pd.Timedelta(days=365)
    monthly: dict[str, float] = {}
    per_symbol: list[dict[str, Any]] = []
    missing: list[str] = []
    total = 0.0
    total_cost = 0.0
    total_mv = 0.0
    for sym, info in sorted(holdings.items()):
        frame = frames.get(sym)
        if frame is None or frame.empty:
            missing.append(sym)
            continue
        qty = float(info.get("quantity") or 0.0)
        fx = float(info.get("fx") or 0.0)
        divs = frame.loc[frame.index > cutoff, "dividends"]
        divs = divs[divs > 0]
        per_share = float(divs.sum())
        income = per_share * qty * fx
        for ts, amount in divs.items():
            key = ts.strftime("%Y-%m")
            monthly[key] = monthly.get(key, 0.0) + float(amount) * qty * fx
        total += income
        cost = info.get("cost_basis")
        mv = info.get("market_value")
        if cost is not None and cost > 0:
            total_cost += cost
        if mv is not None and mv > 0:
            total_mv += mv
        per_symbol.append({"symbol": sym, "dividends_per_share_ttm": per_share,
                           "income_ttm": income, "events": int(len(divs))})
    complete = not missing and bool(holdings)
    return {
        "as_of": as_of,
        "basis": "current shares x trailing 12-month dividends per share (yfinance), base currency",
        "income_ttm": total if complete else None,
        "yield_on_cost_pct": (total / total_cost * 100.0) if complete and total_cost > 0 else None,
        "yield_on_market_pct": (total / total_mv * 100.0) if complete and total_mv > 0 else None,
        "monthly": [{"month": k, "income": round(v, 6)} for k, v in sorted(monthly.items())],
        "by_symbol": per_symbol,
        "missing_symbols": missing,
        "reason": None if complete else (
            "no dividend history for " + ", ".join(missing) if missing else "no holdings to measure"
        ),
    }
