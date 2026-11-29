"""Keeps the paper ``PortfolioState`` book and the tax-lot ledger in step.

The paper book (``runtime/portfolio.json``) is what the PORT and ACCT panes read. The
tax-lot journal (``ledger_txns``) is the single source of truth for lots, realized P&L
and the TXNS/LOTS panes. Add and close on the paper routes now write to the journal as
well, and a paper position that was never journaled (for example a position imported
from the legacy state file before this change) is reported and can be imported at its
average cost. Nothing here estimates history: an import books the quantity the paper
book holds, at the average cost the paper book holds, dated to the recorded open date
when one exists and to the import day otherwise.
"""

from __future__ import annotations

import time
from typing import Any, Iterable

from showme.engine.services import ledger as L

EPS = 1e-9
PAPER_SOURCE = "paper"


def _symbol(position: Any) -> str:
    return str(position.instrument.symbol).upper()


def open_at(position: Any, *, now: int | None = None) -> int:
    """Trade timestamp for a paper position's journal buy: the recorded open date, else now."""
    current = int(time.time()) if now is None else int(now)
    if getattr(position, "opened_at_known", False) and position.opened_at is not None:
        return min(int(position.opened_at.timestamp()), current)
    return current


def ledger_open_quantity(con: Any, symbol: str, account: str) -> float:
    state = L.replay(L.load_rows(con))
    return float(L.open_quantity(state, symbol.upper(), account=account))


def missing_quantity(con: Any, position: Any) -> float:
    """Paper units not yet covered by the journal for this symbol and account (never negative)."""
    have = ledger_open_quantity(con, _symbol(position), position.account or "main")
    return max(0.0, float(position.quantity) - have)


def gap_report(con: Any, positions: Iterable[Any]) -> list[dict[str, Any]]:
    """Read-only list of paper positions the journal does not fully hold."""
    out: list[dict[str, Any]] = []
    for position in positions:
        missing = missing_quantity(con, position)
        if missing <= EPS:
            continue
        have = ledger_open_quantity(con, _symbol(position), position.account or "main")
        out.append({
            "symbol": _symbol(position),
            "account": position.account or "main",
            "paper_quantity": float(position.quantity),
            "ledger_quantity": have,
            "missing_quantity": missing,
            "avg_cost": float(position.avg_cost),
            "opened_at": position.opened_at.date().isoformat() if position.opened_at_known else None,
            "opened_at_known": bool(position.opened_at_known),
        })
    return out


def import_gap(con: Any, position: Any, *, now: int | None = None, dry_run: bool = False) -> dict[str, Any] | None:
    """Book the paper-only quantity of one position as a journal buy. None when nothing is missing."""
    missing = missing_quantity(con, position)
    if missing <= EPS:
        return None
    detail = "imported from the paper book"
    if not position.opened_at_known:
        detail += "; the open date was not recorded, so it is dated to the import day"
    result = L.record_buy(
        con, symbol=_symbol(position), quantity=missing, price=position.avg_cost,
        ts=open_at(position, now=now), account=position.account or "main",
        notes=detail, source=PAPER_SOURCE, dry_run=dry_run,
    )
    return {
        "symbol": _symbol(position),
        "account": position.account or "main",
        "quantity": missing,
        "avg_cost": float(position.avg_cost),
        "lot_id": result.get("lot_id"),
        "dry_run": dry_run,
        "impact": result.get("impact"),
    }


def import_all(con: Any, positions: Iterable[Any], *, dry_run: bool = False) -> list[dict[str, Any]]:
    """Import every journal gap; each import is its own write so a refusal stops at that row."""
    now = int(time.time())
    booked: list[dict[str, Any]] = []
    for position in positions:
        row = import_gap(con, position, now=now, dry_run=dry_run)
        if row is not None:
            booked.append(row)
    return booked
