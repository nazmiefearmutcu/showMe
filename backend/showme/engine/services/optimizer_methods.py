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
  Method: the exact Rockafellar-Uryasev linear programme, solved by a dense numpy
  interior-point method with a relative duality-gap certificate. The projected
  subgradient descent with diminishing steps is kept as a cross-check and as the
  fallback when the interior point does not reach tolerance.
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


def decay_scenario_weights(n: int, half_life: float | None) -> np.ndarray:
    """Scenario probabilities for ``n`` days, oldest first, summing to 1.

    ``half_life`` is in trading days: a scenario ``a`` days older than the latest
    one gets weight proportional to 0.5 ** (a / half_life). ``None`` gives the
    uniform (classic sample) weights.
    """
    if n <= 0:
        raise ValueError("decay weights need at least one scenario")
    if half_life is None:
        return np.full(n, 1.0 / n)
    if not (math.isfinite(float(half_life)) and float(half_life) > 0):
        raise ValueError("decay half-life must be a positive number of trading days")
    ages = np.arange(n - 1, -1, -1, dtype=float)
    weights = 0.5 ** (ages / float(half_life))
    return weights / weights.sum()


def effective_scenarios(p: np.ndarray) -> float:
    """Kish effective sample size 1 / sum(p^2) of a scenario weight vector."""
    return float(1.0 / np.sum(np.square(p)))


def _scenario_inputs(
    returns: pd.DataFrame, cov: np.ndarray, decay_half_life: float | None,
) -> tuple[np.ndarray, np.ndarray, np.ndarray | None]:
    """(annualised mu, annualised covariance, scenario weights or None).

    Without decay the caller's inputs pass through unchanged. With decay the
    mean and covariance are re-estimated on the complete-case days with
    exponentially decayed weights; the supplied covariance is then not used.
    """
    if decay_half_life is None:
        return _annualised_mu(returns), cov, None
    complete = returns.dropna()
    if len(complete) < 2:
        raise ValueError(f"decayed estimates need at least two days with a return for every asset; got {len(complete)}")
    R = complete.to_numpy(dtype=float)
    p = decay_scenario_weights(len(R), decay_half_life)
    mu = p @ R
    centred = R - mu
    # Reliability-weighted covariance: the 1 - sum(p^2) factor is the unbiased correction, so a
    # half-life long enough to make the weights uniform reproduces the ddof=1 sample covariance.
    reliability = 1.0 - float(np.sum(np.square(p)))
    weighted_cov = (centred * p[:, None]).T @ centred / reliability
    return mu * TRADING_DAYS, weighted_cov * TRADING_DAYS, p


def _decay_extra(decay_half_life: float | None, p: np.ndarray | None) -> dict[str, Any]:
    if decay_half_life is None or p is None:
        return {}
    return {
        "decay_half_life": float(decay_half_life),
        "effective_scenarios": effective_scenarios(p),
        "covariance_estimator": "decay_weighted_sample",
    }


def risk_contributions(weights: np.ndarray, cov: np.ndarray) -> np.ndarray:
    """Fractional risk contribution w_i (Sigma w)_i / (w' Sigma w); sums to 1."""
    var = float(weights @ cov @ weights)
    if not var > 0:
        return np.full(weights.shape, np.nan)
    return weights * (cov @ weights) / var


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


def hrp_allocation(
    returns: pd.DataFrame, cov: np.ndarray, rf: float, *, decay_half_life: float | None = None,
) -> Allocation:
    mu, cov, p = _scenario_inputs(returns, cov, decay_half_life)
    w = hrp_weights(cov)
    ret, vol, sharpe = _portfolio_stats(w, mu, cov, rf)
    return Allocation(list(returns.columns), w, vol, ret, sharpe, converged=True,
                      extra=_decay_extra(decay_half_life, p))


# ------------------------------------------------------- simple methods ---

def inverse_volatility_allocation(
    returns: pd.DataFrame, cov: np.ndarray, rf: float, *, decay_half_life: float | None = None,
) -> Allocation:
    mu, cov, p = _scenario_inputs(returns, cov, decay_half_life)
    sigma = np.sqrt(np.clip(np.diag(cov), 1e-18, None))
    w = (1.0 / sigma) / np.sum(1.0 / sigma)
    ret, vol, sharpe = _portfolio_stats(w, mu, cov, rf)
    return Allocation(list(returns.columns), w, vol, ret, sharpe, converged=True,
                      extra=_decay_extra(decay_half_life, p))


def equal_weight_allocation(
    returns: pd.DataFrame, cov: np.ndarray, rf: float, *, decay_half_life: float | None = None,
) -> Allocation:
    mu, cov, p = _scenario_inputs(returns, cov, decay_half_life)
    n = returns.shape[1]
    w = np.full(n, 1.0 / n)
    ret, vol, sharpe = _portfolio_stats(w, mu, cov, rf)
    return Allocation(list(returns.columns), w, vol, ret, sharpe, converged=True,
                      extra=_decay_extra(decay_half_life, p))


def max_diversification_allocation(
    returns: pd.DataFrame, cov: np.ndarray, rf: float, *, max_iter: int = 2000, tol: float = 1e-10,
    decay_half_life: float | None = None,
) -> Allocation:
    mu, cov, p = _scenario_inputs(returns, cov, decay_half_life)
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
    ret, vol, sharpe = _portfolio_stats(w, mu, cov, rf)
    return Allocation(
        list(returns.columns), w, vol, ret, sharpe, converged=converged, iterations=it,
        extra={"diversification_ratio": float(current), **_decay_extra(decay_half_life, p)},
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
    """Return (VaR, CVaR) of a loss sample at tail level ``alpha`` (e.g. 0.05).

    Tail mean over the losses at or above the alpha-quantile. This is the
    estimator the subgradient cross-check solver reports.
    """
    var = float(np.quantile(losses, 1.0 - alpha))
    tail = losses[losses >= var]
    cvar = float(tail.mean()) if tail.size else var
    return var, cvar


def rockafellar_uryasev_cvar(
    losses: np.ndarray, alpha: float, p: np.ndarray | None = None,
) -> tuple[float, float]:
    """Exact (VaR, CVaR) of a discrete loss distribution via Rockafellar-Uryasev.

    CVaR_alpha = min_z { z + E[(L - z)^+] / alpha }. The minimiser is the
    (1 - alpha) quantile z = VaR, so the value is evaluated there. ``p`` gives the
    scenario probabilities (uniform when None). With alpha * T an integer and
    uniform p this is exactly the mean of the worst alpha * T losses.
    """
    losses = np.asarray(losses, dtype=float)
    T = losses.size
    p = np.full(T, 1.0 / T) if p is None else np.asarray(p, dtype=float)
    order = np.argsort(losses, kind="stable")
    cum = np.cumsum(p[order])
    idx = min(int(np.searchsorted(cum, 1.0 - alpha - 1e-12, side="left")), T - 1)
    var = float(losses[order][idx])
    cvar = var + float(np.sum(p * np.maximum(losses - var, 0.0))) / alpha
    return var, cvar


def _max_step(v: np.ndarray, dv: np.ndarray) -> float:
    """Largest step t with v + t * dv >= 0 (inf when no component decreases)."""
    neg = dv < 0
    if not np.any(neg):
        return math.inf
    return float(np.min(-v[neg] / dv[neg]))


def _cholesky_solve(L: np.ndarray, rhs: np.ndarray) -> np.ndarray:
    """Solve (L L') x = rhs by forward and back substitution (L lower triangular).

    LAPACK's general solve is slow on some BLAS builds; the factor-once triangular
    sweeps are cheap for the dense normal matrices used here.
    """
    m = rhs.size
    y = np.empty(m)
    for i in range(m):
        y[i] = (rhs[i] - L[i, :i] @ y[:i]) / L[i, i]
    x = np.empty(m)
    for i in range(m - 1, -1, -1):
        x[i] = (y[i] - L[i + 1:, i] @ x[i + 1:]) / L[i, i]
    return x


def _lp_interior_point(
    c: np.ndarray, A: np.ndarray, b: np.ndarray, *, tol: float = 1e-7, max_iter: int = 120,
    stall_window: int = 12,
) -> tuple[np.ndarray, dict[str, Any]]:
    """Mehrotra predictor-corrector primal-dual interior point for min c'x, Ax = b, x >= 0.

    Dense numpy only (no scipy). Starts from x = z = 1, y = 0 and works with
    infeasible iterates, so a feasible bounded LP converges from any start. The
    diagnostics report the relative primal residual, dual residual and duality
    gap; status is ``optimal`` when all three are below ``tol``.

    The normal equations lose accuracy once the iterates become extreme, so the
    returned point is the best iterate (smallest worst residual), not the last
    one. The run stops early with status ``stalled`` when the best residual has
    not improved for ``stall_window`` iterations.
    """
    m, N = A.shape
    x = np.ones(N)
    z = np.ones(N)
    y = np.zeros(m)
    nb = 1.0 + float(np.linalg.norm(b))
    nc = 1.0 + float(np.linalg.norm(c))
    status = "max_iterations"
    it = 0
    pres = dres = gap = math.inf
    best_x = x.copy()
    best: dict[str, Any] = {"merit": math.inf, "it": 0, "pres": math.inf, "dres": math.inf, "gap": math.inf}
    for it in range(1, max_iter + 1):
        rp = b - A @ x
        rd = c - A.T @ y - z
        mu = float(x @ z) / N
        pres = float(np.linalg.norm(rp)) / nb
        dres = float(np.linalg.norm(rd)) / nc
        pobj = float(c @ x)
        dobj = float(b @ y)
        gap = abs(pobj - dobj) / (1.0 + abs(pobj))
        merit = max(pres, dres, gap)
        if merit < best["merit"]:
            best = {"merit": merit, "it": it, "pres": pres, "dres": dres, "gap": gap}
            best_x = x.copy()
        if pres < tol and dres < tol and gap < tol:
            status = "optimal"
            best_x = x.copy()
            best = {"merit": merit, "it": it, "pres": pres, "dres": dres, "gap": gap}
            break
        if it - best["it"] >= stall_window:
            status = "stalled"
            break
        D = x / z
        M = (A * D) @ A.T
        scale = max(float(np.max(np.abs(np.diag(M)))), 1.0)
        L = None
        for reg in (1e-13, 1e-11, 1e-9, 1e-7):
            try:
                L = np.linalg.cholesky(M + reg * scale * np.eye(m))
                break
            except np.linalg.LinAlgError:
                continue
        if L is None:
            status = "numerical_failure"
            break

        def direction(rc: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
            rhs = rp - A @ (rc / z) + A @ (D * rd)
            dy = _cholesky_solve(L, rhs)
            dz = rd - A.T @ dy
            dx = (rc - x * dz) / z
            return dx, dy, dz

        dxa, _, dza = direction(-x * z)
        ap_aff = min(1.0, _max_step(x, dxa))
        ad_aff = min(1.0, _max_step(z, dza))
        mu_aff = float((x + ap_aff * dxa) @ (z + ad_aff * dza)) / N
        sigma = (mu_aff / mu) ** 3 if mu > 0 else 0.0
        dx, dy, dz = direction(sigma * mu - x * z - dxa * dza)
        ap = min(1.0, 0.99 * _max_step(x, dx))
        ad = min(1.0, 0.99 * _max_step(z, dz))
        x = x + ap * dx
        y = y + ad * dy
        z = z + ad * dz
    if status != "optimal" and best["merit"] < math.inf:
        # Report the best iterate, not the one the loop stopped on.
        x = best_x
    info: dict[str, Any] = {
        "status": status,
        "iterations": it,
        "best_iteration": int(best["it"]),
        "primal_residual": float(best["pres"]) if best["merit"] < math.inf else pres,
        "dual_residual": float(best["dres"]) if best["merit"] < math.inf else dres,
        "relative_gap": float(best["gap"]) if best["merit"] < math.inf else gap,
        "objective": float(c @ x),
    }
    return x, info


def _cvar_lp(R: np.ndarray, p: np.ndarray, alpha: float) -> tuple[np.ndarray, dict[str, Any]]:
    """Solve min_w CVaR_alpha(-R w) over the simplex as the Rockafellar-Uryasev LP.

    Variables, all non-negative: weights w (n), a shifted VaR threshold zeta' (zeta =
    zeta' - bound), tail excesses u (T) and slacks s (T). Constraints: u_t + (R_t . w)
    + zeta' - s_t = bound for every scenario, and sum(w) = 1. Objective:
    zeta' + (1/alpha) sum_t p_t u_t, which equals zeta + E[(L - zeta)+]/alpha up to the
    shift. Returns are scaled to percent for conditioning; the objective is reported
    back in decimal units.
    """
    T, n = R.shape
    Rp = R * 100.0
    # Shifted threshold: zeta = zeta' - bound with zeta' >= 0. Every loss, and so
    # the VaR minimiser, lies in [-M, M] with M = max|Rp|, so zeta' >= 1 at the
    # optimum. Splitting a free variable into two non-negative parts instead
    # leaves an unbounded ray (both parts shift together) that the interior
    # point iterates run away along.
    bound = float(np.max(np.abs(Rp))) + 1.0
    N = n + 1 + 2 * T
    rows = np.arange(T)
    A = np.zeros((T + 1, N))
    A[:T, :n] = Rp
    A[:T, n] = 1.0
    A[rows, n + 1 + rows] = 1.0
    A[rows, n + 1 + T + rows] = -1.0
    A[T, :n] = 1.0
    b = np.zeros(T + 1)
    b[:T] = bound
    b[T] = 1.0
    c = np.zeros(N)
    c[n] = 1.0
    c[n + 1:n + 1 + T] = p / alpha
    x, info = _lp_interior_point(c, A, b)
    # Objective is in percent units; report it back as a decimal loss.
    info["objective"] = (info["objective"] - bound) / 100.0
    return x[:n], info


def _clean_simplex(w: np.ndarray) -> np.ndarray:
    """Clip interior-point round-off to the long-only simplex."""
    w = np.clip(np.asarray(w, dtype=float), 0.0, None)
    total = float(w.sum())
    if not total > 0:
        return np.full(w.size, 1.0 / w.size)
    return w / total


def cvar_allocation(
    returns: pd.DataFrame,
    cov: np.ndarray,
    rf: float,
    *,
    alpha: float = 0.05,
    iterations: int = 3000,
    decay_half_life: float | None = None,
    solver: str = "lp",
) -> Allocation:
    """Minimise historical CVaR_alpha of the daily portfolio loss over the simplex.

    ``solver="lp"`` (default) solves the Rockafellar-Uryasev linear programme
    exactly to interior-point tolerance with a dense numpy solver. ``"subgradient"``
    runs the older projected subgradient method, kept as a cross-check.
    Scenarios are the complete-case days, so a NaN never reaches the loss sample.
    ``decay_half_life`` (trading days) weights recent scenarios more heavily.
    """
    if not 0.0 < alpha < 0.5:
        raise ValueError("cvar alpha must be in (0, 0.5)")
    if solver not in ("lp", "subgradient"):
        raise ValueError(f"cvar solver must be 'lp' or 'subgradient', got {solver!r}")
    complete = returns.dropna()
    if len(complete) < 2:
        raise ValueError(f"CVaR needs at least two days with a return for every asset; got {len(complete)}")
    R = complete.to_numpy(dtype=float)
    T, n = R.shape
    p = decay_scenario_weights(T, decay_half_life)
    mu, cov_ann, _ = _scenario_inputs(returns, cov, decay_half_life)
    lp_info: dict[str, Any] | None = None
    method = "rockafellar_uryasev_lp_interior_point"
    converged: bool | None = None
    iters: int | None = None
    if solver == "lp":
        w_lp, lp_info = _cvar_lp(R, p, alpha)
        w = _clean_simplex(w_lp)
        converged = lp_info["status"] == "optimal"
        iters = int(lp_info["iterations"])
        if not converged:
            # Fall back to the subgradient cross-check and say so in the payload.
            solver = "subgradient"
            method = "projected_subgradient_rockafellar_uryasev_fallback"
    if solver == "subgradient":
        w, iters_sub = _cvar_subgradient(R, p, alpha, iterations)
        # The iteration count reports the solver that produced the weights.
        iters = iters_sub
        if lp_info is None:
            method = "projected_subgradient_rockafellar_uryasev"
            converged = None
    var, cvar = rockafellar_uryasev_cvar(-(R @ w), alpha, p)
    ret, vol, sharpe = _portfolio_stats(w, mu, cov_ann, rf)
    equal = np.full(n, 1.0 / n)
    _, equal_cvar = rockafellar_uryasev_cvar(-(R @ equal), alpha, p)
    extra: dict[str, Any] = {
        "alpha": alpha,
        "var_1d": var,
        "cvar_1d": cvar,
        "equal_weight_cvar_1d": equal_cvar,
        "tail_scenarios": max(1, int(math.ceil(alpha * T))),
        "scenarios": int(T),
        "method": method,
        "solver": solver,
    }
    if lp_info is not None:
        extra["lp_status"] = lp_info["status"]
        extra["lp_objective_1d"] = float(lp_info["objective"])
        extra["lp_relative_gap"] = float(lp_info["relative_gap"])
        extra["lp_iterations"] = int(lp_info["iterations"])
    extra.update(_decay_extra(decay_half_life, p))
    return Allocation(
        list(returns.columns), w, vol, ret, sharpe, converged=converged, iterations=iters, extra=extra,
    )


def _cvar_subgradient(
    R: np.ndarray, p: np.ndarray, alpha: float, iterations: int,
) -> tuple[np.ndarray, int]:
    """Normalised projected subgradient descent on the Rockafellar-Uryasev CVaR.

    The subgradient of the CVaR in w is -(1/alpha) sum_{L_t > VaR} p_t R_t, the
    envelope-theorem gradient at the optimal threshold. Diminishing steps and
    best-iterate tracking. Returns (best weights, iterations run).
    """
    n = R.shape[1]

    def evaluate(w: np.ndarray) -> tuple[float, np.ndarray]:
        losses = -(R @ w)
        var, cvar = rockafellar_uryasev_cvar(losses, alpha, p)
        active = losses > var
        grad = -(p[active, None] * R[active]).sum(axis=0) / alpha
        return cvar, grad

    w = np.full(n, 1.0 / n)
    best_w = w.copy()
    best_val, _ = evaluate(w)
    ran = 0
    for k in range(1, iterations + 1):
        ran = k
        _, grad = evaluate(w)
        norm = float(np.linalg.norm(grad))
        if norm == 0.0:
            break
        w = project_simplex(w - (0.1 / math.sqrt(k)) * grad / norm)
        current, _ = evaluate(w)
        if current < best_val:
            best_val = current
            best_w = w.copy()
    return best_w, ran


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
