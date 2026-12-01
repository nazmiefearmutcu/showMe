"""Tax lot ledger + FIFO / LIFO / HIFO / LOFO / specific-id selection.

Lot = (symbol, qty, price, opened_at, lot_id).

The manual ledger journal (``ledger_txns``, see ``ledger.py``) is the source of
truth. ``lots`` and ``realized`` are derived tables: every write goes through the
journal, which validates the whole book before it rebuilds them. The public
functions below keep their historical signatures and return shapes so LOTS, TAXR
and PNAV keep working unchanged.

State: ``runtime/tax_lots.sqlite``.
"""

from __future__ import annotations

import sqlite3
from datetime import datetime, timezone
from typing import Any, Iterable

from showme.app_paths import runtime_path
from showme.engine.services import ledger as _ledger
from showme.persistence_helpers import open_sqlite


def _db_file():
    return runtime_path("tax_lots.sqlite")


# Default long-term cutoff in days; LOTS passes its own value as long_term_days.
DEFAULT_LONG_TERM_DAYS = _ledger.DEFAULT_LONG_TERM_DAYS


def _db() -> sqlite3.Connection:
    # HNT-13: open_sqlite gives WAL + busy_timeout — the bare connect
    # could crash with "database is locked" when the API and a background
    # job hit the ledger at the same time.
    con = open_sqlite(_db_file())
    con.execute("""
        CREATE TABLE IF NOT EXISTS lots (
            lot_id TEXT PRIMARY KEY,
            symbol TEXT NOT NULL,
            quantity REAL NOT NULL,
            price REAL NOT NULL,
            opened_at INTEGER NOT NULL,
            account TEXT DEFAULT 'main',
            closed_qty REAL DEFAULT 0
        )""")
    con.execute("""
        CREATE TABLE IF NOT EXISTS realized (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts INTEGER NOT NULL,
            symbol TEXT NOT NULL,
            sold_lot TEXT NOT NULL,
            qty REAL NOT NULL,
            sale_price REAL NOT NULL,
            cost_basis REAL NOT NULL,
            realized_pnl REAL NOT NULL,
            holding_days INTEGER NOT NULL,
            term TEXT NOT NULL  -- 'long' or 'short'
        )""")
    con.commit()
    _ledger.ensure_schema(con)
    return con


def open_lot(*, symbol: str, quantity: float, price: float,
             opened_at: datetime | None = None,
             account: str = "main") -> str:
    """Record a buy in the journal (source ``lots``) and return the new lot id."""
    stamp = opened_at or datetime.now(timezone.utc)
    ts = int(stamp.timestamp())
    con = _db()
    try:
        result = _ledger.record_buy(
            con, symbol=symbol.upper(), quantity=quantity, price=price, ts=ts,
            account=account or "main", source="lots",
        )
    finally:
        con.close()
    return result["lot_id"]


def list_open_lots(*, symbol: str | None = None,
                   account: str | None = None) -> list[dict[str, Any]]:
    con = _db()
    sql = ("SELECT lot_id, symbol, quantity, price, opened_at, account, closed_qty "
           "FROM lots WHERE quantity > closed_qty")
    params: list[Any] = []
    if symbol:
        sql += " AND symbol = ?"; params.append(symbol.upper())
    if account:
        sql += " AND account = ?"; params.append(account)
    sql += " ORDER BY opened_at"
    rows = con.execute(sql, params).fetchall()
    con.close()
    return [{"lot_id": r[0], "symbol": r[1], "quantity": r[2],
             "price": r[3], "opened_at": r[4], "account": r[5],
             "closed_qty": r[6], "remaining": r[2] - r[6]}
            for r in rows]


def sell(*, symbol: str, quantity: float, price: float,
         method: str = "FIFO", account: str | None = None,
         specific_lot_ids: Iterable[str] | None = None,
         long_term_days: int = DEFAULT_LONG_TERM_DAYS) -> dict[str, Any]:
    """Consume open lots through the journal. Returns the realized P&L breakdown.

    method ∈ {FIFO, LIFO, HIFO, LOFO, SPECIFIC}; specific_lot_ids only used when
    method == "SPECIFIC". A sale larger than the open quantity is recorded for the
    part that could be matched and reported as ``qty_short`` (LOTS behaviour).
    """
    con = _db()
    try:
        res = _ledger.record_sell(
            con, symbol=symbol.upper(), quantity=quantity, price=price,
            ts=int(datetime.now(timezone.utc).timestamp()), method=method,
            account=account, lot_ids=list(specific_lot_ids) if specific_lot_ids else None,
            long_term_days=long_term_days, source="lots", allow_short=True,
        )
    finally:
        con.close()
    consumed = [
        {"lot_id": c["lot_id"], "qty": c["qty"], "lot_price": c["lot_price"],
         "cost_basis": c["cost_basis"], "proceeds": c["proceeds"], "pnl": c["pnl"],
         "holding_days": c["holding_days"], "term": c["term"]}
        for c in res["consumed"]
    ]
    realized_pnl = sum(c["pnl"] for c in consumed)
    return {
        "method": method,
        "symbol": symbol.upper(),
        "qty_requested": quantity,
        "qty_filled": float(quantity) - res["qty_short"],
        "qty_short": res["qty_short"],
        "consumed_lots": consumed,
        "cost_basis_total": sum(c["cost_basis"] for c in consumed),
        "sale_proceeds": sum(c["proceeds"] for c in consumed),
        "realized_pnl_total": realized_pnl,
        "long_term_threshold_days": int(long_term_days),
    }


def realized_summary(*, year: int | None = None) -> dict[str, Any]:
    con = _db()
    sql = ("SELECT term, SUM(realized_pnl), SUM(qty), COUNT(*) "
           "FROM realized WHERE 1=1")
    params: list[Any] = []
    if year:
        # HNT-13: UTC year boundaries — naive datetimes shifted the cutoff
        # by the local offset (UTC+3 leaked 3h of the new year into the
        # previous year's summary).
        start = datetime(year, 1, 1, tzinfo=timezone.utc).timestamp()
        end = datetime(year + 1, 1, 1, tzinfo=timezone.utc).timestamp()
        sql += " AND ts >= ? AND ts < ?"; params += [int(start), int(end)]
    sql += " GROUP BY term"
    rows = con.execute(sql, params).fetchall()
    con.close()
    out: dict[str, Any] = {"long": {"pnl": 0, "qty": 0, "n": 0},
                            "short": {"pnl": 0, "qty": 0, "n": 0}}
    for term, pnl, qty, n in rows:
        out[term] = {"pnl": float(pnl or 0), "qty": float(qty or 0), "n": int(n or 0)}
    out["total_pnl"] = out["long"]["pnl"] + out["short"]["pnl"]
    return out


def realized_rows(*, year: int | None = None) -> list[dict[str, Any]]:
    """Every recorded sale (one row per lot consumed), oldest first, optionally for one UTC year."""
    con = _db()
    sql = ("SELECT id, ts, symbol, sold_lot, qty, sale_price, cost_basis, realized_pnl, "
           "holding_days, term FROM realized WHERE 1=1")
    params: list[Any] = []
    if year:
        start = datetime(year, 1, 1, tzinfo=timezone.utc).timestamp()
        end = datetime(year + 1, 1, 1, tzinfo=timezone.utc).timestamp()
        sql += " AND ts >= ? AND ts < ?"
        params += [int(start), int(end)]
    sql += " ORDER BY ts, id"
    rows = con.execute(sql, params).fetchall()
    con.close()
    return [
        {"id": r[0], "ts": int(r[1]), "symbol": r[2], "lot_id": r[3], "qty": float(r[4]),
         "sale_price": float(r[5]), "cost_basis": float(r[6]), "realized_pnl": float(r[7]),
         "holding_days": int(r[8]), "term": r[9]}
        for r in rows
    ]


def lot_purchases(symbol: str) -> list[dict[str, Any]]:
    """Every ledger lot of one symbol (open or closed) with its acquisition time, for wash-sale checks."""
    con = _db()
    rows = con.execute(
        "SELECT lot_id, opened_at, quantity, account FROM lots WHERE symbol = ? ORDER BY opened_at",
        [symbol.upper()],
    ).fetchall()
    con.close()
    return [{"lot_id": r[0], "opened_at": int(r[1]), "quantity": float(r[2]), "account": r[3]} for r in rows]
