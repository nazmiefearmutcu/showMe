"""PAPR — Paper Trading: persistent PAPER portfolios, live marks, baskets and target orders.

Every number this handler returns comes from a PAPER book or a live quote. A
symbol without a live quote is listed as unpriced and is never valued at zero or
at cost. Live accounts are reached only through their broker adapters, and every
live leg must echo the account's typed confirmation.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from typing import Any

from showme.brokers import get_broker
from showme.brokers.base import BrokerError
from showme.brokers.option_risk import option_order_risk
from showme.brokers.paper_book import (
    PAPER_LABEL,
    create_book,
    delete_book,
    edit_book,
    list_books,
    load_book,
)
from showme.brokers.paper_ops import (
    broadcast,
    mark_portfolio,
    place_paper_order,
    replicate_into_paper,
    run_basket,
    target_position,
)
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument

_PORTFOLIO_ID = re.compile(r"^pf_[0-9a-f]{12}$")


class _Invalid(ValueError):
    """Request-level input problem (returned as invalid_request, never a 500)."""


async def _quote(symbol: str) -> dict[str, Any]:
    from showme import quotes

    return await quotes.fetch_quote_snapshot(symbol)


def _now() -> str:
    return datetime.now(tz=timezone.utc).isoformat()


def _json_param(value: Any, default: Any) -> Any:
    if value is None or value == "":
        return default
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError as exc:
            raise _Invalid("expected a JSON value") from exc
    return value


def _as_list(value: Any) -> list[Any]:
    parsed = _json_param(value, [])
    if isinstance(parsed, str):
        return [item.strip() for item in parsed.split(",") if item.strip()]
    if not isinstance(parsed, list):
        raise _Invalid("expected a JSON array")
    return parsed


def _as_dict(value: Any) -> dict[str, str]:
    parsed = _json_param(value, {})
    if not isinstance(parsed, dict):
        raise _Invalid("confirmations must be a JSON object of {account: label}")
    return {str(k): str(v) for k, v in parsed.items()}


def _number(value: Any, field: str, default: float | None = None) -> float | None:
    if value is None or value == "":
        return default
    try:
        return float(value)
    except (TypeError, ValueError) as exc:
        raise _Invalid(f"{field} must be numeric") from exc


def _flag(value: Any) -> bool:
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "on")
    return bool(value)


def _resolve_portfolio(ref: Any) -> str:
    text = str(ref or "").strip()
    if not text:
        raise _Invalid("portfolio is required")
    if _PORTFOLIO_ID.match(text):
        load_book(text)
        return text
    matches = [r for r in list_books() if str(r["name"]).lower() == text.lower()]
    if len(matches) != 1:
        raise KeyError(f"no PAPER portfolio named {text}")
    return str(matches[0]["portfolio_id"])


def _result(data: dict[str, Any], *, warnings: list[str] | None = None) -> FunctionResult:
    data.setdefault("label", PAPER_LABEL)
    data.setdefault("as_of", _now())
    return FunctionResult(
        code="PAPR",
        instrument=None,
        data=data,
        sources=["paper_book", "live_quotes"],
        # Simulated PAPER book: the chrome shows PAPER, never a live venue.
        metadata={"label": PAPER_LABEL, "status": data.get("status"), "data_mode": "paper", "live": False},
        warnings=list(warnings or []),
    )


@FunctionRegistry.register
class PAPRFunction(BaseFunction):
    code = "PAPR"
    name = "Paper Trading"
    asset_classes = (AssetClass.EQUITY, AssetClass.ETF, AssetClass.CRYPTO)
    category = "trade"
    description = (
        "PAPER portfolios: persistent fills with slippage and fees, live marks, limit and stop fills, "
        "crypto leverage with liquidation estimates, replication, baskets, broadcast and target-position orders."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        # /api/fn binds a `symbol` field into the Instrument and drops it from the
        # params, so an order placed from the pane arrives with the symbol there.
        if instrument is not None and not params.get("symbol"):
            params["symbol"] = instrument.symbol
        action = str(params.get("action") or "overview").strip().lower()
        handler = _ACTIONS.get(action)
        if handler is None:
            return _result({
                "status": "invalid_request",
                "action": action,
                "reason": f"unknown action; use one of {', '.join(sorted(_ACTIONS))}",
            })
        try:
            return await handler(params)
        except (_Invalid, BrokerError) as exc:
            return _result({"status": "invalid_request", "action": action, "reason": str(exc)})
        except KeyError as exc:
            return _result({"status": "not_found", "action": action, "reason": str(exc.args[0])})


# ── actions ────────────────────────────────────────────────────────────────


async def _overview(params: dict[str, Any]) -> FunctionResult:
    portfolios = list_books()
    data: dict[str, Any] = {"status": "ok" if portfolios else "empty", "action": "overview", "portfolios": portfolios}
    if not portfolios:
        data["next_actions"] = ["Create a PAPER portfolio to start simulated trading."]
        return _result(data)
    if not str(params.get("portfolio") or "").strip():
        data["status"] = "select_portfolio"
        return _result(data)
    pid = _resolve_portfolio(params.get("portfolio"))
    marks = await mark_portfolio(pid, _quote)
    book = load_book(pid)
    data.update({
        "portfolio_id": pid,
        "account": marks["account"],
        "positions": book.positions_view(),
        "orders": book.orders_view(status=str(params.get("order_status") or "all")),
        "fills": book.fills_view(),
        "marks": marks["marked"],
        "model_marked": marks["model_marked"],
        "unpriced": marks["unpriced"],
        "new_fills": marks["fills"],
    })
    warnings = [f"PAPER: no live price for {sym}; its mark and P&L are not updated ({why})"
                for sym, why in marks["unpriced"].items()]
    return _result(data, warnings=warnings)


async def _create(params: dict[str, Any]) -> FunctionResult:
    book = create_book(
        name=str(params.get("name") or ""),
        # ``_number`` supplies the defaults; a typed 0 must reach validation
        # (0 cash is refused) instead of being replaced by the default.
        starting_cash=_number(params.get("starting_cash"), "starting_cash", 100_000.0),
        slippage_bps=_number(params.get("slippage_bps"), "slippage_bps", 0.0),
        fee_bps=_number(params.get("fee_bps"), "fee_bps", 0.0),
    )
    return _result({"status": "created", "action": "create", "portfolio_id": book.id, "account": book.account()})


async def _top_up(params: dict[str, Any]) -> FunctionResult:
    pid = _resolve_portfolio(params.get("portfolio"))
    amount = _number(params.get("amount"), "amount")
    if amount is None:
        raise _Invalid("amount is required")
    with edit_book(pid) as book:
        added = book.top_up(amount)
        account = book.account()
    return _result({"status": "ok", "action": "top_up", "portfolio_id": pid, "added": added, "account": account})


async def _reset(params: dict[str, Any]) -> FunctionResult:
    pid = _resolve_portfolio(params.get("portfolio"))
    with edit_book(pid) as book:
        book.reset()
        account = book.account()
    return _result({"status": "ok", "action": "reset", "portfolio_id": pid, "account": account})


async def _delete(params: dict[str, Any]) -> FunctionResult:
    pid = _resolve_portfolio(params.get("portfolio"))
    name = load_book(pid).name
    if str(params.get("confirm") or "").strip() != name:
        return _result({
            "status": "confirmation_required",
            "action": "delete",
            "portfolio_id": pid,
            "reason": f"type the portfolio name '{name}' in confirm to delete it; this cannot be undone",
        })
    delete_book(pid)
    return _result({"status": "deleted", "action": "delete", "portfolio_id": pid})


async def _order(params: dict[str, Any]) -> FunctionResult:
    pid = _resolve_portfolio(params.get("portfolio"))
    fields = {
        "symbol": params.get("symbol"),
        "side": params.get("side"),
        "quantity": _number(params.get("quantity"), "quantity"),
        "order_type": params.get("order_type") or "market",
        "limit_price": _number(params.get("limit_price"), "limit_price"),
        "stop_price": _number(params.get("stop_price"), "stop_price"),
        "leverage": _number(params.get("leverage"), "leverage", 1.0),
        "margin_mode": params.get("margin_mode") or "cross",
        "reduce_only": _flag(params.get("reduce_only")),
        "time_in_force": params.get("time_in_force") or "day",
        "client_id": params.get("client_id") or None,
    }
    if fields["quantity"] is None:
        raise _Invalid("quantity is required")
    order = await place_paper_order(pid, _quote, **fields)
    return _result({"status": "ok", "action": "order", "portfolio_id": pid, "order": order})


async def _cancel(params: dict[str, Any]) -> FunctionResult:
    pid = _resolve_portfolio(params.get("portfolio"))
    order_id = str(params.get("order_id") or "").strip()
    if not order_id:
        raise _Invalid("order_id is required")
    with edit_book(pid) as book:
        ok = book.cancel(order_id)
    return _result({
        "status": "cancelled" if ok else "not_cancellable",
        "action": "cancel",
        "portfolio_id": pid,
        "order_id": order_id,
    })


async def _replicate(params: dict[str, Any]) -> FunctionResult:
    source = str(params.get("source") or params.get("broker") or "").strip()
    if not source:
        raise _Invalid("source (a live or paper account name) is required")
    new_name = str(params.get("new_name") or params.get("name") or "").strip()
    if not new_name:
        raise _Invalid("new_name is required")
    src = get_broker(source)
    try:
        positions = await src.list_positions()
    except Exception as exc:  # noqa: BLE001 - fail closed: no copy from an unreadable source
        return _result({"status": "source_unavailable", "action": "replicate", "reason": str(exc)})
    try:
        source_equity = float((await src.account()).get("equity"))
    except Exception:  # noqa: BLE001 - equity is optional when starting_cash is given
        source_equity = None
    rows = [{"symbol": p.symbol, "side": p.side.value, "quantity": p.quantity} for p in positions]
    result = await replicate_into_paper(
        source=src.name,
        positions=rows,
        new_name=new_name,
        source_equity=source_equity,
        starting_cash=_number(params.get("starting_cash"), "starting_cash"),
        quote_fn=_quote,
        slippage_bps=_number(params.get("slippage_bps"), "slippage_bps", 0.0) or 0.0,
        fee_bps=_number(params.get("fee_bps"), "fee_bps", 0.0) or 0.0,
    )
    result.update({"action": "replicate", "source": src.name})
    return _result(result)


async def _basket(params: dict[str, Any]) -> FunctionResult:
    legs = _as_list(params.get("legs"))
    if not legs:
        raise _Invalid("legs must be a non-empty JSON array")
    dry = str(params.get("action") or "").endswith("_preview")
    previous = _as_list(params.get("previous"))
    result = await run_basket(
        legs,
        quote_fn=_quote,
        confirmations=_as_dict(params.get("confirmations")),
        dry_run=dry,
        previous=previous or None,
    )
    result["action"] = "basket_preview" if dry else "basket_submit"
    return _result(result)


async def _broadcast(params: dict[str, Any]) -> FunctionResult:
    accounts = [str(a).strip() for a in _as_list(params.get("accounts")) if str(a).strip()]
    order = {
        "symbol": params.get("symbol"),
        "side": params.get("side"),
        "quantity": _number(params.get("quantity"), "quantity"),
        "order_type": params.get("order_type") or "market",
        "limit_price": _number(params.get("limit_price"), "limit_price"),
        "stop_price": _number(params.get("stop_price"), "stop_price"),
        "leverage": _number(params.get("leverage"), "leverage", 1.0),
        "margin_mode": params.get("margin_mode") or "cross",
        "reduce_only": _flag(params.get("reduce_only")),
        "time_in_force": params.get("time_in_force") or "day",
    }
    if order["quantity"] is None:
        raise _Invalid("quantity is required")
    dry = str(params.get("action") or "").endswith("_preview")
    result = await broadcast(
        accounts=accounts,
        order=order,
        quote_fn=_quote,
        confirmations=_as_dict(params.get("confirmations")),
        dry_run=dry,
    )
    result["action"] = "broadcast_preview" if dry else "broadcast_submit"
    return _result(result)


async def _target(params: dict[str, Any]) -> FunctionResult:
    broker_name = str(params.get("broker") or "").strip()
    if not broker_name:
        raise _Invalid("broker is required")
    target = _number(params.get("target_qty"), "target_qty")
    if target is None:
        raise _Invalid("target_qty is required")
    submit = str(params.get("action") or "") == "target_submit"
    result = await target_position(
        broker_name=broker_name,
        symbol=str(params.get("symbol") or ""),
        target_qty=target,
        quote_fn=_quote,
        confirmations=_as_dict(params.get("confirmations")),
        submit=submit,
    )
    result["action"] = "target_submit" if submit else "target_preview"
    return _result(result)


async def _option_risk(params: dict[str, Any]) -> FunctionResult:
    """Pre-trade risk for one option order: what it closes, what it opens and the margin estimate.

    Reads only the PAPER book's own holdings (no order is placed, nothing is recorded).
    ``held`` is read from the contract's position and the underlier's long shares, so a
    sell that closes a long is not over-stated as a naked short.
    """
    pid = _resolve_portfolio(params.get("portfolio"))
    symbol = str(params.get("symbol") or "").strip().upper()
    if not symbol:
        raise _Invalid("symbol is required")
    side = str(params.get("side") or "").strip().lower()
    if side not in ("buy", "sell"):
        raise _Invalid("side must be buy or sell")
    quantity = _number(params.get("quantity"), "quantity")
    if quantity is None or quantity <= 0:
        raise _Invalid("quantity must be positive")
    option_type = str(params.get("option_type") or "").strip().upper()
    if option_type not in ("CALL", "PUT"):
        raise _Invalid("option_type must be CALL or PUT")
    underlier = str(params.get("underlier") or "").strip().upper()
    shares_per_contract = int(_number(params.get("lot_size"), "lot_size", 100.0) or 100)
    book = load_book(pid)
    held = _signed_units(book, symbol)
    under_units = _signed_units(book, underlier) if underlier else 0.0
    # Shares already promised to short calls on this underlier cannot cover a second call.
    committed = _committed_call_units(book, underlier) if underlier else 0.0
    available = max(under_units - committed, 0.0)
    risk = option_order_risk(
        side=side,
        quantity=quantity,
        option_type=option_type,
        strike=_number(params.get("strike"), "strike"),
        spot=_number(params.get("spot"), "spot"),
        premium=_number(params.get("premium"), "premium"),
        held_units=held,
        underlier_units=available,
        underlier=underlier,
        shares_per_contract=shares_per_contract,
    )
    risk["shares_held_units"] = under_units
    risk["shares_committed_units"] = committed
    return _result({
        "status": "ok",
        "action": "option_risk",
        "portfolio_id": pid,
        "symbol": symbol,
        "risk": risk,
    })


_LISTED_OPTION = re.compile(r"^(.+)(\d{6})([CP])(\d{8})$")


def _signed_units(book: Any, symbol: str) -> float:
    """Signed units the book holds in one symbol: long positive, short negative, 0 when none."""
    total = 0.0
    for pos in book.state["positions"].values():
        if str(pos.get("symbol", "")).upper() != symbol:
            continue
        units = float(pos["quantity"])
        # A PAPER position is stored with the side that opened it: "buy" is long, "sell" is short.
        total += units if str(pos.get("side", "")).lower() == "buy" else -units
    return total


def _committed_call_units(book: Any, underlier: str) -> float:
    """Units the book has sold short as calls on one underlier, summed over every such contract.

    Each short call unit needs one share of cover, so this is the share count already spoken
    for. The contract symbol carries the underlier, the C or P and the strike, so the book's
    own position symbols are read without any extra stored field.
    """
    total = 0.0
    for pos in book.state["positions"].values():
        match = _LISTED_OPTION.match(str(pos.get("symbol", "")).upper())
        if match is None or match.group(1) != underlier or match.group(3) != "C":
            continue
        if str(pos.get("side", "")).lower() == "sell":
            total += float(pos["quantity"])
    return total


_ACTIONS: dict[str, Any] = {
    "overview": _overview,
    "option_risk": _option_risk,
    "create": _create,
    "top_up": _top_up,
    "reset": _reset,
    "delete": _delete,
    "order": _order,
    "cancel": _cancel,
    "replicate": _replicate,
    "basket_preview": _basket,
    "basket_submit": _basket,
    "broadcast_preview": _broadcast,
    "broadcast_submit": _broadcast,
    "target_preview": _target,
    "target_submit": _target,
}

__all__ = ["PAPRFunction"]
