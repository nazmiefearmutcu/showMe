"""Pre-trade slippage from a real order-book walk, and Avellaneda-Stoikov quotes.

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
