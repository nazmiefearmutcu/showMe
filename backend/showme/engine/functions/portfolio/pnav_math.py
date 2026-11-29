"""PNAV math: ledger -> daily NAV, cash-flow-adjusted TWR and portfolio analytics.

Pure functions over pandas/numpy. No network, no storage writes. The ledger is
the local tax-lot book (``lots`` buys and ``realized`` sells in tax_lots.sqlite);
prices are daily closes supplied by the caller.

Honesty rules enforced here:
  * A day on which a held symbol has no price (beyond MAX_FILL_DAYS of carry
    forward) is a gap: NAV, index and returns are null, never zero.
  * Dividends and fees are not in the ledger, so every return is price-only.
  * Monte Carlo output is a bootstrap simulation of future paths, never data.
"""

from __future__ import annotations

import math
import sqlite3
from dataclasses import dataclass, replace
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from showme.engine.functions.portfolio.port import (
    expected_tail_loss,
    historical_var,
    parametric_var,
)

TRADING_DAYS = 252
ROLL_WINDOWS = (63, 126, 252)
MAX_FILL_DAYS = 5
MIN_OBS = 20
MC_MIN_OBS = 60
MC_PATHS = 1000
MC_DEFAULT_HORIZON = 252
MC_DEFAULT_SEED = 42
TOP_DRAWDOWNS = 5
GAP_DATE_LIMIT = 60
CORR_MIN_OBS = 60
PERIOD_SPECS: tuple[tuple[str, int | None], ...] = (
    ("1M", 30),
    ("3M", 91),
    ("YTD", None),
    ("1Y", 365),
    ("3Y", 365 * 3),
)
METHOD_NOTE = (
    "Daily time-weighted return (modified Dietz, end-of-day flows): r_t = (V_t - V_t-1 - F_t) / V_t-1, "
    "where F_t is the net trade cash flow on day t at ledger prices (buys +, sells -). The first capital "
    "uses the flow as its base. Price-only: the ledger carries no dividends or fees. "
    "Risk-free rate 0. Annualised on 252 trading days."
)


@dataclass(frozen=True)
class Trade:
    day: pd.Timestamp
    symbol: str
    qty: float  # signed: +buy, -sell
    price: float  # ledger trade price
    lot_price: float  # acquisition price of the lot consumed (cost-basis effect)
    account: str
    kind: str  # "buy" | "sell"

    @property
    def flow(self) -> float:
        return self.qty * self.price

    @property
    def cost(self) -> float:
        return self.qty * self.lot_price


def _f(value: Any) -> float | None:
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if math.isfinite(out) else None


def _iso(ts: Any) -> str:
    return pd.Timestamp(ts).strftime("%Y-%m-%d")


def _utc_day(epoch: int | float) -> pd.Timestamp:
    return pd.Timestamp(datetime.fromtimestamp(float(epoch), tz=timezone.utc).date())


def read_ledger(db_file: Path, *, account: str | None = None) -> list[Trade]:
    """Read buys (lots) and sells (realized, joined to their lot) from the tax-lot ledger.

    Read-only: nothing is created. A missing file or missing tables is an empty ledger.
    """
    if not Path(db_file).exists():
        return []
    con = sqlite3.connect(str(db_file))
    try:
        lots = con.execute(
            "SELECT lot_id, symbol, quantity, price, opened_at, account FROM lots"
        ).fetchall()
        sells = con.execute(
            "SELECT r.ts, r.symbol, r.qty, r.sale_price, l.price, l.account "
            "FROM realized r JOIN lots l ON l.lot_id = r.sold_lot"
        ).fetchall()
    except sqlite3.OperationalError:
        return []
    finally:
        con.close()
    trades: list[Trade] = []
    for _lot_id, symbol, qty, price, opened_at, acct in lots:
        acct = acct or "main"
        if account and acct != account:
            continue
        q, p = _f(qty), _f(price)
        if q is None or p is None or q <= 0 or opened_at is None:
            continue
        trades.append(Trade(_utc_day(opened_at), str(symbol).strip().upper(), q, p, p, acct, "buy"))
    for ts, symbol, qty, sale_price, lot_price, acct in sells:
        acct = acct or "main"
        if account and acct != account:
            continue
        q, sp, lp = _f(qty), _f(sale_price), _f(lot_price)
        if q is None or sp is None or lp is None or q <= 0 or ts is None:
            continue
        trades.append(Trade(_utc_day(ts), str(symbol).strip().upper(), -q, sp, lp, acct, "sell"))
    trades.sort(key=lambda t: (t.day, t.kind != "buy", t.symbol))
    return trades


def drawdown_periods(index: pd.Series, top: int = TOP_DRAWDOWNS) -> list[dict[str, Any]]:
    """Worst drawdown episodes of a wealth index: peak, trough, recovery, depth and lengths."""
    s = index.dropna()
    if len(s) < 2:
        return []
    dd = (s / s.cummax() - 1.0).to_numpy()
    dates = s.index
    n = len(s)
    episodes: list[dict[str, Any]] = []
    j = 0
    while j < n:
        if dd[j] < -1e-12:
            start = j
            k = j
            while k < n and dd[k] < -1e-12:
                k += 1
            trough = start + int(np.argmin(dd[start:k]))
            peak = max(start - 1, 0)
            recovery = k if k < n else None
            end_pos = recovery if recovery is not None else n - 1
            episodes.append(
                {
                    "peak": _iso(dates[peak]),
                    "trough": _iso(dates[trough]),
                    "recovery": _iso(dates[recovery]) if recovery is not None else None,
                    "depth": _f(dd[trough]),
                    "days_to_trough": int((dates[trough] - dates[peak]).days),
                    "days_to_recover": (
                        int((dates[recovery] - dates[trough]).days) if recovery is not None else None
                    ),
                    "length_days": int((dates[end_pos] - dates[peak]).days),
                    "open": recovery is None,
                }
            )
            j = k
        else:
            j += 1
    episodes.sort(key=lambda e: e["depth"] if e["depth"] is not None else 0.0)
    return episodes[:top]


def _nav_frame(
    trades: list[Trade],
    closes: pd.DataFrame,
    benchmark_close: pd.Series | None,
) -> tuple[pd.DataFrame, list[str], list[str], int, pd.DataFrame, pd.DataFrame]:
    """Daily frame from the first trade on. Returns (frame, symbols, missing_price_symbols)."""
    first = min(t.day for t in trades)
    trade_days = pd.DatetimeIndex(sorted({t.day for t in trades}))
    cal = closes.index.union(trade_days) if len(closes.index) else trade_days
    cal = cal[cal >= first]
    symbols = sorted({t.symbol for t in trades})

    px = closes.reindex(cal).ffill(limit=MAX_FILL_DAYS)
    for sym in symbols:
        if sym not in px.columns:
            px[sym] = np.nan
    px = px[symbols]
    missing = [sym for sym in symbols if px[sym].isna().all()]

    delta_qty = (
        pd.DataFrame([{"day": t.day, "symbol": t.symbol, "qty": t.qty} for t in trades])
        .pivot_table(index="day", columns="symbol", values="qty", aggfunc="sum")
        .reindex(columns=symbols)
        .fillna(0.0)
    )
    qty = (
        delta_qty.reindex(delta_qty.index.union(cal))
        .fillna(0.0)
        .cumsum()
        .reindex(cal)
        .ffill()
        .fillna(0.0)
    )
    held = qty.abs() > 1e-9
    gap = (held & px.isna()).any(axis=1)
    mv = (qty * px.fillna(0.0)).sum(axis=1)
    mv[gap] = np.nan

    flows = pd.Series([t.flow for t in trades], index=[t.day for t in trades]).groupby(level=0).sum()
    flows = flows.reindex(cal).fillna(0.0)
    costs = pd.Series([t.cost for t in trades], index=[t.day for t in trades]).groupby(level=0).sum()
    cost_basis = costs.reindex(cal).fillna(0.0).cumsum()

    twr: list[float] = []
    rets: list[float] = []
    unreturned = 0
    last_v = 0.0
    last_index = 100.0
    pending = 0.0
    spans_gap = False
    for v, f in zip(mv.to_numpy(), flows.to_numpy()):
        if not np.isfinite(v):
            pending += float(f)
            spans_gap = True
            twr.append(np.nan)
            rets.append(np.nan)
            continue
        total_flow = pending + float(f)
        numer = float(v) - last_v - total_flow
        # End-of-day flows on the opening book; the first capital (empty book) is the base.
        base = last_v if last_v > 1e-9 else total_flow
        if abs(base) < 1e-9:
            r: float | None = 0.0 if abs(numer) < 1e-6 else None
        else:
            r = numer / base
        if r is None:
            unreturned += 1
            twr.append(np.nan)
            rets.append(np.nan)
        else:
            last_index *= 1.0 + r
            twr.append(last_index)
            # A return measured across a gap covers several sessions. The index stays chain-linked,
            # but the multi-session return must not enter the one-day statistics (vol, VaR, Monte Carlo).
            rets.append(np.nan if spans_gap else r)
        spans_gap = False
        last_v = float(v)
        pending = 0.0

    frame = pd.DataFrame(
        {
            "nav": mv.to_numpy(),
            "flow": flows.to_numpy(),
            "cost": cost_basis.to_numpy(),
            "gap": gap.to_numpy(),
            "twr": twr,
            "ret": rets,
        },
        index=cal,
    )
    if benchmark_close is not None and len(benchmark_close):
        frame["bench"] = benchmark_close.reindex(cal).ffill(limit=MAX_FILL_DAYS).to_numpy()
    else:
        frame["bench"] = np.nan
    unreturned_days = unreturned
    return frame, symbols, missing, unreturned_days, px, qty


def _correlation(px: pd.DataFrame, qty: pd.DataFrame, symbols: list[str], missing: list[str]) -> dict[str, Any]:
    use = [s for s in symbols if s not in missing]
    out: dict[str, Any] = {
        "symbols": use,
        "matrix": [],
        "weighted_avg": None,
        "most": None,
        "least": None,
        "weights": {},
        "n_obs": 0,
        "min_obs": CORR_MIN_OBS,
    }
    if len(use) < 2:
        return out
    rets = px[use].pct_change(fill_method=None)
    corr = rets.corr(min_periods=CORR_MIN_OBS)
    out["n_obs"] = int(rets.dropna(how="all").shape[0])
    out["matrix"] = [[_f(corr.loc[a, b]) for b in use] for a in use]
    last_mv = (qty[use] * px[use].ffill()).iloc[-1].astype(float)
    total = float(last_mv.sum())
    weights = {s: (float(last_mv[s]) / total if total > 0 else None) for s in use}
    out["weights"] = {s: _f(w) for s, w in weights.items()}
    pairs: list[dict[str, Any]] = []
    w_num = 0.0
    w_den = 0.0
    for i, a in enumerate(use):
        for b in use[i + 1 :]:
            c = _f(corr.loc[a, b])
            if c is None:
                continue
            pairs.append({"a": a, "b": b, "r": c})
            wa, wb = weights[a], weights[b]
            if wa is not None and wb is not None:
                w_num += 2 * wa * wb * c
                w_den += 2 * wa * wb
    if pairs:
        out["most"] = max(pairs, key=lambda p: p["r"])
        out["least"] = min(pairs, key=lambda p: p["r"])
    out["weighted_avg"] = _f(w_num / w_den) if w_den > 0 else None
    return out


def _stats(r: pd.Series) -> dict[str, Any]:
    n = int(r.shape[0])
    if n < MIN_OBS:
        return {"n": n, "insufficient": True}
    std = float(r.std(ddof=1))
    mean = float(r.mean())
    return {
        "n": n,
        "insufficient": False,
        "mean_daily": _f(mean),
        "std_daily": _f(std),
        "vol_annual": _f(std * math.sqrt(TRADING_DAYS)),
        "sharpe": _f(mean / std * math.sqrt(TRADING_DAYS)) if std > 0 else None,
    }


def _rolling(r: pd.Series, b: pd.Series) -> list[dict[str, Any]]:
    df = pd.DataFrame({"r": r, "b": b.reindex(r.index)})
    cols: dict[str, pd.Series] = {}
    for w in ROLL_WINDOWS:
        roll = df["r"].rolling(w, min_periods=w)
        std = roll.std(ddof=1)
        cols[f"vol_{w}"] = std * math.sqrt(TRADING_DAYS)
        cols[f"sharpe_{w}"] = roll.mean() / std * math.sqrt(TRADING_DAYS)
        bvar = df["b"].rolling(w, min_periods=w).var(ddof=1)
        cols[f"beta_{w}"] = df["r"].rolling(w, min_periods=w).cov(df["b"]) / bvar
    out: list[dict[str, Any]] = []
    for pos, d in enumerate(df.index):
        row: dict[str, Any] = {"d": _iso(d)}
        for key, series in cols.items():
            row[key] = _f(series.iloc[pos])
        out.append(row)
    return out


def _distribution(r: pd.Series) -> dict[str, Any]:
    arr = r.to_numpy(dtype=float)
    n = int(arr.size)
    if n < MIN_OBS:
        return {"n": n, "insufficient": True, "values": []}
    tail = expected_tail_loss(r, 0.05)
    return {
        "n": n,
        "insufficient": False,
        "mean": _f(r.mean()),
        "std": _f(r.std(ddof=1)),
        "skew": _f(r.skew()),
        "excess_kurtosis": _f(r.kurt()),
        "p05": _f(np.percentile(arr, 5)),
        "p95": _f(np.percentile(arr, 95)),
        "var95_historical": _f(historical_var(r, 0.05)),
        "cvar95_historical": _f(tail),
        "var95_parametric": _f(parametric_var(r, 0.05)),
        "values": [round(float(x), 6) for x in arr],
    }


def _relative(r: pd.Series, b: pd.Series) -> dict[str, Any]:
    df = pd.concat({"r": r, "b": b}, axis=1).dropna()
    n = int(df.shape[0])
    out: dict[str, Any] = {"n_aligned": n, "insufficient": n < MIN_OBS}
    if n < MIN_OBS:
        return out
    rr = df["r"].astype(float)
    bb = df["b"].astype(float)
    bvar = float(bb.var(ddof=1))
    beta = float(rr.cov(bb)) / bvar if bvar > 0 else None
    alpha_daily = float(rr.mean()) - (beta or 0.0) * float(bb.mean()) if beta is not None else None
    active = rr - bb
    te_daily = float(active.std(ddof=1))
    up = bb > 0
    down = bb < 0
    up_cap = float(rr[up].mean() / bb[up].mean()) if up.any() and bb[up].mean() != 0 else None
    down_cap = float(rr[down].mean() / bb[down].mean()) if down.any() and bb[down].mean() != 0 else None
    out.update(
        {
            "alpha_annual": _f(alpha_daily * TRADING_DAYS) if alpha_daily is not None else None,
            "beta": _f(beta),
            "r_squared": _f(rr.corr(bb) ** 2) if bvar > 0 else None,
            "tracking_error": _f(te_daily * math.sqrt(TRADING_DAYS)),
            "information_ratio": (
                _f(float(active.mean()) * TRADING_DAYS / (te_daily * math.sqrt(TRADING_DAYS)))
                if te_daily > 0
                else None
            ),
            "up_capture": _f(up_cap),
            "down_capture": _f(down_cap),
        }
    )
    return out


def _ratios(r: pd.Series, index: pd.Series, years: float) -> dict[str, Any]:
    n = int(r.shape[0])
    if n < MIN_OBS:
        return {"n": n, "insufficient": True}
    wins = r[r > 1e-12]
    losses = r[r < -1e-12]
    flats = r[r.abs() <= 1e-12]
    gross_win = float(wins.sum())
    gross_loss = float(-losses.sum())
    idx = index.dropna()
    max_dd = float((idx / idx.cummax() - 1.0).min()) if len(idx) else None
    cagr = float((idx.iloc[-1] / 100.0) ** (1.0 / years) - 1.0) if years >= 1.0 and len(idx) else None
    downside = float(np.sqrt(np.mean(np.minimum(r.to_numpy(dtype=float), 0.0) ** 2)))
    mean = float(r.mean())
    std = float(r.std(ddof=1))
    return {
        "n": n,
        "insufficient": False,
        "cagr": _f(cagr),
        "sharpe": _f(mean / std * math.sqrt(TRADING_DAYS)) if std > 0 else None,
        "sortino": _f(mean / downside * math.sqrt(TRADING_DAYS)) if downside > 0 else None,
        "calmar": _f(cagr / abs(max_dd)) if cagr is not None and max_dd is not None and max_dd < 0 else None,
        "max_drawdown": _f(max_dd),
        "win_days": int(wins.shape[0]),
        "loss_days": int(losses.shape[0]),
        "flat_days": int(flats.shape[0]),
        "win_rate": _f(wins.shape[0] / n),
        "avg_win": _f(wins.mean()) if wins.shape[0] else None,
        "avg_loss": _f(losses.mean()) if losses.shape[0] else None,
        "best_day": _f(r.max()),
        "best_day_date": _iso(r.idxmax()),
        "worst_day": _f(r.min()),
        "worst_day_date": _iso(r.idxmin()),
        "avg_daily": _f(mean),
        "profit_factor": _f(gross_win / gross_loss) if gross_loss > 0 else None,
    }


def _periods(
    index: pd.Series,
    bench: pd.Series,
    end: pd.Timestamp,
    first: pd.Timestamp,
) -> list[dict[str, Any]]:
    s = index.dropna()
    b = bench.dropna()
    rows: list[dict[str, Any]] = []

    def at_or_before(series: pd.Series, when: pd.Timestamp) -> float | None:
        sub = series[series.index <= when]
        return float(sub.iloc[-1]) if len(sub) else None

    end_port = float(s.iloc[-1]) if len(s) else None
    end_bench = at_or_before(b, end)
    specs: list[tuple[str, pd.Timestamp]] = []
    for label, days in PERIOD_SPECS:
        start = pd.Timestamp(date(end.year, 1, 1)) if label == "YTD" else end - pd.Timedelta(days=int(days or 0))
        specs.append((label, start))

    for label, start in specs:
        row: dict[str, Any] = {
            "label": label,
            "start": _iso(start),
            "end": _iso(end),
            "portfolio": None,
            "benchmark": None,
            "excess": None,
            "note": None,
        }
        if start < first:
            row["note"] = f"ledger starts {_iso(first)}"
            rows.append(row)
            continue
        start_port = at_or_before(s, start)
        if start_port is None or end_port is None:
            row["note"] = "no portfolio history at this start"
            rows.append(row)
            continue
        port_ret = end_port / start_port - 1.0 if start_port else None
        start_bench = at_or_before(b, start)
        bench_ret = end_bench / start_bench - 1.0 if start_bench and end_bench else None
        row["portfolio"] = _f(port_ret)
        row["benchmark"] = _f(bench_ret)
        if port_ret is not None and bench_ret is not None:
            row["excess"] = _f(port_ret - bench_ret)
        rows.append(row)

    since = {
        "label": "Since first trade",
        "start": _iso(first),
        "end": _iso(end),
        "portfolio": None,
        "benchmark": None,
        "excess": None,
        "note": None,
    }
    if end_port is not None:
        since["portfolio"] = _f(end_port / 100.0 - 1.0)
        bench_from_first = b[b.index >= first]
        if len(bench_from_first) and end_bench is not None and bench_from_first.iloc[0]:
            since["benchmark"] = _f(end_bench / float(bench_from_first.iloc[0]) - 1.0)
        if since["portfolio"] is not None and since["benchmark"] is not None:
            since["excess"] = _f(since["portfolio"] - since["benchmark"])
    rows.append(since)
    return rows


def monte_carlo(
    r: pd.Series,
    *,
    horizon: int = MC_DEFAULT_HORIZON,
    seed: int = MC_DEFAULT_SEED,
    paths: int = MC_PATHS,
) -> dict[str, Any]:
    """Bootstrap simulation of future wealth paths from historical daily returns.

    Labelled as a simulation: it projects resampled history, it is not observed data.
    """
    base: dict[str, Any] = {
        "is_simulation": True,
        "method": "Bootstrap: daily TWR returns resampled with replacement, independent draws.",
        "paths": int(paths),
        "horizon": int(horizon),
        "seed": int(seed),
    }
    arr = r.to_numpy(dtype=float)
    if arr.size < MC_MIN_OBS:
        return {**base, "insufficient": True, "reason": f"needs at least {MC_MIN_OBS} daily returns"}
    rng = np.random.default_rng(seed)
    draws = rng.choice(arr, size=(paths, horizon), replace=True)
    wealth = np.cumprod(1.0 + draws, axis=1)
    p5, p50, p95 = np.percentile(wealth, [5, 50, 95], axis=0)
    with_base = np.concatenate([np.ones((paths, 1)), wealth], axis=1)
    running = np.maximum.accumulate(with_base, axis=1)
    path_dd = (with_base / running - 1.0).min(axis=1)
    terminal = wealth[:, -1]
    return {
        **base,
        "insufficient": False,
        "fan": [
            {"step": i + 1, "p5": _f(p5[i]), "p50": _f(p50[i]), "p95": _f(p95[i])}
            for i in range(horizon)
        ],
        "prob_loss": _f(float(np.mean(terminal < 1.0))),
        "terminal_p5": _f(np.percentile(terminal, 5)),
        "terminal_p50": _f(np.percentile(terminal, 50)),
        "terminal_p95": _f(np.percentile(terminal, 95)),
        "median_max_drawdown": _f(np.median(path_dd)),
    }


def _snap_to_sessions(trades: list[Trade], sessions: pd.DatetimeIndex | None) -> list[Trade]:
    """Move each trade to the first priced session on or after it.

    A ledger stamp on a weekend or holiday has no close. Without snapping it would
    add a non-session observation valued at a carried-forward price. A trade after
    the last close is kept on that last session.
    """
    if sessions is None or len(sessions) == 0:
        return trades
    out: list[Trade] = []
    for t in trades:
        pos = int(sessions.searchsorted(pd.Timestamp(t.day), side="left"))
        out.append(replace(t, day=pd.Timestamp(sessions[min(pos, len(sessions) - 1)])))
    return out


def build_report(
    trades: list[Trade],
    closes: pd.DataFrame,
    benchmark_close: pd.Series | None,
    *,
    benchmark: str,
    as_of: date,
    mc_horizon: int = MC_DEFAULT_HORIZON,
    mc_seed: int = MC_DEFAULT_SEED,
) -> dict[str, Any]:
    """Assemble the full PNAV payload from ledger trades and daily closes."""
    if not trades:
        return {
            "status": "empty_ledger",
            "as_of": _iso(as_of),
            "benchmark": benchmark,
            "reason": "The tax-lot ledger has no buys or sells, so no NAV can be built.",
            "gaps": {"dates": [], "gap_days": 0, "missing_symbols": [], "unreturned_days": 0},
            "warnings": [],
        }
    sessions = pd.DatetimeIndex(closes.index.dropna().unique()).sort_values() if len(closes.index) else None
    trades = _snap_to_sessions(trades, sessions)
    frame, symbols, missing, unreturned, px, qty = _nav_frame(trades, closes, benchmark_close)
    first = pd.Timestamp(min(t.day for t in trades))
    twr = frame["twr"]
    valid = twr.dropna()
    gap_dates = frame.index[frame["gap"].to_numpy()]
    warnings: list[str] = []
    if len(gap_dates):
        warnings.append(
            f"{len(gap_dates)} day(s) with a held symbol but no price; NAV and returns are null there."
        )
    if missing:
        warnings.append("No price history for: " + ", ".join(missing) + ".")
    if unreturned:
        warnings.append(f"{unreturned} day(s) could not be returned (zero denominator) and are excluded.")

    # as_of is the last priced session, so every label states the data date, not the run date.
    priced_through = _iso(valid.index[-1]) if len(valid) else _iso(as_of)
    report: dict[str, Any] = {
        "status": "ok" if len(valid) >= MIN_OBS else "insufficient_history",
        "as_of": priced_through,
        "generated_on": _iso(as_of),
        "benchmark": benchmark,
        "first_trade": _iso(first),
        "ledger": {
            "trades": len(trades),
            "buys": sum(1 for t in trades if t.kind == "buy"),
            "sells": sum(1 for t in trades if t.kind == "sell"),
            "symbols": symbols,
            "accounts": sorted({t.account for t in trades}),
        },
        "method": METHOD_NOTE,
        "gaps": {
            "dates": [_iso(d) for d in gap_dates[:GAP_DATE_LIMIT]],
            "gap_days": int(len(gap_dates)),
            "missing_symbols": missing,
            "unreturned_days": unreturned,
        },
        "warnings": warnings,
    }
    if len(valid) < MIN_OBS:
        report["reason"] = (
            f"Only {len(valid)} priced day(s); at least {MIN_OBS} are needed for risk statistics."
        )
        return report

    r_all = frame["ret"].dropna()
    bench = frame["bench"].astype(float)
    bench_valid = bench.dropna()
    bench_base = float(bench_valid.iloc[0]) if len(bench_valid) else None
    years = (valid.index[-1] - first).days / 365.25

    points: list[dict[str, Any]] = []
    dd_full = valid / valid.cummax() - 1.0
    dd_map = {d: float(v) for d, v in dd_full.items()}
    for d in frame.index[frame.index >= first]:
        bench_val = bench.at[d]
        points.append(
            {
                "d": _iso(d),
                "nav": _f(frame.at[d, "nav"]),
                "twr": _f(twr.at[d]),
                "bench": _f(bench_val / bench_base * 100.0) if bench_base and pd.notna(bench_val) else None,
                "cost": _f(frame.at[d, "cost"]),
                "dd": _f(dd_map.get(d)),
            }
        )
    report["series"] = {
        "points": points,
        "basis": "NAV at market value; TWR index base 100 on the first trade day; benchmark rebased to 100 at its first close on the ledger's first day.",
    }
    report["drawdowns"] = {
        "current": _f(dd_full.iloc[-1]),
        "max": _f(dd_full.min()),
        "periods": drawdown_periods(valid),
    }
    report["periods"] = _periods(twr, bench, pd.Timestamp(valid.index[-1]), first)

    monthly_series = (1.0 + r_all).groupby([r_all.index.year, r_all.index.month]).prod() - 1.0
    annual_series = (1.0 + r_all).groupby(r_all.index.year).prod() - 1.0
    report["returns"] = {
        "monthly": [
            {"month": f"{y:04d}-{m:02d}", "return": _f(v)} for (y, m), v in monthly_series.items()
        ],
        "annual": [{"year": int(y), "return": _f(v)} for y, v in annual_series.items()],
    }

    bench_ret = bench.reindex(r_all.index).pct_change(fill_method=None)
    report["stats"] = _stats(r_all)
    report["ratios"] = _ratios(r_all, valid, years)
    report["distribution"] = _distribution(r_all)
    report["rolling"] = {
        "windows": list(ROLL_WINDOWS),
        "points": _rolling(r_all, bench_ret) if len(r_all) >= ROLL_WINDOWS[0] else [],
    }
    report["relative"] = _relative(r_all, bench_ret)
    report["monte_carlo"] = monte_carlo(r_all, horizon=mc_horizon, seed=mc_seed)
    report["correlation"] = _correlation(px, qty, symbols, missing)

    nav_valid = frame["nav"].dropna()
    nav_last = _f(nav_valid.iloc[-1]) if len(nav_valid) else None
    cost_last = _f(frame["cost"].iloc[-1])
    ratios = report["ratios"]
    report["kpis"] = {
        "nav_last": nav_last,
        "cost_basis_last": cost_last,
        "unrealized_vs_cost": _f(nav_last - cost_last) if nav_last is not None and cost_last is not None else None,
        "twr_total": _f(float(valid.iloc[-1]) / 100.0 - 1.0),
        "cagr": ratios.get("cagr"),
        "vol_annual": report["stats"].get("vol_annual"),
        "sharpe": ratios.get("sharpe"),
        "max_drawdown": report["drawdowns"]["max"],
        "current_drawdown": report["drawdowns"]["current"],
    }
    return report


__all__ = [
    "MC_PATHS",
    "ROLL_WINDOWS",
    "TRADING_DAYS",
    "Trade",
    "build_report",
    "drawdown_periods",
    "monte_carlo",
    "read_ledger",
]


def nav_history(trades: list[Trade], closes: pd.DataFrame) -> pd.DataFrame:
    """Daily NAV frame (``nav``, ``twr``, ``ret``, ``gap``) for planning use.

    Same trade snapping and gap rules as ``build_report``, without the risk statistics, so GOAL
    can seed assumptions from the portfolio NAV without re-implementing it.
    """
    if not trades:
        return pd.DataFrame(columns=["nav", "twr", "ret", "gap"], dtype=float)
    sessions = pd.DatetimeIndex(closes.index.dropna().unique()).sort_values() if len(closes.index) else None
    snapped = _snap_to_sessions(trades, sessions)
    frame, *_ = _nav_frame(snapped, closes, None)
    return frame
