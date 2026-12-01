"""Pre-trade slippage from a real order-book walk, Avellaneda-Stoikov quotes, and VPIN and PIN toxic-flow estimators.

walk_book consumes the level ladder as published (price, size) and fills the
order level by level. It never assumes depth beyond what is displayed: if the
size exceeds the displayed depth the result says so and reports the filled part.

avellaneda_stoikov follows the Avellaneda and Stoikov (2008) market-making
model: reservation price r = s - q * gamma * sigma^2 * (T - t) and optimal
spread gamma * sigma^2 * (T - t) + (2 / gamma) * ln(1 + gamma / k). The order
arrival intensity k is a model assumption supplied by the caller. Output is a
model quote, not trading advice.
"""

from __future__ import annotations

import math
from typing import Sequence

import numpy as np

Level = tuple[float, float]


class BookError(ValueError):
    """Raised for invalid book or model inputs."""


def _clean_levels(levels: Sequence[Level], side: str) -> list[Level]:
    out: list[Level] = []
    for price, size in levels:
        p = float(price)
        s = float(size)
        if not (math.isfinite(p) and math.isfinite(s)) or p <= 0 or s < 0:
            raise BookError("book levels must have positive finite prices and non-negative sizes")
        if s > 0:
            out.append((p, s))
    if side == "buy":
        out.sort(key=lambda lv: lv[0])
    else:
        out.sort(key=lambda lv: -lv[0])
    return out


def walk_book(levels_asks: Sequence[Level], levels_bids: Sequence[Level], side: str, size: float) -> dict:
    """Walk the ladder for a market order of `size` base units.

    side "buy" consumes asks (ascending), "sell" consumes bids (descending).
    Slippage is measured against the touch: (avg - best) / best in bps, signed
    so that a worse fill is positive.
    """
    if side not in ("buy", "sell"):
        raise BookError("side must be 'buy' or 'sell'")
    if size <= 0 or not math.isfinite(size):
        raise BookError("size must be a positive number")
    ladder = _clean_levels(levels_asks if side == "buy" else levels_bids, side)
    if not ladder:
        return {"side": side, "size": float(size), "status": "no_depth", "avg_fill": None, "slippage_bps": None}
    best = ladder[0][0]
    remaining = float(size)
    cost = 0.0
    filled = 0.0
    levels_used = 0
    for price, avail in ladder:
        if remaining <= 0:
            break
        take = min(avail, remaining)
        cost += take * price
        filled += take
        remaining -= take
        levels_used += 1
    avg = cost / filled if filled > 0 else None
    sign = 1.0 if side == "buy" else -1.0
    slip_bps = None
    if avg is not None:
        slip_bps = sign * (avg - best) / best * 10_000.0
    status = "full" if remaining <= 1e-12 else "exceeds_displayed_depth"
    return {
        "side": side,
        "size": float(size),
        "status": status,
        "best_price": best,
        "avg_fill": avg,
        "filled": filled,
        "unfilled": max(0.0, remaining),
        "levels_used": levels_used,
        "slippage_bps": slip_bps,
        "depth_total": sum(s for _, s in ladder),
    }


def size_curve(levels_asks: Sequence[Level], levels_bids: Sequence[Level], side: str) -> list[dict]:
    """Size-to-depth curve: for each ladder level k, the walk for the cumulative size
    of levels 1..k. Uses walk_book itself, so the numbers match a walk of that size.

    Returns one row per displayed level: level, price (level price), cum_size,
    avg_fill and slippage_bps against the touch. Empty when the side has no depth.
    """
    if side not in ("buy", "sell"):
        raise BookError("side must be 'buy' or 'sell'")
    ladder = _clean_levels(levels_asks if side == "buy" else levels_bids, side)
    out: list[dict] = []
    cum = 0.0
    for k, (price, avail) in enumerate(ladder, start=1):
        cum += avail
        walk = walk_book(ladder[:k], [], side, cum) if side == "buy" else walk_book([], ladder[:k], side, cum)
        out.append({
            "level": k,
            "price": price,
            "cum_size": cum,
            "avg_fill": walk["avg_fill"],
            "slippage_bps": walk["slippage_bps"],
        })
    return out


def avellaneda_stoikov(
    mid: float,
    inventory: float,
    gamma: float,
    sigma: float,
    time_left: float,
    k: float = 1.5,
) -> dict:
    """Optimal bid and ask for a market maker holding `inventory` units.

    time_left is in the same time units as sigma^2 (for example years), k is the
    order arrival intensity (model assumption, not measured).
    """
    if mid <= 0 or not math.isfinite(mid):
        raise BookError("mid must be a positive number")
    if gamma <= 0:
        raise BookError("gamma (risk aversion) must be positive")
    if sigma < 0:
        raise BookError("sigma must be non-negative")
    if time_left < 0:
        raise BookError("time_left must be non-negative")
    if k <= 0:
        raise BookError("k (order arrival intensity) must be positive")
    var_t = sigma * sigma * time_left
    reservation = mid - inventory * gamma * var_t
    spread = gamma * var_t + (2.0 / gamma) * math.log(1.0 + gamma / k)
    bid = reservation - spread / 2.0
    ask = reservation + spread / 2.0
    return {
        "mid": float(mid),
        "inventory": float(inventory),
        "reservation_price": reservation,
        "spread": spread,
        "spread_bps": spread / mid * 10_000.0,
        "bid": bid,
        "ask": ask,
        "gamma": float(gamma),
        "sigma": float(sigma),
        "time_left": float(time_left),
        "k": float(k),
        "formula": "r = s - q*gamma*sigma^2*(T-t); spread = gamma*sigma^2*(T-t) + (2/gamma)*ln(1+gamma/k)",
        "k_is_assumption": True,
    }


# ---------------------------------------------------------------------------
# Toxic-flow estimators on a trade tape (VPIN and PIN). Both are models, not
# trading signals: they say how one-sided the recent flow looks under the model
# and how many trades stand behind that answer.
# ---------------------------------------------------------------------------

TOXICITY_MIN_TRADES = 50
TOXICITY_MIN_PERIODS = 5


class ToxicityError(ValueError):
    """Raised when a trade sample cannot support an estimator."""


def _norm_cdf(z: np.ndarray) -> np.ndarray:
    """Standard normal CDF, vectorised with math.erf (numpy has no erf)."""
    return 0.5 * (1.0 + np.vectorize(math.erf)(z / math.sqrt(2.0)))


def vpin(prices: Sequence[float], volumes: Sequence[float], buckets: int = 20) -> dict:
    """Volume-synchronised probability of informed trading (Easley, Lopez de Prado, O'Hara).

    Bulk volume classification: each trade's volume is split into buy and sell
    shares by the normal CDF of its standardised price change, so the trade side
    is not needed. The window volume is cut into ``buckets`` equal-volume buckets
    (a trade may straddle two buckets). VPIN is the mean of |V_buy - V_sell| / V
    over the completed buckets.
    """
    if buckets < 2:
        raise ToxicityError("buckets must be at least 2")
    p = np.asarray(prices, dtype=float)
    v = np.asarray(volumes, dtype=float)
    if p.shape != v.shape:
        raise ToxicityError("prices and volumes must have the same length")
    keep = np.isfinite(p) & np.isfinite(v) & (v > 0)
    p = p[keep]
    v = v[keep]
    n = int(p.size)
    if n < 2:
        raise ToxicityError("VPIN needs at least two priced trades")
    dp = np.diff(p)
    sigma = float(np.std(dp, ddof=1)) if dp.size > 1 else 0.0
    if not sigma > 0:
        # Without price movement the bulk classification has no information. An even split
        # would print a VPIN of 0.000, which reads as data, so the estimate is refused instead.
        raise ToxicityError("prices did not move in this window, so buy and sell volume cannot be classified")
    buy_share = _norm_cdf(np.concatenate([[0.0], dp]) / sigma)
    total = float(v.sum())
    cap = total / buckets
    if cap <= 0:
        raise ToxicityError("total volume must be positive")
    completed: list[float] = []
    buy_acc = 0.0
    sell_acc = 0.0
    filled = 0.0
    for qty, share in zip(v, buy_share):
        rem = float(qty)
        while rem > 1e-12 * cap:
            take = min(rem, cap - filled)
            buy_acc += take * float(share)
            sell_acc += take * (1.0 - float(share))
            filled += take
            rem -= take
            if filled >= cap * (1.0 - 1e-9):
                completed.append(abs(buy_acc - sell_acc) / cap)
                buy_acc = 0.0
                sell_acc = 0.0
                filled = 0.0
    if not completed:
        raise ToxicityError("the trade window does not fill one volume bucket")
    return {
        "value": float(np.mean(completed)),
        "buckets_requested": int(buckets),
        "buckets_completed": len(completed),
        "bucket_volume": cap,
        "trades": n,
        "sigma_price_change": sigma,
        "formula": "VPIN = mean over buckets of |V_buy - V_sell| / V; V_buy = V * Phi(dP / sigma) per trade",
    }


def period_counts(times_ms: Sequence[float], is_buy: Sequence[bool], periods: int) -> tuple[np.ndarray, np.ndarray]:
    """Buy and sell trade counts in ``periods`` equal-length time intervals."""
    if periods < TOXICITY_MIN_PERIODS:
        raise ToxicityError(f"PIN needs at least {TOXICITY_MIN_PERIODS} periods")
    t = np.asarray(times_ms, dtype=float)
    b = np.asarray(is_buy, dtype=bool)
    if t.shape != b.shape or t.size == 0:
        raise ToxicityError("times and sides must be non-empty and the same length")
    t0 = float(t.min())
    t1 = float(t.max())
    if not t1 > t0:
        raise ToxicityError("the trades span no time, so no periods can be formed")
    edges = np.linspace(t0, t1, periods + 1)
    idx = np.clip(np.searchsorted(edges, t, side="right") - 1, 0, periods - 1)
    buys = np.bincount(idx[b], minlength=periods).astype(float)
    sells = np.bincount(idx[~b], minlength=periods).astype(float)
    return buys, sells


def _log_poisson(k: np.ndarray, lam: np.ndarray, lgk: np.ndarray) -> np.ndarray:
    """log Poisson pmf: k * log(lam) - lam - log(k!)."""
    return k * np.log(lam) - lam - lgk


def _pin_grid_loglik(
    buys: np.ndarray,
    sells: np.ndarray,
    alphas: np.ndarray,
    deltas: np.ndarray,
    eps: np.ndarray,
    mus: np.ndarray,
) -> np.ndarray:
    """Log-likelihood over the grid, shape (alpha, delta, eps, mu).

    Each period is a mixture of three regimes (Easley, Kiefer, O'Hara, Paperman):
    no news with weight (1 - alpha) (buys and sells both at eps); good news with
    weight alpha * delta (buys at eps + mu); bad news with weight alpha * (1 - delta)
    (sells at eps + mu). Counts are Poisson given the regime.
    """
    lgb = np.array([math.lgamma(x + 1.0) for x in buys])
    lgs = np.array([math.lgamma(x + 1.0) for x in sells])
    lb0 = _log_poisson(buys[None, :], eps[:, None], lgb[None, :])  # (E, T)
    ls0 = _log_poisson(sells[None, :], eps[:, None], lgs[None, :])  # (E, T)
    shock = eps[:, None, None] + mus[None, :, None]  # (E, M, 1)
    lbm = _log_poisson(buys[None, None, :], shock, lgb[None, None, :])  # (E, M, T)
    lsm = _log_poisson(sells[None, None, :], shock, lgs[None, None, :])  # (E, M, T)
    no_news = (lb0 + ls0)[None, :, None, :]  # (1, E, 1, T)
    good = (lbm + ls0[:, None, :])[None]  # (1, E, M, T): buys shocked
    bad = (lb0[:, None, :] + lsm)[None]  # (1, E, M, T): sells shocked
    log_d = np.log(deltas)[:, None, None, None]
    log_1d = np.log1p(-deltas)[:, None, None, None]
    out = np.empty((alphas.size, deltas.size, eps.size, mus.size))
    for i, a in enumerate(alphas):
        t0 = math.log1p(-a) + no_news
        tg = math.log(a) + log_d + good
        tb = math.log(a) + log_1d + bad
        total = np.logaddexp(np.logaddexp(t0, tg), tb)  # (D, E, M, T)
        out[i] = total.sum(axis=-1)
    return out


def _best_grid(
    buys: np.ndarray,
    sells: np.ndarray,
    alphas: np.ndarray,
    deltas: np.ndarray,
    eps: np.ndarray,
    mus: np.ndarray,
) -> tuple[float, float, float, float, float]:
    ll = _pin_grid_loglik(buys, sells, alphas, deltas, eps, mus)
    i, j, k, m = np.unravel_index(int(np.argmax(ll)), ll.shape)
    return float(alphas[i]), float(deltas[j]), float(eps[k]), float(mus[m]), float(ll[i, j, k, m])


def pin(buys: Sequence[float], sells: Sequence[float]) -> dict:
    """Probability of informed trading from per-period buy and sell counts (numpy only).

    Maximum likelihood by grid search: a coarse 19 x 19 x 25 x 25 grid over
    (alpha, delta, eps, mu), then a refinement grid around the best point. The
    estimate is PIN = alpha * mu / (alpha * mu + 2 * eps).
    """
    b = np.rint(np.asarray(buys, dtype=float))
    s = np.rint(np.asarray(sells, dtype=float))
    if b.shape != s.shape or b.ndim != 1:
        raise ToxicityError("buys and sells must be one-dimensional and the same length")
    if b.size < TOXICITY_MIN_PERIODS:
        raise ToxicityError(f"PIN needs at least {TOXICITY_MIN_PERIODS} periods")
    if not (np.all(np.isfinite(b)) and np.all(np.isfinite(s)) and np.all(b >= 0) and np.all(s >= 0)):
        raise ToxicityError("counts must be finite and non-negative")
    total = float(b.sum() + s.sum())
    if total <= 0:
        raise ToxicityError("no trades in any period")
    mean_b = float(b.mean())
    mean_s = float(s.mean())
    top = max(mean_b, mean_s, 1.0)
    a0, d0, e0, m0, _ = _best_grid(
        b,
        s,
        np.linspace(0.05, 0.95, 19),
        np.linspace(0.05, 0.95, 19),
        np.geomspace(max(0.5, 0.05 * min(mean_b, mean_s)), 1.5 * top, 25),
        np.geomspace(1.0, 3.0 * top + 1.0, 25),
    )
    alpha, delta, eps, mu, ll = _best_grid(
        b,
        s,
        np.clip(np.linspace(a0 - 0.05, a0 + 0.05, 11), 0.001, 0.999),
        np.clip(np.linspace(d0 - 0.05, d0 + 0.05, 11), 0.001, 0.999),
        e0 * np.geomspace(0.85, 1.15, 11),
        m0 * np.geomspace(0.85, 1.15, 11),
    )
    value = alpha * mu / (alpha * mu + 2.0 * eps)
    return {
        "value": float(value),
        "alpha": alpha,
        "delta": delta,
        "epsilon": eps,
        "mu": mu,
        "log_likelihood": ll,
        "periods": int(b.size),
        "trades": int(round(total)),
        "mean_buys_per_period": mean_b,
        "mean_sells_per_period": mean_s,
        "formula": "PIN = alpha * mu / (alpha * mu + 2 * epsilon)",
        "estimator": "maximum likelihood, grid search (coarse, then refined)",
    }
