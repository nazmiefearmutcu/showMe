"""Manual ledger routes: buy, sell, close and split tickets, edit and delete, dividends and income.

The ledger lives in ``runtime/tax_lots.sqlite`` (see ``engine/services/ledger.py``).
Every mutating route accepts ``dry_run`` and then returns the lot impact without
writing, so the ticket can show the effect before save. Validation failures are 400
and conflicts with the book (a sale larger than the open lot, an edit that orphans a
later sale) are 409. Nothing is written on either.
"""
from __future__ import annotations

import asyncio
import math
import re
import time
from datetime import date, datetime, timezone
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException

from . import AppDeps

_SYMBOL_RE = re.compile(r"^[A-Z0-9.^=\-]{1,24}$")
_KINDS = ("buy", "sell", "close", "split")


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in {"1", "true", "yes", "on"}


def _scope(raw: Any) -> str:
    """``group`` (default) edits or deletes a whole sale; ``row`` touches one journal row."""
    text = str(raw or "").strip().lower()
    if text in ("", "group"):
        return "group"
    if text == "row":
        return "row"
    raise HTTPException(status_code=400, detail="scope must be 'group' or 'row'")


def _is_sale_group(row: dict[str, Any], scope: str) -> bool:
    return scope == "group" and bool(row.get("group_id")) and row.get("kind") in ("sell", "close")


def _symbol(raw: Any) -> str:
    text = str(raw or "").strip().upper()
    if not text or not _SYMBOL_RE.match(text):
        raise HTTPException(status_code=400, detail="symbol is required and must match [A-Z0-9.^=-], max 24 chars")
    return text


def _ledger_call(fn, *args, **kwargs):
    """Run one ledger operation, mapping LedgerError to an HTTP status."""
    from showme.engine.services.ledger import LedgerError

    try:
        return fn(*args, **kwargs)
    except LedgerError as exc:
        raise HTTPException(status_code=exc.status, detail=exc.message) from exc


def _impact_or_rows(result: dict[str, Any], dry_run: bool) -> dict[str, Any]:
    return {
        "ok": True,
        "dry_run": dry_run,
        "rows": result.get("added", []),
        "deleted": result.get("deleted", []),
        "updated": result.get("updated", []),
        "impact": result.get("impact"),
    }


def _refuse_unjournaled(con: Any, symbol: str) -> None:
    """Refuse a journal write on a symbol whose paper quantity the journal does not hold.

    A projection from the journal would otherwise drop those paper units silently. The
    user imports them first (POST /api/ledger/paper-sync), which books them at average cost.
    """
    from showme.engine.portfolio.state import PortfolioState
    from showme.engine.services import paper_ledger

    book = PortfolioState()
    if book.degraded:
        return
    gap = paper_ledger.unjournaled_for(con, book, [symbol])
    if gap:
        units = sum(float(row["missing_quantity"]) for row in gap)
        raise HTTPException(
            status_code=409,
            detail=(f"the paper book holds {units:g} {symbol} that the journal does not hold; "
                    "import them first with POST /api/ledger/paper-sync"),
        )


def _project_paper_book(
    con: Any,
    symbols: list[str],
    defaults: dict[str, Any] | None = None,
    closure: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Re-project the paper book for the symbols a committed journal write touched."""
    from showme.engine.services import paper_ledger

    try:
        return paper_ledger.sync_book(con, symbols, defaults=defaults, closure=closure)
    except Exception as exc:  # noqa: BLE001 - the journal write stands; the status says what failed
        return {"status": "error", "reason": f"{type(exc).__name__}: {exc}", "changes": []}


def _fetch_entries(symbol: str | None, limit: int | None) -> dict[str, Any]:
    from showme.engine.services import ledger as L
    from showme.engine.services import tax_lots

    con = tax_lots._db()
    try:
        return _ledger_call(L.list_entries, con, symbol=symbol, limit=limit)
    finally:
        con.close()


def _yfinance_adapter() -> Any:
    try:
        from showme.server import _safe_import
    except Exception:  # noqa: BLE001
        return None
    factory_mod = _safe_import("showme.engine.services.function_factory")
    if factory_mod is None:
        return None
    try:
        factory = factory_mod.get_factory()
    except Exception:  # noqa: BLE001
        return None
    return getattr(getattr(factory, "deps", None), "yfinance", None)


def _day_text(value: Any) -> str | None:
    if value is None:
        return None
    if hasattr(value, "to_pydatetime"):
        value = value.to_pydatetime()
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    try:
        return date.fromisoformat(str(value).strip()[:10]).isoformat()
    except ValueError:
        return None


def rows_from_events(events: Any) -> list[dict[str, Any]]:
    """Normalise a yfinance events block into ``[{"date", "amount"}]`` (positive amounts only)."""
    series = events.get("dividends") if isinstance(events, dict) else None
    out: dict[str, float] = {}
    if isinstance(series, dict):
        pairs = []
        for raw in series.values():
            if isinstance(raw, dict):
                pairs.append((raw.get("date"), raw.get("amount")))
    elif series is not None and hasattr(series, "items"):
        pairs = list(series.items())
    else:
        pairs = []
    for when, amount in pairs:
        day = _day_text(when)
        try:
            number = float(amount)
        except (TypeError, ValueError):
            continue
        if day is None or not math.isfinite(number) or number <= 0:
            continue
        out[day] = number
    return [{"date": day, "amount": out[day]} for day in sorted(out)]


async def fetch_history(symbol: str) -> dict[str, Any]:
    """Dividend history for one symbol from the free yfinance adapter (no key)."""
    from showme.engine.core.base_data_source import DataKind, DataRequest
    from showme.engine.core.instrument import AssetClass, Instrument

    adapter = _yfinance_adapter()
    if adapter is None:
        return {"status": "unavailable", "rows": [], "fetched_at": None,
                "reason": "the yfinance provider is not attached, so no dividend history can be fetched"}
    try:
        events = await asyncio.wait_for(
            adapter.fetch(DataRequest(
                kind=DataKind.EVENTS,
                instrument=Instrument(symbol=symbol, asset_class=AssetClass.EQUITY),
                extra={"timeout": 8.0},
            )),
            timeout=12.0,
        )
    except Exception as exc:  # noqa: BLE001 - the provider failure is reported, never zeroed
        return {"status": "unavailable", "rows": [], "fetched_at": None,
                "reason": f"yfinance dividend history failed ({type(exc).__name__})"}
    return {"status": "live", "rows": rows_from_events(events), "fetched_at": None, "reason": None}


async def fetch_quote(symbol: str) -> float | None:
    """Last price from yfinance for market-value yields; None when unavailable."""
    from showme.engine.core.base_data_source import DataKind, DataRequest
    from showme.engine.core.instrument import AssetClass, Instrument

    adapter = _yfinance_adapter()
    if adapter is None:
        return None
    try:
        quote = await asyncio.wait_for(
            adapter.fetch(DataRequest(
                kind=DataKind.QUOTE,
                instrument=Instrument(symbol=symbol, asset_class=AssetClass.EQUITY),
            )),
            timeout=8.0,
        )
    except Exception:  # noqa: BLE001
        return None
    last = getattr(quote, "last", None)
    try:
        number = float(last)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) and number > 0 else None


async def _income_report() -> dict[str, Any]:
    from showme.engine.services import ledger as L
    from showme.engine.services import tax_lots
    from showme.engine.services.ledger_income import build_income

    con = tax_lots._db()
    try:
        rows = L.load_rows(con)
        try:
            state = L.replay(rows)
        except L.LedgerError as exc:
            raise HTTPException(status_code=409, detail=f"the ledger is inconsistent: {exc.message}") from exc
        manual = L.list_dividends(con, source="manual")
        symbols = sorted({lot["symbol"] for lot in state.lots.values()} | {d["symbol"] for d in manual})
        fetched = await asyncio.gather(*(fetch_history(sym) for sym in symbols))
        now_ts = int(time.time())
        provider: dict[str, dict[str, Any]] = {}
        for sym, live in zip(symbols, fetched):
            if live["status"] == "live":
                L.cache_provider_dividends(con, sym, live["rows"], now_ts)
                provider[sym] = {**live, "fetched_at": now_ts}
                continue
            cached, fetched_at = L.cached_provider_dividends(con, sym)
            if cached:
                provider[sym] = {"status": "cached", "rows": cached, "fetched_at": fetched_at,
                                 "reason": f"{live['reason']}; showing the last saved history"}
            else:
                provider[sym] = live
        held = sorted(s for s in symbols if L.open_quantity(state, s) > 1e-9)
        quote_values = await asyncio.gather(*(fetch_quote(s) for s in held))
        quotes = dict(zip(held, quote_values))
        report = build_income(
            now=datetime.now(timezone.utc), state=state, manual_rows=manual,
            provider=provider, quotes=quotes,
        )
    finally:
        con.close()
    return report


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    @router.get("/api/ledger/transactions")
    def ledger_transactions(symbol: str | None = None, limit: int | None = None) -> dict[str, Any]:
        sym = _symbol(symbol) if symbol else None
        cap = None
        if limit is not None:
            try:
                cap = max(1, min(int(limit), 5000))
            except (TypeError, ValueError):
                raise HTTPException(status_code=400, detail="limit must be a whole number")
        out = _fetch_entries(sym, cap)
        return {"ok": True, **out, "source": "local_tax_lot_ledger", "as_of": datetime.now(timezone.utc).isoformat()}

    @router.post("/api/ledger/transactions")
    def ledger_create(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        from showme.engine.services import ledger as L
        from showme.engine.services import tax_lots

        body = payload or {}
        kind = str(body.get("kind") or "").strip().lower()
        if kind not in _KINDS:
            raise HTTPException(status_code=400, detail="kind must be buy, sell, close or split")
        symbol = _symbol(body.get("symbol"))
        dry_run = _truthy(body.get("dry_run", False))
        con = tax_lots._db()
        try:
            _refuse_unjournaled(con, symbol)
            if kind == "buy":
                result = _ledger_call(
                    L.record_buy, con, symbol=symbol, quantity=body.get("quantity"),
                    price=body.get("price"), ts=_ledger_call(L.parse_trade_date, body.get("date")),
                    account=body.get("account") or "main", notes=body.get("notes") or "",
                    dry_run=dry_run,
                )
                out = _impact_or_rows(result, dry_run)
                out["lot_id"] = result.get("lot_id")
            elif kind == "split":
                result = _ledger_call(
                    L.record_split, con, symbol=symbol, ratio=body.get("ratio"),
                    ts=_ledger_call(L.parse_trade_date, body.get("date")),
                    notes=body.get("notes") or "", dry_run=dry_run,
                )
                out = _impact_or_rows(result, dry_run)
            elif kind == "close":
                result = _ledger_call(
                    L.record_close, con, symbol=symbol, price=body.get("price"),
                    ts=_ledger_call(L.parse_trade_date, body.get("date")),
                    account=body.get("account") or None,
                    method=str(body.get("method") or "FIFO"),
                    notes=body.get("notes") or "", dry_run=dry_run,
                )
                out = _impact_or_rows(result, dry_run)
            else:
                lot_ids = body.get("lot_ids")
                if isinstance(lot_ids, str):
                    lot_ids = [part.strip() for part in lot_ids.split(",") if part.strip()]
                result = _ledger_call(
                    L.record_sell, con, symbol=symbol, quantity=body.get("quantity"),
                    price=body.get("price"), ts=_ledger_call(L.parse_trade_date, body.get("date")),
                    method=str(body.get("method") or "FIFO"),
                    account=body.get("account") or None,
                    lot_ids=list(lot_ids) if lot_ids else None,
                    long_term_days=body.get("long_term_days"),
                    notes=body.get("notes") or "", dry_run=dry_run,
                )
                out = _impact_or_rows(result, dry_run)
                out["consumed"] = result.get("consumed", [])
                out["qty_filled"] = result.get("qty_filled")
                out["qty_short"] = result.get("qty_short")
                out["method"] = result.get("method")
            if not dry_run:
                out["paper_book"] = _project_paper_book(con, [symbol])
        finally:
            con.close()
        out["kind"] = kind
        return out

    @router.put("/api/ledger/transactions/{row_id}")
    def ledger_update(row_id: int, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        from showme.engine.services import ledger as L
        from showme.engine.services import tax_lots

        body = payload or {}
        dry_run = _truthy(body.get("dry_run", False))
        scope = _scope(body.get("scope"))
        changes: dict[str, Any] = {}
        for name, key in (("quantity", "quantity"), ("price", "price"), ("ratio", "ratio"),
                          ("date", "ts"), ("notes", "notes"), ("account", "account")):
            if name in body:
                changes[key] = body[name]
        con = tax_lots._db()
        try:
            row = next((e for e in _ledger_call(L.list_entries, con)["rows"] if e["id"] == row_id), None)
            if row is None:
                raise HTTPException(status_code=404, detail=f"ledger row {row_id} not found")
            if "symbol" in body and str(body.get("symbol") or "").strip().upper() != row["symbol"]:
                raise HTTPException(status_code=400, detail="a ledger row's symbol cannot be changed; delete it and add a new one")
            if "kind" in body and str(body.get("kind") or "").strip().lower() != row["kind"]:
                raise HTTPException(status_code=400, detail="a ledger row's kind cannot be changed; delete it and add a new one")
            _refuse_unjournaled(con, row["symbol"])
            if _is_sale_group(row, scope):
                # A sale spread over several lots is one sale: the ticket edits all its rows.
                result = _ledger_call(L.update_group, con, row["group_id"], changes, dry_run=dry_run)
            else:
                result = _ledger_call(L.update_row, con, row_id, changes, dry_run=dry_run)
            paper = None if dry_run else _project_paper_book(con, [row["symbol"]])
        finally:
            con.close()
        out = {**_impact_or_rows(result, dry_run), "scope": "group" if _is_sale_group(row, scope) else "row"}
        if paper is not None:
            out["paper_book"] = paper
        return out

    @router.delete("/api/ledger/transactions/{row_id}")
    def ledger_delete(row_id: int, dry_run: str | None = None, scope: str | None = None) -> dict[str, Any]:
        from showme.engine.services import ledger as L
        from showme.engine.services import tax_lots

        chosen = _scope(scope)
        con = tax_lots._db()
        try:
            row = next((r for r in L.load_rows(con) if r["id"] == row_id), None)
            if row is None:
                raise HTTPException(status_code=404, detail=f"ledger row {row_id} not found")
            _refuse_unjournaled(con, row["symbol"])
            if _is_sale_group(row, chosen):
                result = _ledger_call(L.delete_group, con, row["group_id"], dry_run=_truthy(dry_run))
            else:
                result = _ledger_call(L.delete_row, con, row_id, dry_run=_truthy(dry_run))
            paper = None if _truthy(dry_run) else _project_paper_book(con, [row["symbol"]])
        finally:
            con.close()
        out = {**_impact_or_rows(result, _truthy(dry_run)), "scope": "group" if _is_sale_group(row, chosen) else "row"}
        if paper is not None:
            out["paper_book"] = paper
        return out

    @router.get("/api/ledger/paper-gap")
    def ledger_paper_gap() -> dict[str, Any]:
        """Paper-book positions the journal does not fully hold (read-only)."""
        from showme.engine.portfolio.state import PortfolioState
        from showme.engine.services import paper_ledger
        from showme.engine.services import tax_lots

        book = PortfolioState()
        book.import_legacy_crypto()
        con = tax_lots._db()
        try:
            rows = _ledger_call(paper_ledger.gap_report, con, book.positions)
        finally:
            con.close()
        return {
            "ok": True, "rows": rows, "total": len(rows), "degraded": bool(book.degraded),
            "degraded_reason": book.degraded_reason or None,
            "source": "paper_book_vs_local_tax_lot_ledger",
            "as_of": datetime.now(timezone.utc).isoformat(),
        }

    @router.post("/api/ledger/paper-sync")
    def ledger_paper_sync(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """Book every paper-only quantity into the journal at its average cost (explicit action)."""
        from showme.engine.portfolio.state import PortfolioState
        from showme.engine.services import paper_ledger
        from showme.engine.services import tax_lots

        body = payload or {}
        dry_run = _truthy(body.get("dry_run", False))
        book = PortfolioState()
        book.import_legacy_crypto()
        if book.degraded and not dry_run:
            raise HTTPException(status_code=503, detail=f"portfolio book is degraded: {book.degraded_reason}")
        con = tax_lots._db()
        try:
            booked = _ledger_call(paper_ledger.import_all, con, book.positions, dry_run=dry_run)
        finally:
            con.close()
        return {"ok": True, "dry_run": dry_run, "imported": booked, "total": len(booked),
                "source": "paper_book_vs_local_tax_lot_ledger"}

    @router.get("/api/ledger/dividends")
    def ledger_dividends(source: str = "manual") -> dict[str, Any]:
        """Dividend rows in the local table. ``manual`` (default) lists the user's rows only;
        ``yfinance`` lists the cached provider history; ``all`` lists both."""
        from showme.engine.services import ledger as L
        from showme.engine.services import tax_lots

        wanted = str(source or "manual").strip().lower()
        if wanted not in ("manual", "yfinance", "all"):
            raise HTTPException(status_code=400, detail="source must be manual, yfinance or all")
        con = tax_lots._db()
        try:
            rows = L.list_dividends(con, source=None if wanted == "all" else wanted)
        finally:
            con.close()
        return {"ok": True, "rows": rows, "total": len(rows), "source": "local_dividends_table",
                "filter": wanted}

    @router.post("/api/ledger/dividends")
    def ledger_record_dividend(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        from showme.engine.services import ledger as L
        from showme.engine.services import tax_lots

        body = payload or {}
        symbol = _symbol(body.get("symbol"))
        con = tax_lots._db()
        try:
            row = _ledger_call(
                L.add_manual_dividend, con, symbol=symbol, ex_date=body.get("ex_date"),
                amount_per_share=body.get("amount_per_share"), shares=body.get("shares"),
                account=body.get("account") or "main", notes=body.get("notes") or "",
            )
        finally:
            con.close()
        return {"ok": True, "row": row, "source": "manual"}

    @router.delete("/api/ledger/dividends/{dividend_id}")
    def ledger_delete_dividend(dividend_id: int) -> dict[str, Any]:
        from showme.engine.services import ledger as L
        from showme.engine.services import tax_lots

        con = tax_lots._db()
        try:
            row = _ledger_call(L.delete_manual_dividend, con, dividend_id)
        finally:
            con.close()
        return {"ok": True, "deleted": row}

    @router.get("/api/ledger/income")
    async def ledger_income() -> dict[str, Any]:
        return await _income_report()

    app.include_router(router)
