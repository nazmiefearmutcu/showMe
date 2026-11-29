"""Fee and funding arithmetic shared by the strategy backtest and the Alpha Arena paper books.

One definition for each rule, so a backtest and a paper competition charge the same
amounts for the same position:

* commission: notional times the fee rate (fee_bps / 10_000), charged on each fill.
* funding: a perpetual position pays ``notional x rate`` per funding event when it is
  long and a positive rate, and receives it when it is short. A negative rate reverses
  the direction. A position with no funding rate for an interval is charged nothing
  there; the caller decides whether a missing rate is a gap or an error.
"""

from __future__ import annotations


def bps_to_rate(bps: float) -> float:
    """Basis points to a decimal fraction (10 bps = 0.001)."""
    return float(bps) / 10_000.0


def side_sign(side: object) -> float:
    """+1 for a long position, -1 for a short one.

    Accepts the strings "long", "short", "buy", "sell" (case-insensitive) or a signed
    number (a positive quantity is long).
    """
    if isinstance(side, (int, float)) and not isinstance(side, bool):
        return 1.0 if side > 0 else -1.0
    return 1.0 if str(side).strip().lower() in ("long", "buy") else -1.0


def commission(notional: float, fee_rate: float) -> float:
    """Fee on one fill: the absolute notional times the fee rate."""
    return abs(float(notional)) * float(fee_rate)


def funding_payment(notional: float, rate: float, side: object) -> float:
    """Funding paid by a position for one interval: positive is a cost, negative a receipt.

    ``notional`` is the position's notional (quantity times price, taken as a positive
    amount); ``rate`` is the interval's funding rate as a decimal; ``side`` says whether
    the position is long or short.
    """
    return float(notional) * float(rate) * side_sign(side)


__all__ = ["bps_to_rate", "commission", "funding_payment", "side_sign"]
