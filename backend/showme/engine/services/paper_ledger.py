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
from datetime import datetime, timezone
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


# ---------------------------------------------------------------- projection (ledger wins)
#
# From wave 5 the tax-lot journal is the only write path for holdings. The paper book
# (PORT, ACCT, NAV) is a projection of the journal's open lots, one position per
# (symbol, account). A journal write re-projects the symbols it touched, so a manual
# ticket, an edit or a delete moves PORT and the blotter together with TXNS and LOTS.


def journal_books(con: Any) -> dict[tuple[str, str], dict[str, Any]]:
    """Open quantity, average cost and earliest open timestamp per (symbol, account) in the journal."""
    state = L.replay(L.load_rows(con))
    books: dict[tuple[str, str], dict[str, Any]] = {}
    for lot in state.lots.values():
        remaining = float(lot["quantity"]) - float(lot["closed_qty"])
        if remaining <= EPS:
            continue
        key = (str(lot["symbol"]).upper(), str(lot.get("account") or "main"))
        book = books.setdefault(key, {"quantity": 0.0, "_cost": 0.0, "opened_ts": int(lot["opened_at"])})
        book["quantity"] += remaining
        book["_cost"] += remaining * float(lot["price"])
        book["opened_ts"] = min(int(book["opened_ts"]), int(lot["opened_at"]))
    for book in books.values():
        book["avg_cost"] = book.pop("_cost") / book["quantity"]
    return books


def unjournaled_for(con: Any, book: Any, symbols: Iterable[str]) -> list[dict[str, Any]]:
    """Paper positions for these symbols whose quantity the journal does not hold (read-only)."""
    wanted = {str(s).upper() for s in symbols}
    return [row for row in gap_report(con, [p for p in book.positions if _symbol(p) in wanted])]


def _default_asset_class(symbol: str) -> Any:
    from showme.engine.core.instrument import AssetClass

    try:
        from showme.server import default_asset_class_name

        return AssetClass(default_asset_class_name(symbol))
    except Exception:  # noqa: BLE001 - the projection must still book the position
        return AssetClass.EQUITY


def project_symbol(con: Any, book: Any, symbol: str, *, defaults: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """Make the book's positions for ``symbol`` equal the journal's open lots (ledger wins).

    Returns one change record per (symbol, account) that was added, updated or removed.
    ``defaults`` (asset_class, currency, notes) are used only when a position is created.
    """
    from showme.engine.core.instrument import Instrument
    from showme.engine.portfolio.state import PortfolioPosition

    clean = str(symbol).upper()
    opts = defaults or {}
    books = {key: val for key, val in journal_books(con).items() if key[0] == clean}
    existing = [p for p in book.positions if _symbol(p) == clean]
    accounts = {key[1] for key in books} | {p.account or "main" for p in existing}
    changes: list[dict[str, Any]] = []
    for account in sorted(accounts):
        position = next((p for p in existing if (p.account or "main") == account), None)
        journal = books.get((clean, account))
        if journal is None:
            if position is not None:
                book.positions = [p for p in book.positions if p is not position]
                changes.append({"symbol": clean, "account": account, "action": "removed", "quantity": 0.0})
            continue
        quantity = float(journal["quantity"])
        avg_cost = float(journal["avg_cost"])
        if position is None:
            asset_class = opts.get("asset_class") or _default_asset_class(clean)
            currency = str(opts.get("currency") or ("USDT" if str(asset_class.value) == "crypto" else "USD"))
            book.positions.append(PortfolioPosition(
                instrument=Instrument(symbol=clean, asset_class=asset_class, currency=currency),
                quantity=quantity, avg_cost=avg_cost, currency=currency,
                opened_at=datetime.fromtimestamp(int(journal["opened_ts"]), tz=timezone.utc),
                opened_at_known=True, notes=str(opts.get("notes") or ""), account=account,
            ))
            changes.append({"symbol": clean, "account": account, "action": "added",
                            "quantity": quantity, "avg_cost": avg_cost})
            continue
        if abs(float(position.quantity) - quantity) <= EPS and abs(float(position.avg_cost) - avg_cost) <= 1e-9:
            continue
        position.quantity = quantity
        position.avg_cost = avg_cost
        changes.append({"symbol": clean, "account": account, "action": "updated",
                        "quantity": quantity, "avg_cost": avg_cost})
    return changes


def sync_book(
    con: Any,
    symbols: Iterable[str],
    *,
    defaults: dict[str, Any] | None = None,
    closure: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Re-project the paper book for the symbols a journal write touched, then persist it.

    ``closure`` is the paper record of a close that the journal has just booked. It is
    recorded here (closed symbols and closed positions), so the close history is written
    by the same projection as the positions, never by a separate write to the book.
    """
    from showme.engine.portfolio.state import PortfolioState

    book = PortfolioState()
    if book.degraded:
        return {"status": "degraded", "reason": book.degraded_reason or None, "changes": []}
    changes: list[dict[str, Any]] = []
    for symbol in sorted({str(s).upper() for s in symbols}):
        changes.extend(project_symbol(con, book, symbol, defaults=defaults))
    if closure is not None:
        book.closed_symbols.add(str(closure["symbol"]).upper())
        book.closed_positions.append(dict(closure))
    if changes or closure is not None:
        book.save()
    return {"status": "synced" if (changes or closure is not None) else "unchanged", "reason": None, "changes": changes}
