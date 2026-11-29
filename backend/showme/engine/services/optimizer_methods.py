"""Additional long-only allocation methods for PORT_OPT (numpy / pandas only).

* Hierarchical risk parity (Lopez de Prado 2016): single-linkage clustering
  on the correlation distance sqrt(0.5 (1 - rho)), quasi-diagonalisation of
  the dendrogram leaves, then recursive bisection with inverse-variance
  allocation inside each cluster.
* Inverse volatility: weights proportional to 1 / sigma_i.
* Maximum diversification (Choueifaty & Coignard 2008): maximise
  DR(w) = (w . sigma) / sqrt(w' Cov w) over the simplex by monotone projected
  gradient ascent with backtracking, started from inverse volatility.
* Mean-CVaR (Rockafellar & Uryasev 2000): minimise CVaR_alpha of the portfolio
  loss over historical scenarios. For fixed weights the optimal threshold is
  the alpha-quantile of the loss, so the search runs over the simplex only.
  Method: normalised projected subgradient descent with diminishing steps and
  best-iterate tracking. This is an approximate solver for a convex problem;
  the result reports its iteration count and the achieved CVaR so the gap is
  visible. It is not a certified LP optimum.
* Equal weight: 1/n.
* Buy-and-hold backtest of fixed weight vectors (no rebalancing) and the
  one-off turnover of moving from the current weights to a target.
* Discrete whole-share allocation: floor each target position, then greedily
  buy the single share that closes the largest remaining deficit while cash
  allows. Leftover cash and per-symbol rounding error are reported.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any

import numpy as np
import pandas as pd

TRADING_DAYS = 252


@dataclass
class Allocation:
    symbols: list[str]
    weights: np.ndarray
    volatility: float
    expected_return: float
    sharpe: float
    converged: bool | None = None
    iterations: int | None = None
    extra: dict[str, Any] = field(default_factory=dict)

    def weight_dict(self) -> dict[str, float]:
        return {s: float(w) for s, w in zip(self.symbols, self.weights)}


def _cov_to_corr(cov: np.ndarray) -> np.ndarray:
    d = np.sqrt(np.clip(np.diag(cov), 1e-18, None))
    return cov / np.outer(d, d)


def _portfolio_stats(w: np.ndarray, mu: np.ndarray, cov: np.ndarray, rf: float) -> tuple[float, float, float]:
    ret = float(w @ mu)
    vol = math.sqrt(max(float(w @ cov @ w), 0.0))
    sharpe = (ret - rf) / vol if vol > 0 else float("nan")
    return ret, vol, sharpe


def _annualised_mu(returns: pd.DataFrame) -> np.ndarray:
    return returns.mean().to_numpy(dtype=float) * TRADING_DAYS


def project_simplex(v: np.ndarray) -> np.ndarray:
    """Euclidean projection onto {w >= 0, sum w = 1}."""
    n = v.size
    u = np.sort(v)[::-1]
    css = np.cumsum(u)
    rho_candidates = u * np.arange(1, n + 1) > (css - 1.0)
    rho = int(np.nonzero(rho_candidates)[0][-1])
    theta = (css[rho] - 1.0) / (rho + 1.0)
    return np.clip(v - theta, 0.0, None)


# ---------------------------------------------------------------- HRP ---

def _single_linkage(dist: np.ndarray) -> list[tuple[int, int]]:
    """Agglomerative single-linkage merges. Returns the merge order as pairs of cluster ids.

    Single linkage (the minimum pairwise distance between two clusters) is the
    linkage used by the original HRP paper.

    Cluster ids follow the scipy convention: leaves are 0..n-1 and the k-th
    merge creates id n + k.
    """
    n = dist.shape[0]
    members: dict[int, list[int]] = {i: [i] for i in range(n)}
    active = list(range(n))
    merges: list[tuple[int, int]] = []
    next_id = n
    while len(active) > 1:
        best = None
        best_d = math.inf
        for ai in range(len(active)):
            for bi in range(ai + 1, len(active)):
                a, b = active[ai], active[bi]
                d = float(np.min(dist[np.ix_(members[a], members[b])]))
                if d < best_d:
                    best_d = d
                    best = (a, b)
        assert best is not None
        a, b = best
        merges.append((a, b))
        members[next_id] = members.pop(a) + members.pop(b)
        active = [c for c in active if c not in (a, b)] + [next_id]
        next_id += 1
    return merges


def _leaf_order(merges: list[tuple[int, int]], n: int) -> list[int]:
    if n == 1:
        return [0]
    children: dict[int, tuple[int, int]] = {n + k: pair for k, pair in enumerate(merges)}
    root = n + len(merges) - 1
    order: list[int] = []
    stack = [root]
    while stack:
        node = stack.pop()
        if node < n:
            order.append(node)
        else:
            left, right = children[node]
            stack.append(right)
            stack.append(left)
    return order


def _cluster_variance(cov: np.ndarray, items: list[int]) -> float:
    sub = cov[np.ix_(items, items)]
    inv_diag = 1.0 / np.clip(np.diag(sub), 1e-18, None)
    w = inv_diag / inv_diag.sum()
    return float(w @ sub @ w)


def hrp_weights(cov: np.ndarray) -> np.ndarray:
    """Hierarchical risk parity weights for a covariance matrix (original asset order)."""
    n = cov.shape[0]
    if n == 1:
        return np.ones(1)
    corr = _cov_to_corr(cov)
    dist = np.sqrt(np.clip(0.5 * (1.0 - corr), 0.0, None))
    np.fill_diagonal(dist, 0.0)
    merges = _single_linkage(dist)
    order = _leaf_order(merges, n)
    weights = np.ones(n)
    clusters: list[list[int]] = [order]
    while clusters:
        nxt: list[list[int]] = []
        for items in clusters:
            if len(items) < 2:
                continue
            half = len(items) // 2
            left, right = items[:half], items[half:]
            var_l = _cluster_variance(cov, left)
            var_r = _cluster_variance(cov, right)
            alpha = 1.0 - var_l / (var_l + var_r) if (var_l + var_r) > 0 else 0.5
            weights[left] *= alpha
            weights[right] *= 1.0 - alpha
            nxt.extend([left, right])
        clusters = nxt
    total = weights.sum()
    return weights / total if total > 0 else np.full(n, 1.0 / n)


def hrp_allocation(returns: pd.DataFrame, cov: np.ndarray, rf: float) -> Allocation:
    mu = _annualised_mu(returns)
    w = hrp_weights(cov)
    ret, vol, sharpe = _portfolio_stats(w, mu, cov, rf)
    return Allocation(list(returns.columns), w, vol, ret, sharpe, converged=True)


# ------------------------------------------------------- simple methods ---

def inverse_volatility_allocation(returns: pd.DataFrame, cov: np.ndarray, rf: float) -> Allocation:
    sigma = np.sqrt(np.clip(np.diag(cov), 1e-18, None))
    w = (1.0 / sigma) / np.sum(1.0 / sigma)
    ret, vol, sharpe = _portfolio_stats(w, _annualised_mu(returns), cov, rf)
    return Allocation(list(returns.columns), w, vol, ret, sharpe, converged=True)


def equal_weight_allocation(returns: pd.DataFrame, cov: np.ndarray, rf: float) -> Allocation:
    n = returns.shape[1]
    w = np.full(n, 1.0 / n)
    ret, vol, sharpe = _portfolio_stats(w, _annualised_mu(returns), cov, rf)
    return Allocation(list(returns.columns), w, vol, ret, sharpe, converged=True)


def max_diversification_allocation(
    returns: pd.DataFrame, cov: np.ndarray, rf: float, *, max_iter: int = 2000, tol: float = 1e-10,
) -> Allocation:
    sigma = np.sqrt(np.clip(np.diag(cov), 1e-18, None))

    def diversification(w: np.ndarray) -> float:
        var = float(w @ cov @ w)
        return float(w @ sigma) / math.sqrt(var) if var > 0 else -math.inf

    inv = (1.0 / sigma) / np.sum(1.0 / sigma)
    w = inv.copy()
    current = diversification(w)
    step = 1.0
    converged = False
    it = 0
    for it in range(1, max_iter + 1):
        var = float(w @ cov @ w)
        s = math.sqrt(var)
        grad = sigma / s - (float(w @ sigma)) * (cov @ w) / (s ** 3)
        accepted = False
        for _ in range(40):
            cand = project_simplex(w + step * grad)
            value = diversification(cand)
            if value > current + tol:
                accepted = True
                break
            step *= 0.5
        if not accepted:
            converged = True
            break
        improvement = value - current
        w, current = cand, value
        step *= 1.5
        if improvement < tol:
            converged = True
            break
    ret, vol, sharpe = _portfolio_stats(w, _annualised_mu(returns), cov, rf)
    return Allocation(
        list(returns.columns), w, vol, ret, sharpe, converged=converged, iterations=it,
        extra={"diversification_ratio": float(current)},
    )


# ------------------------------------------------- minimum tracking error ---

def min_tracking_error_allocation(
    returns: pd.DataFrame,
    benchmark: pd.Series,
    cov: np.ndarray,
    rf: float,
    *,
    benchmark_symbol: str = "SPY",
    max_iter: int = 20000,
    tol: float = 1e-12,
) -> Allocation:
    """Long-only weights that minimise ex-ante tracking error against a benchmark.

    The active daily return is ``R w - b``, so its variance is
    ``w' Sigma w - 2 w' c + var(b)`` where ``Sigma`` is the covariance estimator
    the run selected (annualised ``cov``) and ``c`` is the sample covariance of
    each asset with the benchmark. This is a convex quadratic over the simplex,
    solved by projected gradient descent with the step 1/L (L = 2 lambda_max(Sigma)),
    so the objective never increases. Only dates where every asset and the
    benchmark have a return are used; too few such dates is an error, never a
    filled series.
    """
    aligned = pd.concat([returns, benchmark.rename("__benchmark__")], axis=1, join="inner").dropna()
    if len(aligned) < 20:
        raise ValueError(
            f"tracking error needs at least 20 days with a return for every asset and {benchmark_symbol}; "
            f"got {len(aligned)}"
        )
    R = aligned.iloc[:, :-1].to_numpy(dtype=float)
    b = aligned["__benchmark__"].to_numpy(dtype=float)
    n = R.shape[1]
    sigma = np.asarray(cov, dtype=float) * 1.0
    centred_r = R - R.mean(axis=0)
    centred_b = b - b.mean()
    c = (centred_r.T @ centred_b) / (len(b) - 1) * TRADING_DAYS
    var_b = float(centred_b @ centred_b / (len(b) - 1)) * TRADING_DAYS
    lipschitz = 2.0 * float(np.max(np.linalg.eigvalsh((sigma + sigma.T) / 2.0)))
    step = 1.0 / max(lipschitz, 1e-12)

    def te_squared(w: np.ndarray) -> float:
        return max(float(w @ sigma @ w - 2.0 * (w @ c) + var_b), 0.0)

    w = np.full(n, 1.0 / n)
    converged = False
    it = 0
    for it in range(1, max_iter + 1):
        grad = 2.0 * (sigma @ w - c)
        nxt = project_simplex(w - step * grad)
        if float(np.max(np.abs(nxt - w))) < tol:
            w = nxt
            converged = True
            break
        w = nxt
    te_ann = math.sqrt(te_squared(w))
    mu = _annualised_mu(returns)
    ret, vol, sharpe = _portfolio_stats(w, mu, sigma, rf)
    active_mean = float(np.mean(R @ w - b)) * TRADING_DAYS
    return Allocation(
        list(returns.columns), w, vol, ret, sharpe, converged=converged, iterations=it,
        extra={
            "benchmark": benchmark_symbol,
            "tracking_error": te_ann,
            "active_return": active_mean,
            "benchmark_vol": math.sqrt(var_b),
            "scenarios": int(len(aligned)),
            "method": "projected_gradient_min_tracking_error",
        },
    )


# ------------------------------------------------------------- CVaR ---

def cvar_of_losses(losses: np.ndarray, alpha: float) -> tuple[float, float]:
    """Return (VaR, CVaR) of a loss sample at tail level ``alpha`` (e.g. 0.05)."""
    var = float(np.quantile(losses, 1.0 - alpha))
    tail = losses[losses >= var]
    cvar = float(tail.mean()) if tail.size else var
    return var, cvar


def cvar_allocation(
    returns: pd.DataFrame,
    cov: np.ndarray,
    rf: float,
    *,
    alpha: float = 0.05,
    iterations: int = 3000,
) -> Allocation:
    """Minimise historical CVaR_alpha of the daily portfolio loss over the simplex.

    Scenarios are the complete-case days: a day where any asset has no return
    is dropped, so a NaN can never reach the loss sample. The result reports how
    many complete scenarios were used.
    """
    if not 0.0 < alpha < 0.5:
        raise ValueError("cvar alpha must be in (0, 0.5)")
    complete = returns.dropna()
    if len(complete) < 2:
        raise ValueError(f"CVaR needs at least two days with a return for every asset; got {len(complete)}")
    R = complete.to_numpy(dtype=float)
    T, n = R.shape
    tail_count = max(1, int(math.ceil(alpha * T)))

    def evaluate(w: np.ndarray) -> tuple[float, float, np.ndarray]:
        losses = -(R @ w)
        var, cvar = cvar_of_losses(losses, alpha)
        # Subgradient of CVaR wrt w: mean over the worst tail of -r_t.
        order = np.argsort(losses)[::-1][:tail_count]
        grad = -R[order].mean(axis=0)
        return var, cvar, grad

    w = np.full(n, 1.0 / n)
    best_w = w.copy()
    _, best_val, _ = evaluate(w)
    current = best_val
    for k in range(1, iterations + 1):
        _, _, grad = evaluate(w)
        norm = float(np.linalg.norm(grad))
        if norm == 0.0:
            break
        step = 0.1 / math.sqrt(k)
        w = project_simplex(w - step * grad / norm)
        _, current, _ = evaluate(w)
        if current < best_val:
            best_val = current
            best_w = w.copy()
    w = best_w
    losses = -(R @ w)
    var, cvar = cvar_of_losses(losses, alpha)
    mu = _annualised_mu(returns)
    ret, vol, sharpe = _portfolio_stats(w, mu, cov, rf)
    equal = np.full(n, 1.0 / n)
    _, equal_cvar = cvar_of_losses(-(R @ equal), alpha)
    return Allocation(
        list(returns.columns), w, vol, ret, sharpe, converged=None, iterations=iterations,
        extra={
            "alpha": alpha,
            "var_1d": var,
            "cvar_1d": cvar,
            "equal_weight_cvar_1d": equal_cvar,
            "tail_scenarios": tail_count,
            "scenarios": int(T),
            "method": "projected_subgradient_rockafellar_uryasev",
        },
    )


# --------------------------------------------------------- backtest ---

def buy_and_hold_backtest(
    returns: pd.DataFrame,
    weights: dict[str, float],
    *,
    rf: float = 0.0,
    current_weights: dict[str, float] | None = None,
) -> dict[str, Any]:
    """Buy-and-hold equity curve for a fixed weight vector (no rebalancing).

    Positions drift with prices. ``initial_turnover`` is the one-off trade from
    ``current_weights`` (when supplied) to ``weights``: half the sum of absolute
    weight changes.
    """
    cols = [c for c in returns.columns if c in weights]
    if not cols:
        return {"status": "no_overlap", "series": [], "stats": {}}
    w = np.array([float(weights[c]) for c in cols], dtype=float)
    total = w.sum()
    if total <= 0:
        return {"status": "no_overlap", "series": [], "stats": {}}
    w = w / total
    sub = returns[cols].dropna()
    if sub.empty:
        return {"status": "no_overlap", "series": [], "stats": {}}
    growth = (1.0 + sub.to_numpy(dtype=float)).cumprod(axis=0)
    # value_t = sum_i w_i * growth_i,t  (units invested at the first date)
    value = np.concatenate([[1.0], (growth * w).sum(axis=1)])
    # The base (100) is shown on the first common date; the close of that same date
    # follows it, so the first two plotted points share that date.
    dates = [pd.Timestamp(sub.index[0]).date().isoformat()] + [
        pd.Timestamp(d).date().isoformat() for d in sub.index
    ]
    daily = value[1:] / value[:-1] - 1.0
    years = max(len(daily), 1) / TRADING_DAYS
    final = float(value[-1])
    cagr = final ** (1.0 / years) - 1.0 if final > 0 and years > 0 else None
    vol = float(np.std(daily, ddof=1) * math.sqrt(TRADING_DAYS)) if daily.size > 1 else None
    mean_ann = float(np.mean(daily) * TRADING_DAYS) if daily.size else None
    sharpe = (mean_ann - rf) / vol if vol and vol > 0 and mean_ann is not None else None
    peak = np.maximum.accumulate(value)
    max_dd = float((value / peak - 1.0).min())
    turnover = None
    if current_weights is not None:
        cur = np.array([float(current_weights.get(c, 0.0)) for c in cols], dtype=float)
        cur_total = cur.sum()
        if cur_total > 0:
            cur = cur / cur_total
            turnover = float(0.5 * np.abs(w - cur).sum())
    step = max(1, len(dates) // 400)
    series = [{"date": dates[i], "value": float(value[i]) * 100.0} for i in range(0, len(dates), step)]
    if series[-1]["date"] != dates[-1]:
        series.append({"date": dates[-1], "value": float(value[-1]) * 100.0})
    return {
        "status": "ok",
        "series": series,
        "stats": {
            "total_return": final - 1.0,
            "cagr": cagr,
            "volatility": vol,
            "sharpe": sharpe,
            "max_drawdown": max_dd,
            "initial_turnover": turnover,
            "periods": int(daily.size),
            "symbols": cols,
        },
    }


# --------------------------------------------------- discrete allocation ---

def discrete_allocation(
    weights: dict[str, float],
    prices: dict[str, float],
    capital: float,
) -> dict[str, Any]:
    """Whole-share allocation of ``weights`` with ``capital`` and leftover cash.

    Symbols without a positive price are left out and reported. A share is bought
    only when its price fits the remaining cash and its symbol is still below
    target value, so no symbol is pushed above target by the leftover-cash pass.
    """
    if not math.isfinite(capital) or capital <= 0:
        raise ValueError("capital must be a positive number")
    usable = {s: float(w) for s, w in weights.items()
              if s in prices and prices[s] is not None and float(prices[s]) > 0 and float(w) > 0}
    missing_price = sorted(s for s in weights if s not in usable and float(weights[s]) > 0)
    total_w = sum(usable.values())
    if total_w <= 0:
        return {"shares": {}, "leftover_cash": float(capital), "allocated": 0.0,
                "missing_price": missing_price, "rows": []}
    target = {s: capital * w / total_w for s, w in usable.items()}
    shares = {s: int(math.floor(target[s] / prices[s])) for s in usable}
    cash = capital - sum(shares[s] * prices[s] for s in usable)
    while True:
        # Only a symbol still below its target may take an extra share; otherwise
        # leftover cash stays visible instead of overweighting a symbol.
        fitting = [
            s for s in usable
            if prices[s] <= cash + 1e-9 and target[s] - shares[s] * prices[s] > 0.0
        ]
        if not fitting:
            break
        best = max(fitting, key=lambda s: (target[s] - shares[s] * prices[s]) / prices[s])
        shares[best] += 1
        cash -= prices[best]
    rows: list[dict[str, Any]] = []
    for s in usable:
        value = shares[s] * prices[s]
        rows.append({
            "symbol": s,
            "shares": shares[s],
            "price": float(prices[s]),
            "allocated_value": value,
            "target_value": target[s],
            "rounding_error": value - target[s],
            "realised_weight": value / (capital - cash) if capital - cash > 0 else 0.0,
        })
    return {
        "shares": {r["symbol"]: r["shares"] for r in rows},
        "leftover_cash": float(cash),
        "allocated": float(capital - cash),
        "missing_price": missing_price,
        "rows": rows,
    }
