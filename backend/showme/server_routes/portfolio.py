"""Portfolio mutation routes (manual position add / close).

Read-only ``/api/state/positions`` lives in ``state.py``.

Add and close write the paper book (``runtime/portfolio.json``, read by PORT and ACCT)
and the tax-lot journal (the ledger behind TXNS and LOTS) in the same request. The
journal is validated first, so a refused ledger write leaves the paper book untouched.
"""
from __future__ import annotations

import math
import re
import time
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException

from . import AppDeps

# Same shape the quote routes accept: equities (AAPL, BRK.B), cash indices
# (^GSPC), FX pairs (EURUSD=X), futures (GC=F), 10Y yield (^TNX), crypto in
# no-slash Binance form (BTCUSDT).
_SYMBOL_RE = re.compile(r"^[A-Z0-9.^=\-]{1,24}$")


def _resolve_asset_class(requested: str, symbol: str) -> Any:
    """Validate a caller-supplied asset class or infer it from the symbol.

    HNT-15: inference now uses the server's full heuristic ladder
    (``default_asset_class_name``: crypto -> FX -> commodity -> index ->
    bond -> equity) instead of the USDT/USDC-only sniff. ``EURUSD=X``,
    ``GC=F`` and ``^GSPC`` used to persist as EQUITY instruments, sending
    later pricing/risk math down the equity path.
    """
    from showme.engine.core.instrument import AssetClass

    if requested:
        try:
            return AssetClass(requested)
        except ValueError:
            return None
    from showme.server import default_asset_class_name

    try:
        return AssetClass(default_asset_class_name(symbol))
    except ValueError:
        return AssetClass.EQUITY


def _ledger_con() -> Any:
    from showme.engine.services import tax_lots

    return tax_lots._db()


def _ledger_ts(raw: Any) -> int:
    """Trade timestamp for a paper add: the optional ``date`` (ISO, not in the future), else now."""
    from showme.engine.services import ledger as L

    if raw in (None, ""):
        return int(time.time())
    return _ledger_step(lambda: L.parse_trade_date(raw))


def _ledger_step(fn: Any) -> Any:
    """Run one journal operation; a LedgerError becomes the HTTP status it carries."""
    from showme.engine.services.ledger import LedgerError

    try:
        return fn()
    except LedgerError as exc:
        raise HTTPException(status_code=exc.status, detail=exc.message) from exc


def _paper_sale(con: Any, position: Any, exit_price: float, reason: str, *, dry_run: bool) -> dict[str, Any]:
    """Sell exactly the paper quantity of ``position`` in the journal (FIFO over its account).

    Journal units beyond the paper quantity (bought in TXNS or LOTS) stay open: a paper
    close must not liquidate lots the paper book never held.
    """
    from showme.engine.services import ledger as L
    from showme.engine.services import paper_ledger

    return L.record_sell(
        con, symbol=position.instrument.symbol.upper(), quantity=float(position.quantity),
        price=exit_price, ts=int(time.time()), method="FIFO", account=position.account or "main",
        kind="close", notes=reason, source=paper_ledger.PAPER_SOURCE, dry_run=dry_run,
    )


def _record_buy(con: Any, symbol: str, quantity: float, avg_cost: float, ts: int,
                account: str, notes: str, *, dry_run: bool) -> dict[str, Any]:
    from showme.engine.services import ledger as L

    return L.record_buy(
        con, symbol=symbol, quantity=quantity, price=avg_cost, ts=ts, account=account,
        notes=notes or "added from the paper book", source="paper", dry_run=dry_run,
    )


LEGACY_NOTE = "imported from legacy bot"


def _legacy_into_journal(con: Any, portfolio: Any) -> list[str]:
    """Book the legacy mirror's paper-only quantities into the journal, then return their symbols.

    The mirror is read in memory (never saved to the book). Each legacy position the journal
    does not hold is booked as a journal buy first, so the projection that follows is the only
    write to the book. Opt-in only (``SHOWME_IMPORT_LEGACY_TBV3``).
    """
    from showme.engine.services import paper_ledger

    symbols: list[str] = []
    for position in list(portfolio.positions):
        if position.notes != LEGACY_NOTE:
            continue
        _ledger_step(lambda: paper_ledger.import_gap(con, position))
        symbols.append(position.instrument.symbol.upper())
    return symbols


def register(app: FastAPI, deps: AppDeps) -> None:
    from showme.server import _truthy_value

    router = APIRouter()

    @router.post("/api/portfolio/positions")
    async def portfolio_add_position(
        payload: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        """Add a manual position to the local portfolio book.

        This is the write half of the ``PORT``/``ACCT`` surfaces: before this
        route only *close* existed, so "attach a paper portfolio state" (the
        Welcome exposure panel's empty-state copy) had no way in. Validation is
        strict — a bad row must never silently corrupt ``runtime/portfolio.json``
        (the book load path treats corruption as degraded and locks saves).
        """
        body = payload or {}
        symbol = str(body.get("symbol") or "").strip().upper()
        if not symbol or not _SYMBOL_RE.match(symbol):
            raise HTTPException(
                status_code=400,
                detail="symbol is required and must match [A-Z0-9.^=-], max 24 chars",
            )
        try:
            quantity = float(body.get("quantity"))
            avg_cost = float(body.get("avg_cost"))
        except Exception:
            raise HTTPException(
                status_code=400, detail="quantity and avg_cost must be numeric"
            )
        if not (math.isfinite(quantity) and math.isfinite(avg_cost)):
            raise HTTPException(
                status_code=400, detail="quantity and avg_cost must be finite numbers"
            )
        if quantity <= 0:
            raise HTTPException(
                status_code=400, detail="quantity must be a positive number"
            )
        if avg_cost < 0:
            raise HTTPException(
                status_code=400, detail="avg_cost must be a non-negative number"
            )
        account = str(body.get("account") or "main").strip() or "main"
        if len(account) > 32:
            raise HTTPException(
                status_code=400, detail="account must be 32 characters or fewer"
            )
        notes = str(body.get("notes") or "").strip()[:280]
        requested_class = str(body.get("asset_class") or "").strip().upper()
        asset_class = _resolve_asset_class(requested_class, symbol)
        if asset_class is None:
            raise HTTPException(
                status_code=400, detail=f"unsupported asset_class: {requested_class}"
            )
        currency = str(body.get("currency") or "").strip().upper()
        try:
            from showme.engine.core.instrument import AssetClass, Instrument
            from showme.engine.portfolio.state import PortfolioPosition, PortfolioState
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(
                status_code=503, detail=f"portfolio state unavailable: {str(exc) or type(exc).__name__}"
            ) from exc
        # The journal is the only write path for the book. The opt-in legacy mirror is read
        # into memory here and booked into the journal before the projection (never saved).
        portfolio = PortfolioState()
        if body.get("import_legacy", True):
            portfolio.import_legacy_crypto(save=False)
        if portfolio.degraded:
            # Writes would be refused by save(); fail loudly instead of
            # returning ok on a position that never persists.
            raise HTTPException(
                status_code=503,
                detail=f"portfolio book is degraded: {portfolio.degraded_reason}",
            )
        if any(p.instrument.symbol.upper() == symbol for p in portfolio.positions):
            raise HTTPException(
                status_code=409,
                detail=f"position already exists: {symbol} (close it before re-adding)",
            )
        if not currency:
            currency = "USDT" if asset_class == AssetClass.CRYPTO else "USD"
        instrument = Instrument(symbol=symbol, asset_class=asset_class, currency=currency)
        position = PortfolioPosition(
            instrument=instrument,
            quantity=quantity,
            avg_cost=avg_cost,
            currency=currency,
            notes=notes,
            account=account,
        )
        booked_ts = _ledger_ts(body.get("date"))
        from showme.server_routes.ledger import _project_paper_book, _refuse_unjournaled

        con = _ledger_con()
        try:
            _refuse_unjournaled(con, symbol)
            # Validate the journal entry first so a refused write leaves the paper book untouched.
            _ledger_step(lambda: _record_buy(con, symbol, quantity, avg_cost, booked_ts, account, notes, dry_run=True))
            legacy_symbols = _legacy_into_journal(con, portfolio)
            booked = _ledger_step(
                lambda: _record_buy(con, symbol, quantity, avg_cost, booked_ts, account, notes, dry_run=False)
            )
            # The journal is the write path: the paper book is projected from it, never written directly.
            paper = _project_paper_book(con, [symbol, *legacy_symbols], defaults={
                "asset_class": asset_class, "currency": currency, "notes": notes,
            })
        finally:
            con.close()
        book = PortfolioState()
        created = next(
            (p for p in book.positions
             if p.instrument.symbol.upper() == symbol and (p.account or "main") == account),
            position,
        )
        return {
            "ok": True,
            "position": created.to_dict(),
            "positions_count": len(book.positions),
            "degraded": bool(book.degraded),
            "degraded_reason": book.degraded_reason or None,
            "ledger": {
                "booked": True,
                "lot_id": booked.get("lot_id"),
                "row_id": (booked.get("added") or [{}])[0].get("id"),
                "source": "local_tax_lot_ledger",
            },
            "paper_book": paper,
        }

    @router.post("/api/portfolio/positions/{symbol}/close")
    async def portfolio_close_position(
        symbol: str, payload: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        body = payload or {}
        try:
            from showme.engine.portfolio.state import PortfolioState
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(
                status_code=503, detail=f"portfolio state unavailable: {str(exc) or type(exc).__name__}"
            ) from exc
        dry_run = _truthy_value(body.get("dry_run", True))
        exit_price = body.get("exit_price")
        try:
            price = float(exit_price) if exit_price not in (None, "") else None
        except Exception:
            raise HTTPException(status_code=400, detail="exit_price must be numeric")
        # F8: float("nan")/float("inf") parse fine but would book realized PnL
        # as NaN and serialize as an invalid JSON token. Require a finite,
        # non-negative price.
        if price is not None and not (math.isfinite(price) and price >= 0):
            raise HTTPException(
                status_code=400, detail="exit_price must be a finite, non-negative number"
            )
        portfolio = PortfolioState()
        if body.get("import_legacy", True):
            portfolio.import_legacy_crypto(save=False)
        reason = str(body.get("reason") or "manual_close")
        preview = portfolio.close_position(symbol, exit_price=price, reason=reason, dry_run=True)
        if preview is None:
            raise HTTPException(status_code=404, detail=f"position not found: {symbol.upper()}")
        position = next(
            p for p in portfolio.positions if p.instrument.symbol.upper() == symbol.upper()
        )
        if not dry_run and portfolio.degraded:
            # The paper close would not persist; do not book the sale in the ledger alone.
            raise HTTPException(
                status_code=503,
                detail=f"portfolio book is degraded: {portfolio.degraded_reason}",
            )
        from showme.engine.services import ledger as L
        from showme.engine.services import paper_ledger

        ledger_info: dict[str, Any]
        legacy_symbols: list[str] = []
        con = _ledger_con()
        try:
            if dry_run:
                gap = _ledger_step(lambda: paper_ledger.missing_quantity(con, position))
                if gap > paper_ledger.EPS:
                    ledger_info = {
                        "status": "needs_import",
                        "import_quantity": gap,
                        "import_price": float(position.avg_cost),
                        "detail": "the paper quantity is not in the ledger yet; it is imported at average cost before the sale is booked",
                    }
                else:
                    try:
                        impact = _paper_sale(con, position, preview["exit_price"], reason, dry_run=True)
                        ledger_info = {"status": "ready", "impact": impact.get("impact")}
                    except L.LedgerError as exc:
                        ledger_info = {"status": "blocked", "reason": exc.message}
            else:
                legacy_symbols = _legacy_into_journal(con, portfolio)
                imported = _ledger_step(lambda: paper_ledger.import_gap(con, position))
                booked = _ledger_step(lambda: _paper_sale(
                    con, position, preview["exit_price"], reason, dry_run=False))
                ledger_info = {
                    "status": "booked",
                    "imported_quantity": imported["quantity"] if imported else 0.0,
                    "sale_rows": [row.get("id") for row in booked.get("added", [])],
                    "realized_pnl_delta": (booked.get("impact") or {}).get("realized_pnl_delta"),
                }
        finally:
            con.close()
        record = dict(preview)
        paper_book: dict[str, Any] | None = None
        if not dry_run:
            # The journal decides what stays open: lots beyond the paper quantity (bought in
            # TXNS or LOTS) are re-projected into the book instead of disappearing with the close.
            # The close record is written by that same projection (no direct book write here).
            from showme.server_routes.ledger import _project_paper_book

            record = {**preview, "dry_run": False}
            con = _ledger_con()
            try:
                paper_book = _project_paper_book(con, sorted({symbol.upper(), *legacy_symbols}), closure=record)
            finally:
                con.close()
            portfolio = PortfolioState()
        return {
            "ok": True,
            "dry_run": dry_run,
            "record": record,
            "ledger": ledger_info,
            "paper_book": paper_book,
            "remaining_positions": len(portfolio.positions),
            "closed_symbols": sorted(portfolio.closed_symbols),
            # F5: surface degraded state so callers know mutations are NOT
            # being persisted while the on-disk book failed to load.
            "degraded": bool(portfolio.degraded),
            "degraded_reason": portfolio.degraded_reason or None,
        }

    app.include_router(router)
