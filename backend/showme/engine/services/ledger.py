"""Manual ledger journal for the local tax-lot book (buy, sell, close, split, dividends).

The ``ledger_txns`` table in ``runtime/tax_lots.sqlite`` is the single source of
truth for every trade a user records by hand or through LOTS. The ``lots`` and
``realized`` tables are derived from it: each write replays the whole candidate
journal in (trade date, id) order, rejects the write when any row would break the
book (a sale larger than the open lot, a sale before the acquisition date, an edit
that orphans a later sale), and only then rebuilds the derived tables in the same
transaction. Nothing is written to the derived tables directly.

Journal row kinds: ``buy`` (opens a lot), ``sell`` and ``close`` (consume one lot
per row, grouped by ``group_id``), ``split`` (multiplies open quantity and divides
the cost of lots acquired before the split date).

Legacy rows written before the journal existed are backfilled once from ``lots``
and ``realized`` (``source = 'legacy'``), so existing history keeps its numbers.
"""

from __future__ import annotations

import math
import sqlite3
import time
import uuid
from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from typing import Any, Iterable

DAY_SECONDS = 86400
DEFAULT_LONG_TERM_DAYS = 365
METHODS = ("FIFO", "LIFO", "HIFO", "LOFO", "SPECIFIC")
_EPS = 1e-9
_NEW_ORDER_BASE = 10**15
_MECH = {"buy": "BUY", "sell": "SELL", "close": "SELL", "split": "SPLIT"}
_EDITABLE = {
    "buy": ("quantity", "price", "ts", "account", "notes"),
    "sell": ("quantity", "price", "ts", "notes"),
    "close": ("quantity", "price", "ts", "notes"),
    "split": ("ratio", "ts", "notes"),
}
_UPDATABLE_COLUMNS = {"quantity", "price", "ts", "ratio", "notes", "account"}

JOURNAL_DDL = """
CREATE TABLE IF NOT EXISTS ledger_txns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    ts INTEGER NOT NULL,
    symbol TEXT NOT NULL,
    account TEXT NOT NULL DEFAULT 'main',
    quantity REAL,
    price REAL,
    ratio REAL,
    lot_id TEXT,
    group_id TEXT,
    long_term_days INTEGER,
    notes TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL,
    created_at INTEGER NOT NULL
)"""

DIVIDEND_DDL = """
CREATE TABLE IF NOT EXISTS dividends (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    ex_date TEXT NOT NULL,
    amount_per_share REAL NOT NULL,
    shares REAL,
    source TEXT NOT NULL,
    account TEXT NOT NULL DEFAULT 'main',
    notes TEXT NOT NULL DEFAULT '',
    fetched_at INTEGER,
    created_at INTEGER NOT NULL
)"""


class LedgerError(Exception):
    """A rejected ledger operation. ``status`` maps to the HTTP code a route should use."""

    def __init__(self, message: str, *, status: int = 400, field_name: str | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.status = status
        self.field = field_name


@dataclass
class Replay:
    """Derived book state after replaying a journal."""

    lots: dict[str, dict[str, Any]] = field(default_factory=dict)
    realized: list[dict[str, Any]] = field(default_factory=list)
    by_key: dict[Any, dict[str, Any]] = field(default_factory=dict)
    events: dict[str, list[tuple[int, float]]] = field(default_factory=dict)
    # (symbol, ts, ratio) for every split applied, in replay order.
    splits: list[tuple[str, int, float]] = field(default_factory=list)


# ---------------------------------------------------------------- schema

def ensure_schema(con: sqlite3.Connection) -> None:
    """Create the journal and dividend tables; backfill the journal once from legacy tables."""
    con.execute(JOURNAL_DDL)
    con.execute(DIVIDEND_DDL)
    journal_rows = con.execute("SELECT COUNT(*) FROM ledger_txns").fetchone()[0]
    if journal_rows == 0:
        lot_rows = con.execute("SELECT COUNT(*) FROM lots").fetchone()[0]
        if lot_rows:
            _backfill_legacy(con)
    con.commit()


def _backfill_legacy(con: sqlite3.Connection) -> None:
    now = int(time.time())
    for lot_id, symbol, qty, price, opened_at, account in con.execute(
        "SELECT lot_id, symbol, quantity, price, opened_at, account FROM lots ORDER BY opened_at, lot_id"
    ).fetchall():
        con.execute(
            "INSERT INTO ledger_txns(kind, ts, symbol, account, quantity, price, lot_id, notes, source, created_at) "
            "VALUES ('buy', ?, ?, ?, ?, ?, ?, 'backfilled from the lot table', 'legacy', ?)",
            [int(opened_at), symbol, account or "main", float(qty), float(price), lot_id, now],
        )
    legacy = con.execute(
        "SELECT id, ts, symbol, sold_lot, qty, sale_price, holding_days, term FROM realized ORDER BY ts, id"
    ).fetchall()
    for rid, ts, symbol, sold_lot, qty, sale_price, holding_days, term in legacy:
        hd = int(holding_days or 0)
        # Keep the historical short/long split exact: a long sale needs days >= threshold,
        # a short one days < threshold.
        threshold = max(1, hd) if term == "long" else hd + 1
        con.execute(
            "INSERT INTO ledger_txns(kind, ts, symbol, account, quantity, price, lot_id, group_id, "
            "long_term_days, notes, source, created_at) "
            "VALUES ('sell', ?, ?, 'main', ?, ?, ?, ?, ?, 'backfilled from the realized table', 'legacy', ?)",
            [int(ts), symbol, float(qty), float(sale_price), sold_lot, f"legacy-{rid}", threshold, now],
        )


# ---------------------------------------------------------------- journal I/O

def load_rows(con: sqlite3.Connection) -> list[dict[str, Any]]:
    cur = con.execute(
        "SELECT id, kind, ts, symbol, account, quantity, price, ratio, lot_id, group_id, "
        "long_term_days, notes, source, created_at FROM ledger_txns ORDER BY ts, id"
    )
    names = [d[0] for d in cur.description]
    rows: list[dict[str, Any]] = []
    for values in cur.fetchall():
        row = dict(zip(names, values))
        row["mech"] = _MECH.get(row["kind"], "")
        row["_order"] = row["id"]
        rows.append(row)
    return rows


def _insert(con: sqlite3.Connection, row: dict[str, Any]) -> int:
    cur = con.execute(
        "INSERT INTO ledger_txns(kind, ts, symbol, account, quantity, price, ratio, lot_id, group_id, "
        "long_term_days, notes, source, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [
            row["kind"], int(row["ts"]), row["symbol"], row.get("account") or "main",
            row.get("quantity"), row.get("price"), row.get("ratio"), row.get("lot_id"),
            row.get("group_id"), row.get("long_term_days"), row.get("notes") or "",
            row["source"], int(time.time()),
        ],
    )
    return int(cur.lastrowid)


def _rebuild(con: sqlite3.Connection, state: Replay) -> None:
    con.execute("DELETE FROM lots")
    con.execute("DELETE FROM realized")
    for lot in state.lots.values():
        con.execute(
            "INSERT INTO lots(lot_id, symbol, quantity, price, opened_at, account, closed_qty) "
            "VALUES (?,?,?,?,?,?,?)",
            [lot["lot_id"], lot["symbol"], lot["quantity"], lot["price"], lot["opened_at"],
             lot["account"], lot["closed_qty"]],
        )
    for r in state.realized:
        con.execute(
            "INSERT INTO realized(ts, symbol, sold_lot, qty, sale_price, cost_basis, realized_pnl, "
            "holding_days, term) VALUES (?,?,?,?,?,?,?,?,?)",
            [r["ts"], r["symbol"], r["lot_id"], r["qty"], r["sale_price"], r["cost_basis"],
             r["realized_pnl"], r["holding_days"], r["term"]],
        )


# ---------------------------------------------------------------- replay

def _day(ts: int) -> str:
    return datetime.fromtimestamp(int(ts), timezone.utc).date().isoformat()


def _label(row: dict[str, Any]) -> str:
    rid = row.get("id")
    where = f"#{rid}" if rid is not None else "(new)"
    return f"{row['kind']} {where} ({row['symbol']} on {_day(row['ts'])})"


def replay(rows: Iterable[dict[str, Any]]) -> Replay:
    """Derive lots, realized sales and per-symbol quantity events from journal rows.

    Raises LedgerError (status 409) when a row cannot apply to the book.
    """
    ordered = sorted(rows, key=lambda r: (int(r["ts"]), r["_order"]))
    state = Replay()
    lots = state.lots
    for row in ordered:
        mech = row["mech"]
        sym = row["symbol"]
        ts = int(row["ts"])
        key = row["_order"]
        if mech == "BUY":
            lot_id = row["lot_id"]
            if lot_id in lots:
                raise LedgerError(f"{_label(row)} reuses lot {lot_id}", status=409)
            lots[lot_id] = {
                "lot_id": lot_id,
                "symbol": sym,
                "account": row.get("account") or "main",
                "quantity": float(row["quantity"]),
                "price": float(row["price"]),
                "opened_at": ts,
                "closed_qty": 0.0,
            }
        elif mech == "SELL":
            lot = lots.get(row["lot_id"])
            if lot is None:
                raise LedgerError(
                    f"{_label(row)} sells lot {row['lot_id']}, which is not open on that date",
                    status=409,
                )
            if lot["symbol"] != sym:
                raise LedgerError(f"{_label(row)} sells a lot of {lot['symbol']}", status=409)
            if ts < lot["opened_at"]:
                raise LedgerError(f"{_label(row)} is dated before its lot was acquired", status=409)
            qty = float(row["quantity"])
            avail = lot["quantity"] - lot["closed_qty"]
            if qty > avail + _EPS:
                raise LedgerError(
                    f"{_label(row)} sells {qty:g} but lot {lot['lot_id']} has {max(avail, 0):g} open",
                    status=409,
                )
            lot["closed_qty"] += qty
            days = max(0, (ts - lot["opened_at"]) // DAY_SECONDS)
            threshold = int(row.get("long_term_days") or DEFAULT_LONG_TERM_DAYS)
            term = "long" if days >= threshold else "short"
            price = float(row["price"])
            cost = qty * lot["price"]
            entry = {
                "ts": ts,
                "symbol": sym,
                "lot_id": lot["lot_id"],
                "qty": qty,
                "sale_price": price,
                "cost_basis": cost,
                "proceeds": qty * price,
                "realized_pnl": qty * price - cost,
                "holding_days": int(days),
                "term": term,
                "lot_price": lot["price"],
                "row_key": key,
            }
            state.realized.append(entry)
            state.by_key[key] = entry
        elif mech == "SPLIT":
            ratio = float(row["ratio"])
            state.splits.append((sym, ts, ratio))
            for lot in lots.values():
                if lot["symbol"] == sym and lot["opened_at"] <= ts:
                    lot["quantity"] *= ratio
                    lot["closed_qty"] *= ratio
                    lot["price"] /= ratio
        total = sum(l["quantity"] - l["closed_qty"] for l in lots.values() if l["symbol"] == sym)
        state.events.setdefault(sym, []).append((ts, total))
    return state


def open_quantity(state: Replay, symbol: str, *, account: str | None = None) -> float:
    return sum(
        l["quantity"] - l["closed_qty"]
        for l in state.lots.values()
        if l["symbol"] == symbol and (account is None or l["account"] == account)
    )


def held_at(state: Replay, symbol: str, ts: int) -> float:
    """Units held just before ``ts`` (the state after every event strictly earlier than ``ts``)."""
    held = 0.0
    for when, qty in state.events.get(symbol, []):
        if when < ts:
            held = qty
        else:
            break
    return max(0.0, held)


# ---------------------------------------------------------------- validation

def _finite(value: Any, name: str) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise LedgerError(f"{name} must be a number", field_name=name)
    if not math.isfinite(number):
        raise LedgerError(f"{name} must be a finite number", field_name=name)
    return number


def check_quantity(value: Any) -> float:
    number = _finite(value, "quantity")
    if number <= 0:
        raise LedgerError("quantity must be greater than zero", field_name="quantity")
    return number


def check_price(value: Any) -> float:
    number = _finite(value, "price")
    if number < 0:
        raise LedgerError("price must be zero or greater", field_name="price")
    return number


def check_ratio(value: Any) -> float:
    number = _finite(value, "ratio")
    if number <= 0 or abs(number - 1.0) < _EPS:
        raise LedgerError(
            "split ratio must be positive and not 1 (2 = two-for-one, 0.5 = one-for-two)",
            field_name="ratio",
        )
    return number


def parse_trade_date(value: Any, *, name: str = "date", allow_future: bool = False) -> int:
    """ISO YYYY-MM-DD to UTC midnight epoch seconds. Required; no future dates unless allowed."""
    if value is None or (isinstance(value, str) and not value.strip()):
        raise LedgerError(f"{name} is required (YYYY-MM-DD)", field_name=name)
    text = str(value).strip()
    try:
        day = date.fromisoformat(text)
    except ValueError:
        raise LedgerError(f"{name} must be a calendar date in YYYY-MM-DD form", field_name=name)
    if not allow_future and day > datetime.now(timezone.utc).date():
        raise LedgerError(f"{name} cannot be in the future", field_name=name)
    return int(datetime(day.year, day.month, day.day, tzinfo=timezone.utc).timestamp())


def check_notes(value: Any) -> str:
    text = str(value or "").strip()
    if len(text) > 280:
        raise LedgerError("notes must be 280 characters or fewer", field_name="notes")
    return text


def check_account(value: Any) -> str:
    text = str(value or "").strip() or "main"
    if len(text) > 32:
        raise LedgerError("account must be 32 characters or fewer", field_name="account")
    return text


def _threshold(value: Any) -> int:
    if value in (None, ""):
        return DEFAULT_LONG_TERM_DAYS
    number = _finite(value, "long_term_days")
    if number < 1 or number != int(number):
        raise LedgerError("long_term_days must be a whole number of days >= 1", field_name="long_term_days")
    return int(number)


# ---------------------------------------------------------------- planning

def _plan_sell(
    lots: dict[str, dict[str, Any]],
    *,
    symbol: str,
    quantity: float,
    price: float,
    ts: int,
    method: str,
    account: str | None,
    lot_ids: list[str] | None,
    threshold: int,
    kind: str,
    notes: str,
    source: str,
    prefer: list[str] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], float]:
    """Plan one sale against the open lots. Returns (journal rows, consumed detail, shortfall).

    ``prefer`` (lot ids, in order) is used by group edits: those lots are consumed first,
    so re-planning an existing sale keeps its original lots, and any extra quantity falls
    through to the remaining open lots in FIFO order.
    """
    m = (method or "FIFO").upper()
    if m not in METHODS:
        raise LedgerError(f"method must be one of {', '.join(METHODS)}", field_name="method")
    if m == "SPECIFIC":
        if not lot_ids:
            raise LedgerError("SPECIFIC selection needs lot_ids", field_name="lot_ids")
        candidates = []
        for lid in lot_ids:
            lot = lots.get(lid)
            if lot is None or lot["symbol"] != symbol:
                raise LedgerError(f"lot {lid} is not an open {symbol} lot on that date", field_name="lot_ids")
            candidates.append(lot)
    else:
        candidates = [
            l for l in lots.values()
            if l["symbol"] == symbol and (account is None or l["account"] == account)
        ]
        if m == "FIFO":
            candidates.sort(key=lambda l: (l["opened_at"], l["lot_id"]))
        elif m == "LIFO":
            candidates.sort(key=lambda l: (-l["opened_at"], l["lot_id"]))
        elif m == "HIFO":
            candidates.sort(key=lambda l: (-l["price"], l["lot_id"]))
        else:
            candidates.sort(key=lambda l: (l["price"], l["lot_id"]))
    if prefer:
        rank = {lid: i for i, lid in enumerate(prefer)}
        candidates = [l for l in lots.values()
                      if l["symbol"] == symbol and (account is None or l["account"] == account)]
        candidates.sort(key=lambda l: (0, rank[l["lot_id"]], 0, "") if l["lot_id"] in rank
                        else (1, 0, l["opened_at"], l["lot_id"]))
    group = uuid.uuid4().hex
    remaining = quantity
    rows: list[dict[str, Any]] = []
    consumed: list[dict[str, Any]] = []
    for lot in candidates:
        if remaining <= _EPS:
            break
        if lot["opened_at"] > ts:
            continue
        avail = lot["quantity"] - lot["closed_qty"]
        if avail <= _EPS:
            continue
        take = min(avail, remaining)
        rows.append({
            "kind": kind, "ts": ts, "symbol": symbol, "account": lot["account"],
            "quantity": take, "price": price, "lot_id": lot["lot_id"], "group_id": group,
            "long_term_days": threshold, "notes": notes, "source": source,
        })
        days = max(0, (ts - lot["opened_at"]) // DAY_SECONDS)
        cost = take * lot["price"]
        consumed.append({
            "lot_id": lot["lot_id"], "qty": take, "lot_price": lot["price"],
            "cost_basis": cost, "proceeds": take * price, "pnl": take * price - cost,
            "holding_days": int(days), "term": "long" if days >= threshold else "short",
        })
        remaining -= take
    return rows, consumed, max(0.0, remaining)


# ---------------------------------------------------------------- mutation core

def _impact(before: Replay, after: Replay, symbols: set[str]) -> dict[str, Any]:
    def summary(state: Replay, sym: str) -> dict[str, Any]:
        open_lots = [
            {"lot_id": l["lot_id"], "quantity_open": l["quantity"] - l["closed_qty"],
             "price": l["price"], "opened_at": _day(l["opened_at"]), "account": l["account"]}
            for l in state.lots.values()
            if l["symbol"] == sym and (l["quantity"] - l["closed_qty"]) > _EPS
        ]
        return {
            "open_quantity": sum(l["quantity_open"] for l in open_lots),
            "open_cost": sum(l["quantity_open"] * l["price"] for l in open_lots),
            "open_lots": open_lots,
        }

    before_pnl = sum(e["realized_pnl"] for e in before.realized)
    after_pnl = sum(e["realized_pnl"] for e in after.realized)
    new_sales = [
        {"symbol": e["symbol"], "lot_id": e["lot_id"], "qty": e["qty"], "sale_price": e["sale_price"],
         "realized_pnl": e["realized_pnl"], "term": e["term"], "holding_days": e["holding_days"]}
        for e in after.realized if e["row_key"] >= _NEW_ORDER_BASE
    ]
    return {
        "symbols": {s: {"before": summary(before, s), "after": summary(after, s)} for s in sorted(symbols)},
        "realized_pnl_delta": after_pnl - before_pnl,
        "new_sales": new_sales,
    }


def _mutate(
    con: sqlite3.Connection,
    rows_now: list[dict[str, Any]],
    *,
    adds: list[dict[str, Any]] | None = None,
    updates: dict[int, dict[str, Any]] | None = None,
    deletes: set[int] | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    adds = list(adds or [])
    updates = dict(updates or {})
    deletes = set(deletes or ())
    try:
        before = replay(rows_now)
    except LedgerError as exc:
        raise LedgerError(
            f"the ledger is inconsistent and cannot be changed until repaired: {exc.message}", status=409
        ) from exc
    by_id = {r["id"]: r for r in rows_now}
    touched = {by_id[i]["symbol"] for i in (deletes | set(updates)) if i in by_id}
    candidate: list[dict[str, Any]] = []
    for row in rows_now:
        rid = row["id"]
        if rid in deletes:
            continue
        if rid in updates:
            row = {**row, **updates[rid]}
            row["mech"] = _MECH.get(row["kind"], "")
        candidate.append(row)
    new_rows = []
    for index, add in enumerate(adds):
        new_row = {**add, "_order": _NEW_ORDER_BASE + index, "id": None, "mech": _MECH[add["kind"]]}
        new_rows.append(new_row)
        touched.add(add["symbol"])
    candidate.extend(new_rows)
    after = replay(candidate)
    impact = _impact(before, after, touched)
    if dry_run:
        return {"dry_run": True, "impact": impact, "added": [], "deleted": sorted(deletes),
                "updated": sorted(updates)}
    added_ids: list[int] = []
    try:
        for rid in sorted(deletes):
            con.execute("DELETE FROM ledger_txns WHERE id = ?", (rid,))
        for rid, changes in updates.items():
            if rid in deletes:
                continue
            allowed = {k: v for k, v in changes.items() if k in _UPDATABLE_COLUMNS}
            if not allowed:
                continue
            assignments = ", ".join(f"{k} = ?" for k in allowed)
            con.execute(f"UPDATE ledger_txns SET {assignments} WHERE id = ?", [*allowed.values(), rid])
        for new_row in new_rows:
            stored = {k: v for k, v in new_row.items() if k not in {"id", "mech", "_order"}}
            added_ids.append(_insert(con, stored))
        _rebuild(con, after)
        con.commit()
    except Exception:
        con.rollback()
        raise
    added = []
    for new_row, rid in zip(new_rows, added_ids):
        public = {k: v for k, v in new_row.items() if k not in {"mech", "_order"}}
        added.append({**public, "id": rid})
    return {"dry_run": False, "impact": impact, "added": added, "deleted": sorted(deletes),
            "updated": sorted(updates)}


# ---------------------------------------------------------------- public operations

def record_buy(con: sqlite3.Connection, *, symbol: str, quantity: Any, price: Any, ts: int,
               account: Any = "main", notes: Any = "", source: str = "manual",
               lot_id: str | None = None, dry_run: bool = False) -> dict[str, Any]:
    qty = check_quantity(quantity)
    cost = check_price(price)
    lot = lot_id or uuid.uuid4().hex[:12]
    row = {
        "kind": "buy", "ts": int(ts), "symbol": symbol, "account": check_account(account),
        "quantity": qty, "price": cost, "lot_id": lot, "notes": check_notes(notes), "source": source,
    }
    result = _mutate(con, load_rows(con), adds=[row], dry_run=dry_run)
    return {**result, "lot_id": lot}


def record_split(con: sqlite3.Connection, *, symbol: str, ratio: Any, ts: int, notes: Any = "",
                 source: str = "manual", dry_run: bool = False) -> dict[str, Any]:
    row = {"kind": "split", "ts": int(ts), "symbol": symbol, "ratio": check_ratio(ratio),
           "notes": check_notes(notes), "source": source}
    return _mutate(con, load_rows(con), adds=[row], dry_run=dry_run)


def record_sell(con: sqlite3.Connection, *, symbol: str, quantity: Any, price: Any, ts: int,
                method: str = "FIFO", account: str | None = None, lot_ids: list[str] | None = None,
                long_term_days: Any = DEFAULT_LONG_TERM_DAYS, kind: str = "sell", notes: Any = "",
                source: str = "manual", allow_short: bool = False, dry_run: bool = False) -> dict[str, Any]:
    qty = check_quantity(quantity)
    sale_price = check_price(price)
    threshold = _threshold(long_term_days)
    rows_now = load_rows(con)
    prefix = replay([r for r in rows_now if int(r["ts"]) <= int(ts)])
    planned, consumed, short = _plan_sell(
        prefix.lots, symbol=symbol, quantity=qty, price=sale_price, ts=int(ts), method=method,
        account=account, lot_ids=lot_ids, threshold=threshold, kind=kind,
        notes=check_notes(notes), source=source,
    )
    if not planned and not allow_short:
        raise LedgerError(f"no open {symbol} lot is available on {_day(ts)} to sell", status=409,
                          field_name="quantity")
    if short > _EPS and not allow_short:
        raise LedgerError(
            f"{symbol} has only {qty - short:g} open on {_day(ts)}; the sale is {short:g} short. Nothing was saved.",
            status=409, field_name="quantity",
        )
    result = _mutate(con, rows_now, adds=planned, dry_run=dry_run)
    return {**result, "consumed": consumed, "qty_requested": qty, "qty_filled": qty - short,
            "qty_short": short, "method": (method or "FIFO").upper()}


def record_close(con: sqlite3.Connection, *, symbol: str, price: Any, ts: int, account: str | None = None,
                 method: str = "FIFO", notes: Any = "", source: str = "manual",
                 dry_run: bool = False) -> dict[str, Any]:
    rows_now = load_rows(con)
    prefix = replay([r for r in rows_now if int(r["ts"]) <= int(ts)])
    qty = open_quantity(prefix, symbol, account=account)
    if qty <= _EPS:
        raise LedgerError(f"no open {symbol} quantity to close on {_day(ts)}", status=409, field_name="symbol")
    return record_sell(con, symbol=symbol, quantity=qty, price=price, ts=ts, method=method,
                       account=account, kind="close", notes=notes, source=source, dry_run=dry_run)


def update_row(con: sqlite3.Connection, row_id: int, changes: dict[str, Any], *,
               dry_run: bool = False) -> dict[str, Any]:
    rows_now = load_rows(con)
    target = next((r for r in rows_now if r["id"] == row_id), None)
    if target is None:
        raise LedgerError(f"ledger row {row_id} not found", status=404)
    allowed = _EDITABLE.get(target["kind"], ())
    clean: dict[str, Any] = {}
    for name, value in changes.items():
        if name not in allowed:
            raise LedgerError(f"{name} cannot be edited on a {target['kind']} row", field_name=name)
        if name == "quantity":
            clean[name] = check_quantity(value)
        elif name == "price":
            clean[name] = check_price(value)
        elif name == "ratio":
            clean[name] = check_ratio(value)
        elif name == "ts":
            clean[name] = parse_trade_date(value, name="date")
        elif name == "account":
            clean[name] = check_account(value)
        elif name == "notes":
            clean[name] = check_notes(value)
    if not clean:
        raise LedgerError("no editable field was supplied", field_name="quantity")
    return _mutate(con, rows_now, updates={row_id: clean}, dry_run=dry_run)


def delete_row(con: sqlite3.Connection, row_id: int, *, dry_run: bool = False) -> dict[str, Any]:
    rows_now = load_rows(con)
    if not any(r["id"] == row_id for r in rows_now):
        raise LedgerError(f"ledger row {row_id} not found", status=404)
    return _mutate(con, rows_now, deletes={row_id}, dry_run=dry_run)


def group_members(rows: Iterable[dict[str, Any]], group_id: str) -> list[dict[str, Any]]:
    return sorted((r for r in rows if r.get("group_id") == group_id), key=lambda r: r["id"])


def update_group(con: sqlite3.Connection, group_id: str, changes: dict[str, Any], *,
                 dry_run: bool = False) -> dict[str, Any]:
    """Edit a whole sale (every journal row sharing ``group_id``) as one ticket.

    Quantity, price, trade date and notes are re-planned against the book: the sale keeps
    the lots it already consumed first, and any extra quantity falls through to FIFO. The
    old rows are replaced in the same transaction, and the replay rejects the result when
    it would break a later sale or sell more than is open.
    """
    rows_now = load_rows(con)
    members = group_members(rows_now, group_id)
    if not members:
        raise LedgerError(f"ledger group {group_id} not found", status=404)
    kind = members[0]["kind"]
    if kind not in ("sell", "close"):
        raise LedgerError("only a sale can be edited as a group", status=409)
    if any(m["kind"] != kind for m in members):
        raise LedgerError("the rows of this sale disagree on kind; repair them row by row", status=409)
    clean: dict[str, Any] = {}
    for name, value in changes.items():
        if name == "quantity":
            clean[name] = check_quantity(value)
        elif name == "price":
            clean[name] = check_price(value)
        elif name == "ts":
            clean[name] = parse_trade_date(value, name="date")
        elif name == "notes":
            clean[name] = check_notes(value)
        else:
            raise LedgerError(f"{name} cannot be edited on a {kind}", field_name=name)
    if not clean:
        raise LedgerError("no editable field was supplied", field_name="quantity")
    symbol = members[0]["symbol"]
    accounts = {m["account"] for m in members}
    account = accounts.pop() if len(accounts) == 1 else None
    qty = clean.get("quantity", sum(m["quantity"] for m in members))
    price = clean.get("price", members[0]["price"])
    ts = clean.get("ts", int(members[0]["ts"]))
    notes = clean.get("notes", members[0]["notes"] or "")
    threshold = members[0]["long_term_days"] or DEFAULT_LONG_TERM_DAYS
    ids = {m["id"] for m in members}
    prefix = replay([r for r in rows_now if r["id"] not in ids and int(r["ts"]) <= ts])
    prefer = [m["lot_id"] for m in members if m["lot_id"]]
    planned, consumed, short = _plan_sell(
        prefix.lots, symbol=symbol, quantity=qty, price=price, ts=ts, method="FIFO",
        account=account, lot_ids=None, threshold=threshold, kind=kind, notes=notes,
        source=members[0]["source"], prefer=prefer,
    )
    if short > _EPS or not planned:
        raise LedgerError(
            f"{symbol} has only {qty - short:g} open on {_day(ts)}; the sale is {short:g} short. Nothing was saved.",
            status=409, field_name="quantity",
        )
    result = _mutate(con, rows_now, adds=planned, deletes=ids, dry_run=dry_run)
    return {**result, "consumed": consumed, "qty_requested": qty, "qty_filled": qty - short,
            "qty_short": short, "group_id": group_id, "rows_replaced": len(ids)}


def delete_group(con: sqlite3.Connection, group_id: str, *, dry_run: bool = False) -> dict[str, Any]:
    rows_now = load_rows(con)
    members = group_members(rows_now, group_id)
    if not members:
        raise LedgerError(f"ledger group {group_id} not found", status=404)
    return _mutate(con, rows_now, deletes={m["id"] for m in members}, dry_run=dry_run)


def list_entries(con: sqlite3.Connection, *, symbol: str | None = None, limit: int | None = None) -> dict[str, Any]:
    rows = load_rows(con)
    state = replay(rows)
    group_sizes: dict[str, int] = {}
    for row in rows:
        if row["group_id"]:
            group_sizes[row["group_id"]] = group_sizes.get(row["group_id"], 0) + 1
    entries: list[dict[str, Any]] = []
    for row in sorted(rows, key=lambda r: (int(r["ts"]), r["id"]), reverse=True):
        if symbol and row["symbol"] != symbol:
            continue
        sale = state.by_key.get(row["id"])
        lot = state.lots.get(row["lot_id"]) if row["kind"] == "buy" else None
        entries.append({
            "id": row["id"],
            "kind": row["kind"],
            "date": _day(row["ts"]),
            "symbol": row["symbol"],
            "account": row["account"],
            "quantity": row["quantity"],
            "price": row["price"],
            "ratio": row["ratio"],
            "lot_id": row["lot_id"],
            "group_id": row["group_id"],
            "group_size": group_sizes.get(row["group_id"], 1) if row["group_id"] else 1,
            "notes": row["notes"] or "",
            "source": row["source"],
            "open_remaining": (lot["quantity"] - lot["closed_qty"]) if lot else None,
            "realized_pnl": sale["realized_pnl"] if sale else None,
            "holding_days": sale["holding_days"] if sale else None,
            "term": sale["term"] if sale else None,
            "lot_price": sale["lot_price"] if sale else None,
        })
    total = len(entries)
    if limit is not None:
        entries = entries[: int(limit)]
    return {"rows": entries, "total": total}


# ---------------------------------------------------------------- dividends

def _ex_date(value: Any) -> str:
    ts = parse_trade_date(value, name="ex_date")
    return _day(ts)


def add_manual_dividend(con: sqlite3.Connection, *, symbol: str, ex_date: Any, amount_per_share: Any,
                        shares: Any = None, account: Any = "main", notes: Any = "") -> dict[str, Any]:
    day = _ex_date(ex_date)
    amount = _finite(amount_per_share, "amount_per_share")
    if amount <= 0:
        raise LedgerError("amount_per_share must be greater than zero", field_name="amount_per_share")
    held = None
    if shares not in (None, ""):
        held = check_quantity(shares)
    existing = con.execute(
        "SELECT id FROM dividends WHERE symbol = ? AND ex_date = ? AND source = 'manual'", [symbol, day]
    ).fetchone()
    if existing:
        raise LedgerError(f"a manual dividend for {symbol} on {day} already exists; edit or delete it",
                          status=409, field_name="ex_date")
    cur = con.execute(
        "INSERT INTO dividends(symbol, ex_date, amount_per_share, shares, source, account, notes, fetched_at, created_at) "
        "VALUES (?,?,?,?,'manual',?,?,NULL,?)",
        [symbol, day, amount, held, check_account(account), check_notes(notes), int(time.time())],
    )
    con.commit()
    return get_dividend(con, int(cur.lastrowid))


def get_dividend(con: sqlite3.Connection, dividend_id: int) -> dict[str, Any]:
    row = con.execute(
        "SELECT id, symbol, ex_date, amount_per_share, shares, source, account, notes, fetched_at "
        "FROM dividends WHERE id = ?", [dividend_id]).fetchone()
    if row is None:
        raise LedgerError(f"dividend row {dividend_id} not found", status=404)
    return _dividend_dict(row)


def _dividend_dict(row: tuple[Any, ...]) -> dict[str, Any]:
    return {
        "id": row[0], "symbol": row[1], "ex_date": row[2], "amount_per_share": row[3],
        "shares": row[4], "source": row[5], "account": row[6], "notes": row[7] or "",
        "fetched_at": row[8],
    }


def list_dividends(con: sqlite3.Connection, *, source: str | None = None) -> list[dict[str, Any]]:
    sql = ("SELECT id, symbol, ex_date, amount_per_share, shares, source, account, notes, fetched_at "
           "FROM dividends")
    params: list[Any] = []
    if source:
        sql += " WHERE source = ?"
        params.append(source)
    sql += " ORDER BY ex_date DESC, id DESC"
    return [_dividend_dict(r) for r in con.execute(sql, params).fetchall()]


def delete_manual_dividend(con: sqlite3.Connection, dividend_id: int) -> dict[str, Any]:
    row = get_dividend(con, dividend_id)
    if row["source"] != "manual":
        raise LedgerError("only manual dividend rows can be deleted; provider history refreshes itself",
                          status=409)
    con.execute("DELETE FROM dividends WHERE id = ?", [dividend_id])
    con.commit()
    return row


def cache_provider_dividends(con: sqlite3.Connection, symbol: str, rows: list[dict[str, Any]],
                             fetched_at: int) -> None:
    """Replace the cached yfinance history for one symbol with a fresh, successful fetch."""
    con.execute("DELETE FROM dividends WHERE symbol = ? AND source = 'yfinance'", [symbol])
    for row in rows:
        con.execute(
            "INSERT INTO dividends(symbol, ex_date, amount_per_share, shares, source, account, notes, fetched_at, created_at) "
            "VALUES (?,?,?,NULL,'yfinance','main','',?,?)",
            [symbol, row["date"], float(row["amount"]), int(fetched_at), int(fetched_at)],
        )
    con.commit()


def cached_provider_dividends(con: sqlite3.Connection, symbol: str) -> tuple[list[dict[str, Any]], int | None]:
    rows = con.execute(
        "SELECT ex_date, amount_per_share, fetched_at FROM dividends WHERE symbol = ? AND source = 'yfinance' "
        "ORDER BY ex_date", [symbol]).fetchall()
    if not rows:
        return [], None
    return [{"date": r[0], "amount": r[1]} for r in rows], rows[0][2]
