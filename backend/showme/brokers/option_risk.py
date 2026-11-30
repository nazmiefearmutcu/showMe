"""Pre-trade risk for one listed-option order on a PAPER book.

Pure functions, no I/O. The caller supplies what the book holds: the signed units held
in the option contract itself, and the shares held in the underlier. The result says
what the order closes, what it opens, how much of an opened short is covered by shares,
the max loss of the opened part, and an approximate margin for the naked part.

Honesty rules:

* A sell is covered only by what the book really holds. A sell that closes a long
  position of the same contract opens nothing (no new short exposure). A call sold
  against shares is covered by 100 shares per contract. Nothing else is recognised as
  coverage: a sold put is never treated as cash-secured.
* The max loss of a naked short call is unbounded (the stock can rise without limit).
  A naked short put is bounded: the stock can fall only to zero, so the loss is
  (strike minus premium) per unit. A bounded loss needs the strike and the premium; with
  either missing it is a null, never a guessed number.
* The margin is an approximation of the US Regulation T initial requirement for a naked
  short option: the greater of (20 percent of the underlier less the out-of-the-money
  amount) and a floor (10 percent of the underlier for a call, 10 percent of the strike
  for a put), plus the premium, per unit. Broker and portfolio margin differ; this is an
  estimate, not a broker figure. A missing spot, strike or premium gives a null margin.
"""

from __future__ import annotations

import math
from typing import Any

REG_T_OTM_RATE = 0.20
REG_T_FLOOR_RATE = 0.10
MARGIN_METHOD = "reg_t_approx"
MARGIN_TEXT = (
    "Approximate Reg T initial margin for a naked short option: 20 percent of the underlier less "
    "the out-of-the-money amount, floor 10 percent (underlier for a call, strike for a put), plus "
    "the premium, per unit. Broker and portfolio margin differ; this is an estimate, not a broker figure."
)
NAKED_CALL_TEXT = (
    "Naked short call: the loss is not bounded, because the stock can rise without limit."
)
NAKED_PUT_TEXT = (
    "Naked short put: the loss is bounded by the strike, because the stock can fall only to zero, "
    "so the largest loss is (strike minus premium) per unit."
)
COVERED_CALL_TEXT = (
    "Covered call: backed by {shares} shares of {underlier} (100 per contract). The loss comes from "
    "a fall in the shares, not from this order, and it is not capped here."
)
CLOSING_TEXT = "Closes {units} long units: no new short exposure."
BUY_TEXT = "Buy: the max loss is the premium paid."
BUY_CLOSING_TEXT = "Buys back {units} short units: it reduces an existing short and adds no premium at risk."


def _finite(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _positive(value: Any) -> float | None:
    number = _finite(value)
    return number if number is not None and number > 0 else None


def _round(value: float | None) -> float | None:
    return None if value is None else round(value, 2)


def _fmt(value: float) -> str:
    return str(int(value)) if float(value).is_integer() else f"{value:g}"


def reg_t_margin_per_unit(
    option_type: str,
    spot: float | None,
    strike: float | None,
    premium: float | None,
) -> float | None:
    """Approximate initial margin per unit for a naked short option; None when an input is missing."""
    s = _positive(spot)
    k = _positive(strike)
    p = _finite(premium)
    if s is None or k is None or p is None or p < 0:
        return None
    if option_type == "CALL":
        otm = max(k - s, 0.0)
        floor = REG_T_FLOOR_RATE * s
    else:
        otm = max(s - k, 0.0)
        floor = REG_T_FLOOR_RATE * k
    return max(REG_T_OTM_RATE * s - otm, floor) + p


def _naked_max_loss(
    option_type: str,
    units: float,
    strike: float | None,
    premium: float | None,
) -> tuple[bool, float | None, str]:
    if option_type == "CALL":
        return False, None, NAKED_CALL_TEXT
    k = _positive(strike)
    p = _finite(premium)
    value = (k - p) * units if (k is not None and p is not None and k - p >= 0) else None
    return True, _round(value), NAKED_PUT_TEXT


def _buy_risk(closing: float, opening: float, premium: float | None) -> tuple[dict[str, Any], dict[str, Any]]:
    if opening <= 0:
        max_loss = {"bounded": True, "value": 0.0, "text": BUY_CLOSING_TEXT.format(units=_fmt(closing))}
    else:
        max_loss = {
            "bounded": True,
            "value": _round(premium * opening) if premium is not None else None,
            "text": BUY_TEXT,
        }
    margin = {
        "method": None,
        "per_unit": None,
        "total": 0.0,
        "text": "No margin: a bought option is paid in full.",
    }
    return max_loss, margin


def option_order_risk(
    *,
    side: str,
    quantity: float,
    option_type: str,
    strike: float | None,
    spot: float | None,
    premium: float | None,
    held_units: float,
    underlier_units: float,
    underlier: str,
    shares_per_contract: int = 100,
) -> dict[str, Any]:
    """What one option order closes, opens and risks. ``held_units`` is signed (long +, short -)."""
    side_norm = str(side or "").strip().lower()
    if side_norm not in ("buy", "sell"):
        raise ValueError("side must be buy or sell")
    option = str(option_type or "").strip().upper()
    if option not in ("CALL", "PUT"):
        raise ValueError("option_type must be CALL or PUT")
    qty = _positive(quantity)
    if qty is None:
        raise ValueError("quantity must be positive")
    held = _finite(held_units) or 0.0
    under_units = max(_finite(underlier_units) or 0.0, 0.0)
    prem = _finite(premium)
    if prem is not None and prem < 0:
        prem = None
    shares = max(int(shares_per_contract), 1)

    missing: list[str] = []
    if prem is None:
        missing.append("premium")

    if side_norm == "buy":
        closing = min(qty, max(-held, 0.0))
        opening = qty - closing
        max_loss, margin = _buy_risk(closing, opening, prem)
        covered = 0.0
        naked = 0.0
    else:
        closing = min(qty, max(held, 0.0))
        opening = qty - closing
        covered = 0.0
        if option == "CALL" and opening > 0 and under_units > 0:
            capacity = math.floor(under_units / shares) * shares
            covered = min(opening, float(capacity))
        naked = opening - covered

        parts: list[dict[str, Any]] = []
        if closing > 0:
            parts.append({"bounded": True, "value": 0.0, "text": CLOSING_TEXT.format(units=_fmt(closing))})
        if covered > 0:
            parts.append(
                {
                    "bounded": False,
                    "value": None,
                    "text": COVERED_CALL_TEXT.format(shares=_fmt(covered), underlier=underlier or "the underlier"),
                }
            )
        if naked > 0:
            bounded, value, text = _naked_max_loss(option, naked, strike, prem)
            parts.append({"bounded": bounded, "value": value, "text": text})
        bounded_all = all(p["bounded"] for p in parts)
        values = [p["value"] for p in parts if p["value"] is not None]
        value_total = _round(sum(values)) if bounded_all and len(values) == len(parts) else None
        max_loss = {
            "bounded": bounded_all,
            "value": value_total,
            "text": " ".join(p["text"] for p in parts),
        }

        if naked > 0:
            per_unit = reg_t_margin_per_unit(option, spot, strike, prem)
            total = _round(per_unit * naked) if per_unit is not None else None
            if _positive(spot) is None:
                missing.append("spot")
            if _positive(strike) is None:
                missing.append("strike")
            margin = {
                "method": MARGIN_METHOD,
                "per_unit": _round(per_unit),
                "total": total,
                "text": (
                    MARGIN_TEXT
                    if per_unit is not None
                    else "Margin not estimated: spot, strike or premium is missing."
                ),
            }
        else:
            margin = {
                "method": None,
                "per_unit": None,
                "total": 0.0,
                "text": "No naked short, so no margin estimate applies.",
            }

    return {
        "side": side_norm,
        "option_type": option,
        "quantity": qty,
        "premium": prem,
        "held_units": held,
        "closing_units": closing,
        "opening_units": opening,
        "covered_units": covered,
        "naked_units": naked,
        "underlier": underlier,
        "underlier_units": under_units,
        "shares_per_contract": shares,
        "max_loss": max_loss,
        "margin": margin,
        "missing": sorted(set(missing)),
    }


__all__ = ["MARGIN_METHOD", "option_order_risk", "reg_t_margin_per_unit"]
