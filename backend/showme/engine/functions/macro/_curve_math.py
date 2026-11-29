"""Pure curve arithmetic for SOVR: linear interpolation and the 1-year-forward implied move.

The implied move is a model output, not a forecast: it is the yield, one year
ahead, for an ``m``-year bond that today's curve implies, compared with today's
``m``-year yield. ``forward = ((1 + y(1+m))^(1+m) / (1 + y(1)))^(1/m) - 1`` with
annual compounding, in percent. Where a needed tenor is not published, the
linear interpolation between the two nearest published tenors is used and the
row says so. A curve that does not span ``1y`` to ``1y + m`` gives a gap.
"""

from __future__ import annotations

from typing import Any

# Maturities (years) for which the 1-year-forward implied move is shown.
IMPLIED_MATURITIES: tuple[int, ...] = (2, 3, 5, 7, 10)
IMPLIED_METHOD_NOTE = (
    "Modeled, not a forecast: the 1-year-forward yield for each maturity is implied by the published curve "
    "(annual compounding). Implied move = forward minus current yield, in basis points."
)


def _interp(points: list[tuple[float, float]], x: float) -> tuple[float | None, bool]:
    """Yield at ``x`` (percent) and whether ``x`` is a published tenor. Outside the curve: (None, False)."""
    for years, value in points:
        if abs(years - x) < 1e-9:
            return value, True
    for (x0, y0), (x1, y1) in zip(points, points[1:], strict=False):
        if x0 < x < x1:
            return y0 + (y1 - y0) * (x - x0) / (x1 - x0), False
    return None, False


def implied_moves(points: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """1-year-forward implied move per maturity from ``latest_points`` rows (``years``, ``yield_pct``)."""
    curve = sorted(
        (float(p["years"]), float(p["yield_pct"])) for p in points if p.get("yield_pct") is not None
    )
    one_year, one_exact = _interp(curve, 1.0)
    rows: list[dict[str, Any]] = []
    for maturity in IMPLIED_MATURITIES:
        current, current_exact = _interp(curve, float(maturity))
        far, far_exact = _interp(curve, float(maturity + 1))
        row: dict[str, Any] = {
            "maturity": f"{maturity}Y",
            "years": float(maturity),
            "current_pct": None,
            "forward_1y_pct": None,
            "implied_move_bp": None,
            "method": None,
            "gap_reason": None,
        }
        if one_year is None or current is None or far is None:
            row["gap_reason"] = f"the curve does not span 1Y and {maturity + 1}Y"
            rows.append(row)
            continue
        forward = (((1 + far / 100) ** (maturity + 1)) / (1 + one_year / 100)) ** (1 / maturity) - 1
        forward_pct = forward * 100
        row["current_pct"] = round(current, 4)
        row["forward_1y_pct"] = round(forward_pct, 4)
        row["implied_move_bp"] = round((forward_pct - current) * 100, 1)
        exact = one_exact and current_exact and far_exact
        row["method"] = "published tenors" if exact else "linear interpolation between published tenors"
        rows.append(row)
    return rows
