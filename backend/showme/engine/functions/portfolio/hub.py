"""PHUB - Portfolio analytics hub index.

The hub pane (``PortfolioAnalyticsHubPane``) is a layout: its six sections read the
existing PNAV and PORT_OPT codes, so nothing is computed twice. PHUB reports, from the
local tax-lot ledger alone, which sections can be filled today and why the others
cannot, so the pane can say what is missing before it calls the engines. No provider
is called and no number is derived here.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument

HUB_SECTIONS: tuple[tuple[str, str, str], ...] = (
    ("overview", "Overview", "PNAV"),
    ("benchmark", "Benchmark", "PNAV"),
    ("optimization", "Optimization", "PORT_OPT"),
    ("rebased", "Rebased", "PNAV"),
    ("drawdowns", "Drawdowns", "PNAV"),
    ("rolling", "Rolling", "PNAV"),
)

MIN_OPTIMISATION_SYMBOLS = 2


def _ledger_summary() -> dict[str, Any]:
    from showme.engine.services import ledger as L
    from showme.engine.services import tax_lots

    con = tax_lots._db()
    try:
        rows = L.load_rows(con)
    finally:
        con.close()
    if not rows:
        return {"status": "empty_ledger", "open_symbols": [], "open_lots": 0, "earliest_open": None, "error": None}
    try:
        state = L.replay(rows)
    except L.LedgerError as exc:
        return {"status": "inconsistent", "open_symbols": [], "open_lots": 0, "earliest_open": None,
                "error": exc.message}
    open_lots = [lot for lot in state.lots.values() if lot["quantity"] - lot["closed_qty"] > 1e-9]
    if not open_lots:
        return {"status": "no_open_lots", "open_symbols": [], "open_lots": 0, "earliest_open": None, "error": None}
    symbols = sorted({str(lot["symbol"]) for lot in open_lots})
    earliest = min(int(lot["opened_at"]) for lot in open_lots)
    return {
        "status": "ready",
        "open_symbols": symbols,
        "open_lots": len(open_lots),
        "earliest_open": datetime.fromtimestamp(earliest, tz=timezone.utc).date().isoformat(),
        "error": None,
    }


def _section_rows(summary: dict[str, Any]) -> list[dict[str, Any]]:
    status = summary["status"]
    symbols = len(summary["open_symbols"])
    rows: list[dict[str, Any]] = []
    for section_id, label, code in HUB_SECTIONS:
        ready = status == "ready"
        reason: str | None = None
        if status == "empty_ledger":
            reason = "The tax-lot ledger is empty; record buys with the ledger ticket or import a portfolio."
        elif status == "no_open_lots":
            reason = "Every recorded lot is closed; there is no open book to analyse."
        elif status == "inconsistent":
            reason = f"The ledger is inconsistent: {summary['error']}"
        elif section_id == "optimization" and symbols < MIN_OPTIMISATION_SYMBOLS:
            ready = False
            reason = "Optimisation needs at least two open symbols."
        rows.append({"id": section_id, "label": label, "code": code, "ready": ready, "reason": reason})
    return rows


@FunctionRegistry.register
class PHUBFunction(BaseFunction):
    code = "PHUB"
    name = "Portfolio Analytics Hub"
    category = "portfolio"
    description = (
        "Which analytics hub sections the local tax-lot ledger can fill today (overview, benchmark, "
        "optimisation, rebased, drawdowns, rolling), with the reason for any that cannot."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        import asyncio

        summary = await asyncio.to_thread(_ledger_summary)
        as_of = datetime.now(timezone.utc).isoformat()
        sections = _section_rows(summary)
        warnings = [row["reason"] for row in sections if row["reason"] and not row["ready"]][:1]
        data = {
            "status": summary["status"],
            "as_of": as_of,
            "open_symbols": summary["open_symbols"],
            "open_lots": summary["open_lots"],
            "earliest_open": summary["earliest_open"],
            "sections": sections,
            "method": (
                "Layout index only: each section reads the code named in its row (PNAV or PORT_OPT). "
                "Ledger facts come from the local tax-lot journal; no provider is called."
            ),
            "warnings": warnings,
        }
        return FunctionResult(
            code="PHUB",
            instrument=None,
            data=data,
            metadata={
                "data_state": "ok" if summary["status"] == "ready" else summary["status"],
                "as_of": as_of,
                "live": False,
                "data_mode": "user_supplied",
            },
            sources=["local_tax_lot_ledger"],
            warnings=warnings,
        )


__all__ = ["PHUBFunction", "HUB_SECTIONS"]
