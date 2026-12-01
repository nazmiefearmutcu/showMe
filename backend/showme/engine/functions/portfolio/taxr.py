"""TAXR - Tax-year realized report from the local tax-lot ledger.

Lists every sale recorded in the ledger for one UTC year, splits realized P&L into
short and long term, and flags loss sales that have a ledger purchase of the same
symbol within 30 days either side (the wash-sale window). The flag is a check of
the ledger only. It is informational, not tax advice, and not a determination.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument

WASH_WINDOW_DAYS = 30
LEDGER_SOURCE = "local_tax_lot_ledger"
DISCLAIMER = (
    "Informational only, not tax advice. Built from the local tax-lot ledger; "
    "the ledger holds only the lots and sales you entered."
)


def _year_input(raw: Any) -> tuple[int | None, str | None]:
    """The tax year: current UTC year by default, else a whole year 1970..2100."""
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return datetime.now(timezone.utc).year, None
    try:
        year = int(str(raw).strip())
    except (TypeError, ValueError):
        return None, "year must be a whole number such as 2026"
    if not 1970 <= year <= 2100:
        return None, "year must be between 1970 and 2100"
    return year, None


def _wash_flag(sale: dict[str, Any], purchases: list[dict[str, Any]]) -> tuple[bool | None, str]:
    """Flag a loss sale that has a purchase of the same symbol within the wash window."""
    if sale["realized_pnl"] >= 0:
        return None, "not a loss sale: no wash-sale test applies"
    window = WASH_WINDOW_DAYS * 86400
    near = [
        p for p in purchases
        if p["lot_id"] != sale["lot_id"] and abs(p["opened_at"] - sale["ts"]) <= window
    ]
    if not near:
        return False, "no ledger purchase of this symbol within 30 days either side"
    nearest = min(near, key=lambda p: abs(p["opened_at"] - sale["ts"]))
    days = round(abs(nearest["opened_at"] - sale["ts"]) / 86400)
    side = "before" if nearest["opened_at"] < sale["ts"] else "after"
    return True, f"ledger lot of this symbol opened {days} day(s) {side} the sale (30-day window)"


@FunctionRegistry.register
class TAXRFunction(BaseFunction):
    code = "TAXR"
    name = "Tax-Year Realized Report"
    category = "portfolio"
    description = (
        "Realized gains and losses for one tax year from the local tax-lot ledger: short and "
        "long term split, each sale, and wash-sale flags on loss sales. Informational only."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        from showme.engine.services import tax_lots

        year, problem = _year_input(params.get("year"))
        if problem:
            return FunctionResult(
                code=self.code, instrument=None,
                data={"status": "input_error", "reason": problem, "rows": [], "next_actions": [
                    "Enter a year such as 2026, or leave Year empty for the current year."]},
                sources=[LEDGER_SOURCE], warnings=[problem],
            )
        summary = tax_lots.realized_summary(year=year)
        sales = tax_lots.realized_rows(year=year)
        purchases_cache: dict[str, list[dict[str, Any]]] = {}
        rows: list[dict[str, Any]] = []
        for sale in sales:
            sym = str(sale["symbol"])
            if sym not in purchases_cache:
                purchases_cache[sym] = tax_lots.lot_purchases(sym)
            flag, reason = _wash_flag(sale, purchases_cache[sym])
            rows.append({
                "sold_at": datetime.fromtimestamp(sale["ts"], tz=timezone.utc).isoformat(),
                "symbol": sym,
                "lot_id": sale["lot_id"],
                "quantity": sale["qty"],
                "sale_price": sale["sale_price"],
                "proceeds": sale["sale_price"] * sale["qty"],
                "cost_basis": sale["cost_basis"],
                "realized_pnl": sale["realized_pnl"],
                "holding_days": sale["holding_days"],
                "term": sale["term"],
                "wash_sale_flag": flag,
                "wash_sale_reason": reason,
            })
        flagged = sum(1 for r in rows if r["wash_sale_flag"] is True)
        warnings: list[str] = []
        if not rows:
            status = "empty"
            warnings.append(f"no sales are recorded in the ledger for {year}")
        else:
            status = "ok"
        if flagged:
            warnings.append(f"{flagged} loss sale(s) have a ledger purchase within 30 days (wash-sale check)")
        data = {
            "status": status,
            "year": year,
            "as_of": datetime.now(timezone.utc).isoformat(),
            "short": summary.get("short", {}),
            "long": summary.get("long", {}),
            "total_pnl": summary.get("total_pnl", 0.0),
            "rows": rows,
            "count": len(rows),
            "wash_sale_flagged": flagged,
            "wash_window_days": WASH_WINDOW_DAYS,
            "disclaimer": DISCLAIMER,
            "methodology": (
                "Each sale recorded in the ledger for the year, with realized P&L against the ledger's "
                "own acquisition price. Short term is held below the long-term threshold (365 days by "
                "default). A loss sale is flagged when a ledger lot of the same symbol was opened within "
                "30 days before or after it. Nothing outside the ledger is read."
            ),
            "next_actions": (
                ["Review flagged loss sales against your own purchase records."] if flagged else []
            ),
        }
        return FunctionResult(code=self.code, instrument=None, data=data,
                              sources=[LEDGER_SOURCE], warnings=warnings)
