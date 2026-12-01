"""Named portfolios and saved custom-index definitions (local SQLite).

Named portfolios are manual books kept beside the broker-driven default book:
each has a name, its positions (symbol, account, quantity, average cost) and a
transaction ledger. Saved CIDX definitions keep the form that built an index
(symbols, method, rebalance, benchmark, cap, user fundamentals) so it can be
reloaded and tracked later.

Everything lives in the runtime ``userdata.sqlite`` database, shared with the
watchlist store, under ``np_*`` and ``cidx_definitions`` table names. Every
write is a transaction. Nothing here fetches market data.
"""

from __future__ import annotations

import json
import re
import sqlite3
import time
import uuid
from typing import Any

from showme.app_paths import runtime_path
from showme.persistence_helpers import open_sqlite

MAX_NAME_LEN = 64
MAX_PORTFOLIOS = 200
SYMBOL_RE = re.compile(r"^[A-Z0-9.\-=^:]{1,16}$")
_CCY_RE = re.compile(r"^[A-Z]{3}$")
CIDX_METHODS = (
    "equal", "price", "market_cap", "float_adjusted", "capped_market_cap",
    "inverse_vol", "min_variance", "risk_parity", "fundamental", "momentum",
)
CIDX_REBALANCES = ("monthly", "quarterly", "annual", "none")
CIDX_BENCHMARKS = ("SPY", "QQQ", "IWM", "VTI", "EFA", "AGG")
MAX_CIDX_DEFINITIONS = 100


def _db_file():
    return runtime_path("userdata.sqlite")


def _now_ms() -> int:
    return int(time.time() * 1000)


def _db() -> sqlite3.Connection:
    con = open_sqlite(_db_file())
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS np_portfolios (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            base_ccy TEXT NOT NULL DEFAULT 'USD',
            created INTEGER NOT NULL,
            updated INTEGER NOT NULL
        )"""
    )
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS np_positions (
            portfolio_id TEXT NOT NULL REFERENCES np_portfolios(id) ON DELETE CASCADE,
            symbol TEXT NOT NULL,
            account TEXT NOT NULL DEFAULT 'main',
            asset_class TEXT,
            currency TEXT NOT NULL DEFAULT 'USD',
            quantity REAL NOT NULL,
            avg_cost REAL,
            sector TEXT,
            notes TEXT,
            updated INTEGER NOT NULL,
            PRIMARY KEY (portfolio_id, symbol, account)
        )"""
    )
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS np_ledger (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            portfolio_id TEXT NOT NULL REFERENCES np_portfolios(id) ON DELETE CASCADE,
            trade_date TEXT NOT NULL,
            symbol TEXT NOT NULL,
            side TEXT NOT NULL,
            quantity REAL NOT NULL,
            price REAL NOT NULL,
            fees REAL NOT NULL DEFAULT 0,
            currency TEXT NOT NULL DEFAULT 'USD',
            account TEXT NOT NULL DEFAULT 'main',
            notes TEXT,
            dedupe_key TEXT NOT NULL,
            UNIQUE (portfolio_id, dedupe_key)
        )"""
    )
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS np_cash (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            portfolio_id TEXT NOT NULL REFERENCES np_portfolios(id) ON DELETE CASCADE,
            cash_date TEXT NOT NULL,
            currency TEXT NOT NULL,
            kind TEXT NOT NULL,
            amount REAL NOT NULL,
            notes TEXT,
            created INTEGER NOT NULL
        )"""
    )
    con.execute(
        """
        CREATE TABLE IF NOT EXISTS cidx_definitions (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL UNIQUE,
            symbols TEXT NOT NULL,
            method TEXT NOT NULL,
            rebalance TEXT NOT NULL,
            benchmark TEXT NOT NULL,
            cap REAL NOT NULL,
            fundamentals TEXT,
            created INTEGER NOT NULL,
            updated INTEGER NOT NULL
        )"""
    )
    con.commit()
    return con


def validate_name(name: Any) -> str:
    text = str(name or "").strip()
    if not text or len(text) > MAX_NAME_LEN:
        raise ValueError(f"name must be 1 to {MAX_NAME_LEN} characters")
    return text


# ------------------------------------------------------------ named portfolios


def _portfolio_row(row: tuple, counts: tuple[int, int] | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {
        "id": row[0],
        "name": row[1],
        "base_ccy": row[2],
        "created": row[3],
        "updated": row[4],
    }
    if counts is not None:
        out["position_count"] = counts[0]
        out["ledger_count"] = counts[1]
    return out


def list_portfolios() -> list[dict[str, Any]]:
    con = _db()
    try:
        rows = con.execute(
            "SELECT id, name, base_ccy, created, updated FROM np_portfolios ORDER BY name COLLATE NOCASE"
        ).fetchall()
        out = []
        for row in rows:
            pos = con.execute("SELECT COUNT(*) FROM np_positions WHERE portfolio_id = ?", [row[0]]).fetchone()[0]
            led = con.execute("SELECT COUNT(*) FROM np_ledger WHERE portfolio_id = ?", [row[0]]).fetchone()[0]
            out.append(_portfolio_row(row, (pos, led)))
        return out
    finally:
        con.close()


def get_portfolio(portfolio_id: str) -> dict[str, Any] | None:
    con = _db()
    try:
        row = con.execute(
            "SELECT id, name, base_ccy, created, updated FROM np_portfolios WHERE id = ?", [portfolio_id]
        ).fetchone()
        if row is None:
            return None
        pos = con.execute("SELECT COUNT(*) FROM np_positions WHERE portfolio_id = ?", [portfolio_id]).fetchone()[0]
        led = con.execute("SELECT COUNT(*) FROM np_ledger WHERE portfolio_id = ?", [portfolio_id]).fetchone()[0]
        return _portfolio_row(row, (pos, led))
    finally:
        con.close()


def create_portfolio(name: Any, base_ccy: str = "USD") -> dict[str, Any]:
    name = validate_name(name)
    base_ccy = str(base_ccy or "USD").strip().upper()
    if not _CCY_RE.match(base_ccy):
        raise ValueError("base_ccy must be a three-letter ISO code, such as USD")
    con = _db()
    try:
        count = con.execute("SELECT COUNT(*) FROM np_portfolios").fetchone()[0]
        if count >= MAX_PORTFOLIOS:
            raise ValueError(f"at most {MAX_PORTFOLIOS} named portfolios")
        pid = uuid.uuid4().hex
        now = _now_ms()
        try:
            con.execute(
                "INSERT INTO np_portfolios(id, name, base_ccy, created, updated) VALUES (?,?,?,?,?)",
                [pid, name, base_ccy, now, now],
            )
        except sqlite3.IntegrityError as exc:
            raise ValueError(f"a portfolio named {name!r} already exists") from exc
        con.commit()
    finally:
        con.close()
    created = get_portfolio(pid)
    if created is None:  # pragma: no cover - defensive
        raise RuntimeError("created portfolio could not be read back")
    return created


def rename_portfolio(portfolio_id: str, name: Any) -> dict[str, Any] | None:
    name = validate_name(name)
    con = _db()
    try:
        try:
            cur = con.execute(
                "UPDATE np_portfolios SET name = ?, updated = ? WHERE id = ?",
                [name, _now_ms(), portfolio_id],
            )
        except sqlite3.IntegrityError as exc:
            raise ValueError(f"a portfolio named {name!r} already exists") from exc
        con.commit()
        if cur.rowcount == 0:
            return None
    finally:
        con.close()
    return get_portfolio(portfolio_id)


def delete_portfolio(portfolio_id: str) -> bool:
    con = _db()
    try:
        con.execute("DELETE FROM np_cash WHERE portfolio_id = ?", [portfolio_id])
        con.execute("DELETE FROM np_ledger WHERE portfolio_id = ?", [portfolio_id])
        con.execute("DELETE FROM np_positions WHERE portfolio_id = ?", [portfolio_id])
        cur = con.execute("DELETE FROM np_portfolios WHERE id = ?", [portfolio_id])
        con.commit()
        return cur.rowcount > 0
    finally:
        con.close()


def load_positions(portfolio_id: str) -> list[dict[str, Any]]:
    con = _db()
    try:
        rows = con.execute(
            """SELECT symbol, account, asset_class, currency, quantity, avg_cost, sector, notes
               FROM np_positions WHERE portfolio_id = ? ORDER BY symbol, account""",
            [portfolio_id],
        ).fetchall()
    finally:
        con.close()
    return [
        {
            "symbol": r[0], "account": r[1], "asset_class": r[2], "currency": r[3],
            "quantity": r[4], "avg_cost": r[5], "sector": r[6], "notes": r[7] or "",
        }
        for r in rows
    ]


def load_ledger(portfolio_id: str) -> list[dict[str, Any]]:
    con = _db()
    try:
        rows = con.execute(
            """SELECT trade_date, symbol, side, quantity, price, fees, currency, account, notes
               FROM np_ledger WHERE portfolio_id = ? ORDER BY trade_date, id""",
            [portfolio_id],
        ).fetchall()
    finally:
        con.close()
    return [
        {
            "date": r[0], "symbol": r[1], "side": r[2], "quantity": r[3], "price": r[4],
            "fees": r[5], "currency": r[6], "account": r[7], "notes": r[8] or "",
        }
        for r in rows
    ]


def apply_import(
    portfolio_id: str,
    positions: list[dict[str, Any]],
    ledger: list[dict[str, Any]],
    mode: str,
) -> dict[str, int]:
    """Write validated rows in one transaction.

    ``merge`` upserts each position by (symbol, account) and appends ledger rows
    whose dedupe key is not already present. ``replace`` clears the positions
    and ledger first. Callers pass only rows that passed validation.
    """
    if mode not in ("merge", "replace"):
        raise ValueError("mode must be 'merge' or 'replace'")
    con = _db()
    written_pos = 0
    written_led = 0
    skipped_led = 0
    try:
        con.execute("BEGIN")
        if mode == "replace":
            con.execute("DELETE FROM np_positions WHERE portfolio_id = ?", [portfolio_id])
            con.execute("DELETE FROM np_ledger WHERE portfolio_id = ?", [portfolio_id])
        now = _now_ms()
        for p in positions:
            con.execute(
                """INSERT INTO np_positions(portfolio_id, symbol, account, asset_class, currency,
                       quantity, avg_cost, sector, notes, updated)
                   VALUES (?,?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(portfolio_id, symbol, account) DO UPDATE SET
                       asset_class=excluded.asset_class, currency=excluded.currency,
                       quantity=excluded.quantity, avg_cost=excluded.avg_cost,
                       sector=excluded.sector, notes=excluded.notes, updated=excluded.updated""",
                [portfolio_id, p["symbol"], p["account"], p.get("asset_class"), p["currency"],
                 p["quantity"], p.get("avg_cost"), p.get("sector"), p.get("notes") or "", now],
            )
            written_pos += 1
        for t in ledger:
            cur = con.execute(
                """INSERT OR IGNORE INTO np_ledger(portfolio_id, trade_date, symbol, side, quantity,
                       price, fees, currency, account, notes, dedupe_key)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                [portfolio_id, t["date"], t["symbol"], t["side"], t["quantity"], t["price"],
                 t.get("fees") or 0.0, t["currency"], t["account"], t.get("notes") or "",
                 t["dedupe_key"]],
            )
            if cur.rowcount:
                written_led += 1
            else:
                skipped_led += 1
        con.execute("UPDATE np_portfolios SET updated = ? WHERE id = ?", [now, portfolio_id])
        con.commit()
    except Exception:
        con.rollback()
        raise
    finally:
        con.close()
    return {"positions_written": written_pos, "ledger_written": written_led, "ledger_skipped": skipped_led}


# ------------------------------------------------------------ named cash ledger
#
# A named book keeps its own cash ledger: dated cash entries per currency. Each kind
# has a fixed sign, so a balance is always the sum of what was recorded. Trades in the
# holdings ledger do not move cash by themselves; a buy or sell settles only when it
# is recorded here as a deposit, withdrawal, dividend, interest or fee.

CASH_KIND_SIGN: dict[str, int] = {
    "deposit": 1,
    "dividend": 1,
    "interest": 1,
    "withdrawal": -1,
    "fee": -1,
}
MAX_CASH_ENTRIES = 5000
MAX_CASH_NOTES = 280


def clean_cash_entry(payload: dict[str, Any], today: str | None = None) -> dict[str, Any]:
    """Validate one cash entry. Raises ValueError with the reason; never coerces silently."""
    import datetime as _dt
    import math

    kind = str(payload.get("kind") or "").strip().lower()
    if kind not in CASH_KIND_SIGN:
        raise ValueError(f"kind must be one of: {', '.join(CASH_KIND_SIGN)}")
    currency = str(payload.get("currency") or "").strip().upper()
    if not _CCY_RE.match(currency):
        raise ValueError("currency must be a three-letter ISO code, such as USD")
    raw_date = str(payload.get("date") or "").strip()
    try:
        cash_day = _dt.date.fromisoformat(raw_date[:10]) if len(raw_date) == 10 else None
    except ValueError:
        cash_day = None
    if cash_day is None:
        raise ValueError("date is required as YYYY-MM-DD")
    limit = _dt.date.fromisoformat(today) if today else _dt.datetime.now(_dt.timezone.utc).date()
    if cash_day > limit:
        raise ValueError("date cannot be in the future")
    try:
        amount = float(payload.get("amount"))
    except (TypeError, ValueError):
        raise ValueError("amount must be a number") from None
    if not math.isfinite(amount) or amount <= 0:
        raise ValueError("amount must be a positive, finite number (the kind sets the sign)")
    notes = str(payload.get("notes") or "").strip()
    if len(notes) > MAX_CASH_NOTES:
        raise ValueError(f"notes must be {MAX_CASH_NOTES} characters or fewer")
    return {
        "date": cash_day.isoformat(), "currency": currency, "kind": kind,
        "amount": amount, "signed_amount": amount * CASH_KIND_SIGN[kind], "notes": notes,
    }


def _cash_row(row: tuple) -> dict[str, Any]:
    return {
        "id": row[0], "date": row[1], "currency": row[2], "kind": row[3],
        "amount": row[4], "signed_amount": row[4] * CASH_KIND_SIGN.get(row[3], 0),
        "notes": row[5] or "", "created": row[6],
    }


def list_cash_entries(portfolio_id: str) -> list[dict[str, Any]]:
    con = _db()
    try:
        rows = con.execute(
            """SELECT id, cash_date, currency, kind, amount, notes, created
               FROM np_cash WHERE portfolio_id = ? ORDER BY cash_date, id""",
            [portfolio_id],
        ).fetchall()
    finally:
        con.close()
    return [_cash_row(r) for r in rows]


def cash_balances(portfolio_id: str) -> dict[str, float]:
    """Signed balance per currency. Empty when no cash entry was ever recorded (not zero)."""
    out: dict[str, float] = {}
    for entry in list_cash_entries(portfolio_id):
        out[entry["currency"]] = out.get(entry["currency"], 0.0) + entry["signed_amount"]
    return out


def add_cash_entry(portfolio_id: str, payload: dict[str, Any], today: str | None = None) -> dict[str, Any] | None:
    """Record one cash entry. None when the portfolio does not exist."""
    clean = clean_cash_entry(payload, today=today)
    con = _db()
    try:
        if con.execute("SELECT 1 FROM np_portfolios WHERE id = ?", [portfolio_id]).fetchone() is None:
            return None
        count = con.execute("SELECT COUNT(*) FROM np_cash WHERE portfolio_id = ?", [portfolio_id]).fetchone()[0]
        if count >= MAX_CASH_ENTRIES:
            raise ValueError(f"at most {MAX_CASH_ENTRIES} cash entries per portfolio")
        cur = con.execute(
            """INSERT INTO np_cash(portfolio_id, cash_date, currency, kind, amount, notes, created)
               VALUES (?,?,?,?,?,?,?)""",
            [portfolio_id, clean["date"], clean["currency"], clean["kind"], clean["amount"],
             clean["notes"], _now_ms()],
        )
        con.commit()
        new_id = cur.lastrowid
    finally:
        con.close()
    return next((e for e in list_cash_entries(portfolio_id) if e["id"] == new_id), None)


def delete_cash_entry(portfolio_id: str, entry_id: int) -> bool:
    con = _db()
    try:
        cur = con.execute("DELETE FROM np_cash WHERE portfolio_id = ? AND id = ?", [portfolio_id, int(entry_id)])
        con.commit()
        return cur.rowcount > 0
    finally:
        con.close()


# --------------------------------------------------------- CIDX definitions


def _cidx_row(row: tuple) -> dict[str, Any]:
    return {
        "id": row[0],
        "name": row[1],
        "symbols": json.loads(row[2] or "[]"),
        "method": row[3],
        "rebalance": row[4],
        "benchmark": row[5],
        "cap": row[6],
        "fundamentals": json.loads(row[7]) if row[7] else None,
        "created": row[8],
        "updated": row[9],
    }


_CIDX_COLS = "id, name, symbols, method, rebalance, benchmark, cap, fundamentals, created, updated"


def list_cidx_definitions() -> list[dict[str, Any]]:
    con = _db()
    try:
        rows = con.execute(f"SELECT {_CIDX_COLS} FROM cidx_definitions ORDER BY name COLLATE NOCASE").fetchall()
    finally:
        con.close()
    return [_cidx_row(r) for r in rows]


def get_cidx_definition(definition_id: str) -> dict[str, Any] | None:
    con = _db()
    try:
        row = con.execute(f"SELECT {_CIDX_COLS} FROM cidx_definitions WHERE id = ?", [definition_id]).fetchone()
    finally:
        con.close()
    return _cidx_row(row) if row else None


def clean_cidx_definition(payload: dict[str, Any]) -> dict[str, Any]:
    """Validate a saved-index form. Raises ValueError with the reason."""
    name = validate_name(payload.get("name"))
    raw_symbols = payload.get("symbols") or []
    if isinstance(raw_symbols, str):
        raw_symbols = re.split(r"[\s,;]+", raw_symbols)
    symbols: list[str] = []
    for s in raw_symbols:
        token = str(s).strip().upper()
        if token and token not in symbols:
            symbols.append(token)
    if not (2 <= len(symbols) <= 40):
        raise ValueError("an index needs between 2 and 40 symbols")
    bad = [s for s in symbols if not SYMBOL_RE.match(s)]
    if bad:
        raise ValueError("invalid symbol(s): " + ", ".join(bad))
    method = str(payload.get("method") or "").strip().lower()
    if method not in CIDX_METHODS:
        raise ValueError(f"method must be one of {', '.join(CIDX_METHODS)}")
    rebalance = str(payload.get("rebalance") or "quarterly").strip().lower()
    if rebalance not in CIDX_REBALANCES:
        raise ValueError(f"rebalance must be one of {', '.join(CIDX_REBALANCES)}")
    benchmark = str(payload.get("benchmark") or "SPY").strip().upper()
    if benchmark not in CIDX_BENCHMARKS:
        raise ValueError(f"benchmark must be one of {', '.join(CIDX_BENCHMARKS)}")
    try:
        cap = float(payload.get("cap", 0.10))
    except (TypeError, ValueError) as exc:
        raise ValueError("cap must be a number between 0 and 1") from exc
    if not (0.0 < cap <= 1.0):
        raise ValueError("cap must be between 0 and 1")
    fundamentals = payload.get("fundamentals")
    clean_fund: dict[str, float] | None = None
    if method == "fundamental":
        if isinstance(fundamentals, str):
            try:
                fundamentals = json.loads(fundamentals) if fundamentals.strip() else None
            except json.JSONDecodeError as exc:
                raise ValueError("fundamental values must be a JSON object") from exc
        if not isinstance(fundamentals, dict) or not fundamentals:
            raise ValueError("the fundamental method needs positive values per symbol")
        clean_fund = {}
        for k, v in fundamentals.items():
            try:
                f = float(v)
            except (TypeError, ValueError):
                continue
            if f > 0 and str(k).strip().upper() in symbols:
                clean_fund[str(k).strip().upper()] = f
        if not clean_fund:
            raise ValueError("the fundamental method needs positive values per symbol")
    return {
        "name": name,
        "symbols": symbols,
        "method": method,
        "rebalance": rebalance,
        "benchmark": benchmark,
        "cap": cap,
        "fundamentals": clean_fund,
    }


def save_cidx_definition(payload: dict[str, Any], definition_id: str | None = None) -> dict[str, Any]:
    """Insert or update a definition. ``definition_id`` selects an update.

    A new save whose name matches an existing definition updates that row in
    place, so one name never maps to two saved indexes.
    """
    clean = clean_cidx_definition(payload)
    con = _db()
    new_id: str
    try:
        count = con.execute("SELECT COUNT(*) FROM cidx_definitions").fetchone()[0]
        now = _now_ms()
        fund_json = json.dumps(clean["fundamentals"]) if clean["fundamentals"] else None
        sym_json = json.dumps(clean["symbols"])
        if definition_id is None:
            existing = con.execute("SELECT id FROM cidx_definitions WHERE name = ?", [clean["name"]]).fetchone()
            definition_id = existing[0] if existing else None
        try:
            if definition_id is not None:
                cur = con.execute(
                    """UPDATE cidx_definitions SET name=?, symbols=?, method=?, rebalance=?,
                       benchmark=?, cap=?, fundamentals=?, updated=? WHERE id=?""",
                    [clean["name"], sym_json, clean["method"], clean["rebalance"], clean["benchmark"],
                     clean["cap"], fund_json, now, definition_id],
                )
                if cur.rowcount == 0:
                    raise KeyError(definition_id)
                new_id = definition_id
            else:
                if count >= MAX_CIDX_DEFINITIONS:
                    raise ValueError(f"at most {MAX_CIDX_DEFINITIONS} saved indexes")
                new_id = uuid.uuid4().hex
                con.execute(
                    """INSERT INTO cidx_definitions(id, name, symbols, method, rebalance, benchmark,
                       cap, fundamentals, created, updated) VALUES (?,?,?,?,?,?,?,?,?,?)""",
                    [new_id, clean["name"], sym_json, clean["method"], clean["rebalance"],
                     clean["benchmark"], clean["cap"], fund_json, now, now],
                )
            con.commit()
        except sqlite3.IntegrityError as exc:
            con.rollback()
            raise ValueError(f"a saved index named {clean['name']!r} already exists") from exc
    finally:
        con.close()
    saved = get_cidx_definition(new_id)
    if saved is None:  # pragma: no cover - defensive
        raise RuntimeError("saved index could not be read back")
    return saved


def delete_cidx_definition(definition_id: str) -> bool:
    con = _db()
    try:
        cur = con.execute("DELETE FROM cidx_definitions WHERE id = ?", [definition_id])
        con.commit()
        return cur.rowcount > 0
    finally:
        con.close()
