"""Analytics for backtest results: full metric set, drawdown episodes,
monthly and rolling series, benchmark-relative statistics and a seeded
random-entry null baseline.

Everything here is a pure function of the equity / position / price series
it is given. Values that cannot be measured honestly (too few observations,
no benchmark, no trades) come back as None, never 0, so a caller can render
a gap instead of a fabricated number.

Conventions
-----------
* Returns are simple per-bar fractions (0.01 means +1 percent).
* periods_per_year annualises mean / std (sqrt(ppy)) and CAGR.
* VaR / CVaR are historical, reported as negative fractions of equity.
"""

from __future__ import annotations

import math
from typing import Any, Sequence

import numpy as np
import pandas as pd

MIN_OBSERVATIONS = 30
ROLLING_WINDOW_MIN = 5
ROLLING_WINDOW_MAX = 504
NULL_BASELINE_RUNS = 200
NULL_BASELINE_SEED = 20260101

_CRYPTO_CALENDAR = {
    "1m": 525_600.0, "5m": 105_120.0, "15m": 35_040.0, "30m": 17_520.0,
    "1h": 8_760.0, "2h": 4_380.0, "4h": 2_190.0, "6h": 1_460.0,
    "8h": 1_095.0, "12h": 730.0, "1d": 365.0, "3d": 121.67,
    "1w": 52.14, "1M": 12.0,
}
_EQUITY_CALENDAR = {
    "1m": 98_280.0, "5m": 19_656.0, "15m": 6_552.0, "30m": 3_276.0,
    "1h": 1_638.0, "2h": 819.0, "4h": 409.5, "6h": 273.0,
    "8h": 204.75, "12h": 136.5, "1d": 252.0, "3d": 84.0,
    "1w": 52.0, "1M": 12.0,
}


def periods_per_year(interval: str, *, crypto: bool) -> float:
    """Bars per year for annualisation. Crypto trades on a 24/7 calendar."""
    table = _CRYPTO_CALENDAR if crypto else _EQUITY_CALENDAR
    return float(table.get(interval, 365.0 if crypto else 252.0))


def _finite(x: Any) -> float | None:
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    return v if math.isfinite(v) else None


def _round(x: float | None, nd: int = 6) -> float | None:
    return None if x is None else round(float(x), nd)


def simple_returns(equity: Sequence[float] | pd.Series) -> np.ndarray:
    arr = np.asarray(list(equity), dtype=float)
    if arr.size < 2:
        return np.array([], dtype=float)
    prev = arr[:-1]
    with np.errstate(divide="ignore", invalid="ignore"):
        rets = np.where(prev > 0, arr[1:] / prev - 1.0, np.nan)
    return rets[np.isfinite(rets)]


def drawdown_series(equity: pd.Series) -> pd.Series:
    """Underwater curve as a fraction of the running peak (<= 0)."""
    eq = pd.Series(equity, dtype=float)
    peak = eq.cummax()
    with np.errstate(divide="ignore", invalid="ignore"):
        dd = eq / peak - 1.0
    return dd.where(peak > 0)


def trade_stats(trade_returns: Sequence[float]) -> dict[str, Any]:
    """Win rate, profit factor and expectancy over closed-trade P&L values.

    With no closed trades every field is None. Profit factor is None when no
    trade lost money, because a ratio over zero is undefined, not infinite.
    """
    vals = [v for v in (_finite(x) for x in trade_returns) if v is not None]
    n = len(vals)
    if n == 0:
        return {"trade_count": 0, "win_rate": None, "profit_factor": None,
                "expectancy": None, "avg_win": None, "avg_loss": None,
                "tail_ratio": None, "max_consecutive_losses": None}
    wins = [v for v in vals if v > 0]
    losses = [v for v in vals if v < 0]
    gross_win = sum(wins)
    gross_loss = -sum(losses)
    pf = (gross_win / gross_loss) if gross_loss > 0 else None
    max_cons = cur = 0
    for v in vals:
        cur = cur + 1 if v < 0 else 0
        max_cons = max(max_cons, cur)
    avg_win = (gross_win / len(wins)) if wins else None
    avg_loss = (-gross_loss / len(losses)) if losses else None
    tail = _tail_ratio(vals) if n >= MIN_OBSERVATIONS else None
    return {
        "trade_count": n,
        "win_rate": _round(len(wins) / n, 4),
        "profit_factor": _round(pf, 4),
        "expectancy": _round(sum(vals) / n, 6),
        "avg_win": _round(avg_win, 6),
        "avg_loss": _round(avg_loss, 6),
        "tail_ratio": _round(tail, 4),
        "max_consecutive_losses": int(max_cons),
    }


def _tail_ratio(values: Sequence[float]) -> float | None:
    arr = np.asarray(values, dtype=float)
    p95 = float(np.percentile(arr, 95))
    p5 = float(np.percentile(arr, 5))
    if p5 >= 0:
        return None
    return abs(p95) / abs(p5)


def round_trip_returns(close: Sequence[float], positions: Sequence[float],
                       *, include_open: bool = False) -> list[float]:
    """Per-trade fractional returns recovered from a position series.

    A trade opens when exposure leaves zero (or flips sign) and closes when it
    returns to zero or flips. The return is the signed close-to-close move
    between the bar the position was taken and the bar it was closed.

    A trade still open on the last bar is NOT a closed trade, so it is left
    out unless ``include_open`` asks for its mark-to-market return explicitly.
    Counting it as a round trip would put an unrealised move into win rate and
    expectancy.
    """
    out: list[float] = []
    entry_px: float | None = None
    side = 0.0
    for px, pos in zip(close, positions):
        p = _finite(pos) or 0.0
        cur_side = float(np.sign(p))
        price = _finite(px)
        if price is None:
            continue
        if side != 0.0 and cur_side != side:
            if entry_px and entry_px > 0:
                out.append(side * (price / entry_px - 1.0))
            entry_px, side = None, 0.0
        if side == 0.0 and cur_side != 0.0:
            entry_px, side = price, cur_side
    if include_open and side != 0.0 and entry_px and entry_px > 0 and len(close) > 0:
        last = _finite(close[-1])
        if last is not None:
            out.append(side * (last / entry_px - 1.0))
    return out


def full_metrics(
    equity: pd.Series,
    *,
    periods_per_year_: float,
    trade_returns: Sequence[float] | None = None,
    positions: Sequence[float] | None = None,
    turnover: float | None = None,
) -> dict[str, Any]:
    """The complete KPI set. Each field is None when it cannot be measured."""
    eq = pd.Series(equity, dtype=float).dropna()
    n_obs = max(len(eq) - 1, 0)
    rets = simple_returns(eq)
    ppy = float(periods_per_year_)
    enough = len(rets) >= MIN_OBSERVATIONS
    start = float(eq.iloc[0]) if len(eq) else None
    end = float(eq.iloc[-1]) if len(eq) else None
    total_return = (end / start - 1.0) if start and start > 0 and end is not None else None
    years = n_obs / ppy if ppy > 0 else 0.0
    cagr = None
    if total_return is not None and years >= 0.25 and end and end > 0 and start:
        cagr = (end / start) ** (1.0 / years) - 1.0

    dd = drawdown_series(eq) if len(eq) else pd.Series(dtype=float)
    max_dd = float(dd.min()) if len(dd) and dd.notna().any() else None
    ulcer = float(np.sqrt(np.mean(np.square(dd.fillna(0.0) * 100.0)))) if len(dd) else None

    vol = sharpe = sortino = omega = skew = kurt = None
    var95 = var99 = cvar95 = cvar99 = None
    pct: dict[str, float] = {}
    if enough:
        mean_r = float(rets.mean())
        std_r = float(rets.std(ddof=1))
        vol = std_r * math.sqrt(ppy) if std_r > 0 else None
        sharpe = (mean_r / std_r * math.sqrt(ppy)) if std_r > 0 else None
        downside = np.minimum(rets, 0.0)
        dd_dev = float(np.sqrt(np.mean(np.square(downside))))
        sortino = (mean_r / dd_dev * math.sqrt(ppy)) if dd_dev > 0 else None
        gains = float(rets[rets > 0].sum())
        losses = float(-rets[rets < 0].sum())
        omega = (gains / losses) if losses > 0 else None
        var95 = float(np.percentile(rets, 5))
        var99 = float(np.percentile(rets, 1))
        tail95 = rets[rets <= var95]
        tail99 = rets[rets <= var99]
        cvar95 = float(tail95.mean()) if tail95.size else var95
        cvar99 = float(tail99.mean()) if tail99.size else var99
        if std_r > 0:
            z = (rets - mean_r) / std_r
            skew = float(np.mean(z ** 3))
            kurt = float(np.mean(z ** 4) - 3.0)
        pct = {f"p{q}": float(np.percentile(rets, q)) for q in (1, 5, 25, 50, 75, 95, 99)}
    calmar = (cagr / abs(max_dd)) if (cagr is not None and max_dd not in (None, 0.0)) else None

    stats = trade_stats(trade_returns or [])
    exposure = None
    if positions is not None and len(positions):
        pos_arr = np.nan_to_num(np.asarray(list(positions), dtype=float))
        exposure = float(np.mean(np.abs(pos_arr) > 0))

    return {
        "observations": int(n_obs),
        "sample_sufficient": bool(enough),
        "min_observations": MIN_OBSERVATIONS,
        "total_return": _round(total_return, 6),
        "cagr": _round(cagr, 6),
        "volatility": _round(vol, 6),
        "sharpe": _round(sharpe, 4),
        "sortino": _round(sortino, 4),
        "calmar": _round(calmar, 4),
        "max_drawdown": _round(max_dd, 6),
        "ulcer_index": _round(ulcer, 4),
        "omega": _round(omega, 4),
        "var95": _round(var95, 6),
        "var99": _round(var99, 6),
        "cvar95": _round(cvar95, 6),
        "cvar99": _round(cvar99, 6),
        "skewness": _round(skew, 4),
        "kurtosis": _round(kurt, 4),
        "return_percentiles": {k: _round(v, 6) for k, v in pct.items()},
        "win_rate": stats["win_rate"],
        "profit_factor": stats["profit_factor"],
        "expectancy": stats["expectancy"],
        "avg_win": stats["avg_win"],
        "avg_loss": stats["avg_loss"],
        "tail_ratio": stats["tail_ratio"],
        "max_consecutive_losses": stats["max_consecutive_losses"],
        "trade_count": stats["trade_count"],
        "exposure": _round(exposure, 4),
        "turnover": _round(turnover, 4),
        "final_equity": _round(end, 6),
        "periods_per_year": ppy,
    }


def drawdown_episodes(equity: pd.Series, *, top: int = 5) -> list[dict[str, Any]]:
    """The deepest drawdown episodes: peak, trough, recovery and duration.

    An episode starts on a new high, runs while equity is below that high,
    and ends at the first bar that regains it. ``recovered`` is False for an
    episode still open at the end of the series.
    """
    eq = pd.Series(equity, dtype=float).dropna()
    if len(eq) < 2:
        return []
    vals = eq.to_numpy()
    labels = [str(x) for x in eq.index]
    n = len(vals)
    episodes: list[dict[str, Any]] = []
    peak_i = 0
    i = 1
    while i < n:
        if vals[i] >= vals[peak_i]:
            peak_i = i
            i += 1
            continue
        j = i
        trough_i = i
        while j < n and vals[j] < vals[peak_i]:
            if vals[j] < vals[trough_i]:
                trough_i = j
            j += 1
        recovered = j < n
        if vals[peak_i] > 0:
            episodes.append({
                "peak": labels[peak_i],
                "trough": labels[trough_i],
                "recovery": labels[j] if recovered else None,
                "depth": _round(vals[trough_i] / vals[peak_i] - 1.0, 6),
                "bars_to_trough": int(trough_i - peak_i),
                "bars_to_recovery": int(j - peak_i) if recovered else None,
                "bars_total": int((j if recovered else n - 1) - peak_i),
                "recovered": bool(recovered),
            })
        if not recovered:
            break
        peak_i = j
        i = j + 1
    episodes.sort(key=lambda e: e["depth"])
    return episodes[: max(int(top), 0)]


def monthly_returns(equity: pd.Series) -> dict[str, Any]:
    """Year-by-month return table from month-end equity.

    Months without bars are None (a blank cell), never zero. The first month
    is measured from the first equity point. Yearly totals compound the
    monthly returns that exist.
    """
    eq = pd.Series(equity, dtype=float).dropna()
    if len(eq) < 2:
        return {"status": "insufficient", "reason": "need at least two equity points",
                "rows": [], "period_total": None}
    idx = pd.to_datetime(pd.Index(eq.index), errors="coerce", utc=True)
    if idx.isna().any():
        return {"status": "unavailable", "reason": "equity index is not dated",
                "rows": [], "period_total": None}
    s = pd.Series(eq.to_numpy(), index=idx)
    month_end = s.groupby([s.index.year, s.index.month]).last()
    prev = float(eq.iloc[0])
    prev_key: tuple[int, int] | None = None
    cells: dict[tuple[int, int], float] = {}
    for (year, month), val in month_end.items():
        key = (int(year), int(month))
        # A month return is only a one-month return when the previous month
        # with bars is the calendar month before it. After a gap the level
        # change spans several months, so the cell stays blank (null) and the
        # next month starts a fresh measurement from its own month end.
        # The first month is measured from the first equity point, so it is
        # always contiguous with the start.
        contiguous = prev_key is None or prev_key[0] * 12 + prev_key[1] + 1 == key[0] * 12 + key[1]
        if prev > 0 and contiguous:
            cells[key] = float(val) / prev - 1.0
        prev = float(val)
        prev_key = key
    if not cells:
        return {"status": "insufficient", "reason": "no complete month in the series",
                "rows": [], "period_total": None}
    rows = []
    for y in sorted({k[0] for k in cells}):
        compounded = 1.0
        months: list[float | None] = []
        for m in range(1, 13):
            v = cells.get((y, m))
            months.append(_round(v, 6))
            if v is not None:
                compounded *= 1.0 + v
        rows.append({"year": y, "months": months, "year_total": _round(compounded - 1.0, 6)})
    # The period total is measured directly from the first and last equity
    # points, so a month with no bars cannot drop out of it.
    start = float(eq.iloc[0])
    period = (float(eq.iloc[-1]) / start - 1.0) if start > 0 else None
    return {"status": "ok", "reason": None, "rows": rows,
            "period_total": _round(period, 6)}


def rolling_metrics(
    equity: pd.Series, *, window: int = 63, periods_per_year_: float = 252.0,
) -> dict[str, Any]:
    """Rolling Sharpe, volatility and drawdown on the equity date axis.

    The window must lie in the Fincept-compatible range 5..504. Points without
    a full window are None so the chart shows a gap, not a NaN line.
    """
    w = int(window)
    if w < ROLLING_WINDOW_MIN or w > ROLLING_WINDOW_MAX:
        return {"status": "invalid_window", "window": w, "points": [],
                "reason": f"window must be between {ROLLING_WINDOW_MIN} and {ROLLING_WINDOW_MAX}"}
    eq = pd.Series(equity, dtype=float)
    rets = eq.pct_change()
    ppy = float(periods_per_year_)
    roll_mean = rets.rolling(w, min_periods=w).mean()
    roll_std = rets.rolling(w, min_periods=w).std(ddof=1)
    sharpe = (roll_mean / roll_std * math.sqrt(ppy)).where(roll_std > 0)
    vol = roll_std * math.sqrt(ppy)
    # Drawdown is the running (underwater) drawdown from the all-time peak, the
    # same series the drawdown chart shows. A drawdown measured only inside the
    # window would hide losses that happened before the window started.
    underwater = drawdown_series(eq)
    points = [
        {
            "t": str(label),
            "sharpe": _round(_finite(sharpe.iloc[k]), 4),
            "volatility": _round(_finite(vol.iloc[k]), 6),
            "drawdown": _round(_finite(underwater.iloc[k]), 6),
        }
        for k, label in enumerate(eq.index)
    ]
    if len(eq) < w + 1:
        return {"status": "insufficient", "window": w, "points": points,
                "reason": f"need more than {w} bars for a {w}-bar window"}
    has_any = any(p["sharpe"] is not None for p in points)
    return {"status": "ok" if has_any else "insufficient", "window": w, "points": points,
            "reason": None if has_any else "no full window"}


def benchmark_stats(
    strategy_equity: pd.Series,
    benchmark_close: pd.Series | None,
    *,
    periods_per_year_: float,
) -> dict[str, Any]:
    """Alpha, beta, information ratio, tracking error, R-squared, correlation.

    Both series are aligned on common dates first; the aligned window and bar
    count are reported so the statistics are never read on a silent subset.
    A missing benchmark or a short overlap gives None statistics.
    """
    empty = {"alpha": None, "beta": None, "information_ratio": None,
             "tracking_error": None, "r_squared": None, "correlation": None,
             "aligned_bars": 0, "window_start": None, "window_end": None}
    if benchmark_close is None or len(benchmark_close) == 0:
        return {**empty, "status": "unavailable", "reason": "benchmark series not provided"}
    eq = pd.Series(strategy_equity, dtype=float).dropna()
    bench = pd.Series(benchmark_close, dtype=float).dropna()
    s_idx = pd.to_datetime(pd.Index(eq.index), errors="coerce", utc=True)
    b_idx = pd.to_datetime(pd.Index(bench.index), errors="coerce", utc=True)
    if s_idx.isna().any() or b_idx.isna().any():
        return {**empty, "status": "unavailable", "reason": "dates could not be aligned"}
    s = pd.Series(eq.to_numpy(), index=s_idx).groupby(level=0).last()
    b = pd.Series(bench.to_numpy(), index=b_idx).groupby(level=0).last()
    common = s.index.intersection(b.index)
    window = {"aligned_bars": int(len(common)),
              "window_start": str(common[0]) if len(common) else None,
              "window_end": str(common[-1]) if len(common) else None}
    if len(common) < MIN_OBSERVATIONS + 1:
        return {**empty, **window, "status": "insufficient",
                "reason": f"only {len(common)} aligned bars (need {MIN_OBSERVATIONS + 1})"}
    sr = s.loc[common].pct_change().dropna().to_numpy()
    br = b.loc[common].pct_change().dropna().to_numpy()
    m = min(len(sr), len(br))
    sr, br = sr[-m:], br[-m:]
    ppy = float(periods_per_year_)
    var_b = float(np.var(br, ddof=1))
    cov = float(np.cov(sr, br, ddof=1)[0, 1])
    beta = (cov / var_b) if var_b > 0 else None
    corr = float(np.corrcoef(sr, br)[0, 1]) if np.std(sr) > 0 and np.std(br) > 0 else None
    alpha = ((float(np.mean(sr)) - beta * float(np.mean(br))) * ppy) if beta is not None else None
    active = sr - br
    te = float(np.std(active, ddof=1)) * math.sqrt(ppy)
    ir = (float(np.mean(active)) * ppy / te) if te > 0 else None
    r2 = corr * corr if corr is not None else None
    return {**window, "status": "ok", "reason": None,
            "alpha": _round(alpha, 6), "beta": _round(beta, 4),
            "information_ratio": _round(ir, 4), "tracking_error": _round(te, 6),
            "r_squared": _round(r2, 4), "correlation": _round(corr, 4)}


def rebased_benchmark(benchmark_close: pd.Series | None,
                      strategy_equity: pd.Series) -> list[dict[str, Any]]:
    """Benchmark rebased to the strategy's starting equity, from its first date."""
    if benchmark_close is None or len(benchmark_close) == 0 or len(strategy_equity) == 0:
        return []
    b = pd.Series(benchmark_close, dtype=float).dropna()
    b.index = pd.to_datetime(pd.Index(b.index), errors="coerce", utc=True)
    b = b[b.index.notna()]
    first_t = pd.to_datetime(strategy_equity.index[0], errors="coerce", utc=True)
    b = b[b.index >= first_t]
    if len(b) == 0 or float(b.iloc[0]) <= 0:
        return []
    start_eq = float(strategy_equity.iloc[0])
    base = float(b.iloc[0])
    return [{"t": str(t), "equity": round(start_eq * float(v) / base, 6)} for t, v in b.items()]


def exposure_sharpe(returns: Sequence[float], positions: Sequence[float],
                    *, periods_per_year_: float) -> float | None:
    """Sharpe of the bar-by-bar exposure-weighted market return.

    Convention shared by every caller: ``positions[t]`` is the exposure held
    over bar t and earns ``returns[t]`` (the return that ends at bar t). This
    is the same basis the null baseline randomises, so the strategy and its
    random runs are compared like with like (fees excluded from both).
    """
    r = np.nan_to_num(np.asarray(list(returns), dtype=float))
    p = np.nan_to_num(np.asarray(list(positions), dtype=float))
    m = min(len(r), len(p))
    if m < 3:
        return None
    sr = p[:m] * r[:m]
    sd = float(np.std(sr, ddof=1))
    if sd <= 0:
        return None
    return float(np.mean(sr)) / sd * math.sqrt(float(periods_per_year_))


def null_baseline(
    returns: Sequence[float],
    positions: Sequence[float],
    *,
    strategy_sharpe: float | None,
    periods_per_year_: float,
    runs: int = NULL_BASELINE_RUNS,
    seed: int = NULL_BASELINE_SEED,
) -> dict[str, Any]:
    """Circular-shift null: does the strategy beat randomly timed positions?

    Each run cyclically shifts the position series against the same per-bar
    returns by a seeded random offset (``positions[t]`` earns ``returns[t]``,
    as in ``exposure_sharpe``). The shift keeps trade count, holding periods
    and exposure exactly and randomises only when they were taken.
    ``percentile`` is the share of random runs the strategy's Sharpe beats;
    ``p_value`` is the one-sided empirical value (add-one smoothed).
    """
    r = np.nan_to_num(np.asarray(list(returns), dtype=float))
    p = np.nan_to_num(np.asarray(list(positions), dtype=float))
    m = min(len(r), len(p))
    base = {"runs": int(runs), "seed": int(seed), "method": "circular_shift",
            "samples": 0, "percentile": None, "p_value": None,
            "strategy_sharpe": _round(strategy_sharpe, 4), "random_median": None,
            "random_sharpes": []}
    if m < MIN_OBSERVATIONS or strategy_sharpe is None or not math.isfinite(strategy_sharpe):
        return {**base, "status": "insufficient",
                "reason": f"need at least {MIN_OBSERVATIONS} aligned bars and a measured Sharpe"}
    r, p = r[-m:], p[-m:]
    if not np.any(p != 0):
        return {**base, "status": "insufficient", "reason": "no exposure, nothing to randomise"}
    rng = np.random.default_rng(seed)
    ppy = float(periods_per_year_)
    sharpes: list[float] = []
    for _ in range(int(runs)):
        shift = int(rng.integers(1, m))
        ps = np.roll(p, shift)
        sr = ps * r
        sd = float(np.std(sr, ddof=1)) if len(sr) > 1 else 0.0
        if sd > 0:
            sharpes.append(float(np.mean(sr)) / sd * math.sqrt(ppy))
    if len(sharpes) < max(10, int(runs) // 4):
        return {**base, "status": "insufficient", "reason": "random runs had no variance"}
    arr = np.asarray(sharpes)
    beaten = float(np.mean(arr < strategy_sharpe)) * 100.0
    p_val = (1 + int(np.sum(arr >= strategy_sharpe))) / (len(arr) + 1)
    return {**base, "status": "ok", "reason": None, "samples": int(len(arr)),
            "percentile": _round(beaten, 2), "p_value": _round(p_val, 4),
            "random_median": _round(float(np.median(arr)), 4),
            "random_sharpes": [round(v, 4) for v in sharpes]}
