"""PAPER service layer: live marks, replication, baskets, broadcast, target position.

Everything here is labelled PAPER when it touches a paper portfolio. Live
accounts are reached only through their :class:`BaseBroker` adapters, and every
live leg must echo the account's typed confirmation (the same label check the
``/api/broker/orders`` route applies). Nothing in this module fabricates a
price: a symbol without a live quote is reported as unpriced and is never filled
at zero or at cost.
"""
from __future__ import annotations

import asyncio
import math
import re
import uuid
from collections.abc import Awaitable, Callable, Iterable
from datetime import date, datetime, time, timezone
from typing import Any

from .base import BaseBroker, BrokerError
from .paper_book import (
    PAPER_LABEL,
    ORDER_TYPES,
    PaperPortfolioBroker,
    create_book,
    edit_book,
    load_book,
)

QuoteFn = Callable[[str], Awaitable[dict[str, Any]]]
# (underlying root, expiry YYYY-MM-DD) -> the option listing, or None when unreadable.
ListingFn = Callable[[str, str], Awaitable[Any]]
QUOTE_TIMEOUT_S = 5.0
# One chain read per underlying and expiry; yfinance chains are slower than quotes.
LISTING_TIMEOUT_S = 12.0
# Offline placeholder quotes (quotes.fallback_quote_snapshot) are never a price.
TEMPLATE_QUOTE_SOURCE = "showme_quote_template"
_TARGET_LOCKS: dict[tuple[str, str], asyncio.Lock] = {}
# OCC option symbol: padded root, YYMMDD, C or P, strike x1000 in eight digits.
_OCC_RE = re.compile(r"^[A-Z]{1,6} *\d{6}[CP]\d{8}$")
_OCC_PARTS_RE = re.compile(r"^([A-Z]{1,6}) *(\d{2})(\d{2})(\d{2})([CP])(\d{8})$")
# Listed US equity options settle after the 16:00 New York close; 21:00 UTC is a fixed stand-in.
_EXPIRY_UTC = time(21, 0)
CONTRACT_MULTIPLIER = 100


def _occ_parts(symbol: str) -> tuple[str, date, bool, float] | None:
    """Underlying root, expiry date, is_call and strike of an OCC symbol, or None."""
    m = _OCC_PARTS_RE.match(symbol)
    if m is None:
        return None
    try:
        expiry = date(2000 + int(m.group(2)), int(m.group(3)), int(m.group(4)))
    except ValueError:
        return None
    return m.group(1), expiry, m.group(5) == "C", int(m.group(6)) / 1000.0


def _norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def model_option_price(
    symbol: str,
    spot: float,
    *,
    vol: float | None,
    rate: float,
    div_yield: float,
    now: datetime,
) -> float | None:
    """Per-contract Black-Scholes-Merton value (per share x 100), or None when uncomputable.

    Same formula as the OSA model. At or after expiry the value is intrinsic.
    """
    parts = _occ_parts(symbol)
    if parts is None or vol is None or not math.isfinite(spot) or spot <= 0:
        return None
    _root, expiry, is_call, strike = parts
    expiry_at = datetime.combine(expiry, _EXPIRY_UTC, tzinfo=timezone.utc)
    years = max((expiry_at - now).total_seconds(), 0.0) / (365.0 * 86400.0)
    if years <= 0:
        per_share = max(spot - strike, 0.0) if is_call else max(strike - spot, 0.0)
    else:
        vol_sqrt = vol * math.sqrt(years)
        d1 = (math.log(spot / strike) + (rate - div_yield + 0.5 * vol * vol) * years) / vol_sqrt
        d2 = d1 - vol_sqrt
        df_r = math.exp(-rate * years)
        df_q = math.exp(-div_yield * years)
        if is_call:
            per_share = spot * df_q * _norm_cdf(d1) - strike * df_r * _norm_cdf(d2)
        else:
            per_share = strike * df_r * _norm_cdf(-d2) - spot * df_q * _norm_cdf(-d1)
    value = round(max(per_share, 0.0) * CONTRACT_MULTIPLIER, 4)
    return value if math.isfinite(value) and value > 0 else None


def _model_input(raw: Any, field: str, lo: float, hi: float) -> float | None:
    if raw in (None, ""):
        return None
    if isinstance(raw, bool):
        raise BrokerError(f"{field} must be numeric")
    try:
        value = float(raw)
    except (TypeError, ValueError) as exc:
        raise BrokerError(f"{field} must be numeric") from exc
    if not math.isfinite(value) or not lo <= value <= hi:
        raise BrokerError(f"{field} must be between {lo:g} and {hi:g}")
    return value


def _now() -> str:
    return datetime.now(tz=timezone.utc).isoformat()


async def last_price(symbol: str, quote_fn: QuoteFn) -> tuple[float | None, str | None, str | None]:
    """Return ``(price, quote_ts, error)``. Price is None whenever error is set."""
    try:
        snap = await asyncio.wait_for(quote_fn(symbol), timeout=QUOTE_TIMEOUT_S)
    except Exception as exc:  # noqa: BLE001 - any quote failure becomes an honest gap
        return None, None, f"live quote unavailable: {exc}"
    if str((snap or {}).get("source") or "") == TEMPLATE_QUOTE_SOURCE:
        return None, None, "live quote unavailable: only an offline template quote exists"
    try:
        price = float((snap or {}).get("last"))
    except (TypeError, ValueError):
        return None, None, "live quote has no last price"
    if not math.isfinite(price) or price <= 0:
        return None, None, "live quote last price is not positive"
    stamp = str((snap or {}).get("fetched_at") or _now())
    return price, stamp, None


def _open_symbols(book_state: dict[str, Any]) -> set[str]:
    syms = set(book_state["positions"].keys())
    for order in book_state["orders"]:
        if order["status"] in ("accepted", "partially_filled"):
            syms.add(order["symbol"])
    return syms


async def mark_portfolio(portfolio_id: str, quote_fn: QuoteFn) -> dict[str, Any]:
    """Mark every held or resting symbol to its live quote and fire crossed orders.

    An OCC option leg that carries model inputs (vol, rate, dividend yield) is
    marked from the OSA model at the underlying's live quote. Those marks are
    labelled ``model`` and never fill resting orders. An option leg with no model
    inputs stays unpriced, because no live option quote exists.
    """
    state = load_book(portfolio_id).state
    symbols = sorted(_open_symbols(state))
    models: dict[str, Any] = state.get("option_models") or {}
    now = datetime.now(tz=timezone.utc)
    marked: dict[str, float] = {}
    unpriced: dict[str, str] = {}
    quotes: dict[str, tuple[float, str]] = {}
    model_marks: dict[str, tuple[float, str]] = {}
    for sym in symbols:
        model = models.get(sym)
        parts = _occ_parts(sym)
        if model and parts is not None:
            root = parts[0]
            spot, spot_stamp, err = await last_price(root, quote_fn)
            if err or spot is None or spot_stamp is None:
                unpriced[sym] = f"model mark needs the live quote of {root}: {err or 'no live price'}"
                continue
            value = model_option_price(
                sym,
                spot,
                vol=model.get("vol"),
                rate=float(model.get("rate") or 0.0),
                div_yield=float(model.get("div_yield") or 0.0),
                now=now,
            )
            if value is None:
                unpriced[sym] = "model mark could not be computed from the stored inputs"
                continue
            model_marks[sym] = (value, spot_stamp)
            marked[sym] = value
            continue
        price, stamp, err = await last_price(sym, quote_fn)
        if err or price is None or stamp is None:
            unpriced[sym] = err or "no live price"
            continue
        quotes[sym] = (price, stamp)
        marked[sym] = price
    fills: list[dict[str, Any]] = []
    with edit_book(portfolio_id) as book:
        for sym, (price, stamp) in quotes.items():
            fills.extend(book.on_price(sym, price, stamp))
        for sym, (value, stamp) in model_marks.items():
            book.mark_model(sym, value, stamp)
        account = book.account()
    return {
        "status": "ok" if not unpriced else "partial",
        "label": PAPER_LABEL,
        "marked": marked,
        "model_marked": sorted(model_marks),
        "unpriced": unpriced,
        "fills": fills,
        "account": account,
        "as_of": _now(),
    }


async def place_paper_order(
    portfolio_id: str,
    quote_fn: QuoteFn,
    **order: Any,
) -> dict[str, Any]:
    """Submit one PAPER order, attaching the live reference price when available."""
    sym = str(order.get("symbol") or "").strip().upper()
    kind = str(order.get("order_type") or "market").strip().lower()
    reference: float | None = None
    stamp: str | None = None
    if sym:
        reference, stamp, _err = await last_price(sym, quote_fn)
    with edit_book(portfolio_id) as book:
        return book.submit(
            **order,
            reference_price=reference if kind in ("market", "limit", "stop", "stop_limit") else None,
            quote_ts=stamp,
        )


async def replicate_into_paper(
    *,
    source: str,
    positions: Iterable[dict[str, Any]],
    new_name: str,
    source_equity: float | None,
    starting_cash: float | None,
    quote_fn: QuoteFn,
    slippage_bps: float = 0.0,
    fee_bps: float = 0.0,
) -> dict[str, Any]:
    """Copy source positions 1:1 into a new PAPER portfolio at the live price.

    ``positions`` is the source's own holdings (symbol, side, quantity), read by
    the caller fail-closed. Cash is topped up to cover the copied notional when
    the given starting cash is short, and the top-up is reported. Symbols without
    a live quote are skipped and listed, never copied at a guessed price.
    """
    rows: list[dict[str, Any]] = []
    priced: list[tuple[dict[str, Any], float, str]] = []
    for pos in positions:
        sym = str(pos.get("symbol") or "").strip().upper()
        side = str(pos.get("side") or "").strip().lower()
        qty = float(pos.get("quantity") or 0.0)
        if not sym or side not in ("buy", "sell") or not math.isfinite(qty) or qty <= 0:
            rows.append({"symbol": sym or None, "status": "skipped", "reason": "invalid source position"})
            continue
        price, stamp, err = await last_price(sym, quote_fn)
        if err or price is None or stamp is None:
            rows.append({"symbol": sym, "status": "skipped", "reason": err or "no live price"})
            continue
        priced.append(({"symbol": sym, "side": side, "quantity": qty}, price, stamp))

    required = sum(p["quantity"] * price for p, price, _ in priced)
    given = float(starting_cash) if starting_cash is not None else float(source_equity or 0.0)
    if given <= 0:
        given = required if required > 0 else 0.0
    if given <= 0:
        raise BrokerError("starting_cash is required when the source equity is unknown")
    # Cover slippage and fees on every copied fill, or the last legs would be
    # refused for cash they were never given room for.
    cushion = (1.0 + float(slippage_bps) / 1e4) * (1.0 + float(fee_bps) / 1e4)
    topup = max(0.0, required * cushion - given)
    book = create_book(
        name=new_name,
        starting_cash=given + topup,
        slippage_bps=slippage_bps,
        fee_bps=fee_bps,
    )
    replicated: list[dict[str, Any]] = []
    for pos, price, stamp in priced:
        try:
            with edit_book(book.id) as live_book:
                order = live_book.submit(
                    symbol=pos["symbol"],
                    side=pos["side"],
                    quantity=pos["quantity"],
                    order_type="market",
                    reference_price=price,
                    quote_ts=stamp,
                    notes=f"replica of {source}",
                )
            replicated.append({
                "symbol": pos["symbol"],
                "source_side": pos["side"],
                "source_quantity": pos["quantity"],
                "paper_quantity": order["filled_quantity"] if order["side"] == "buy" else -order["filled_quantity"],
                "price": order["avg_fill_price"],
                "quote_ts": stamp,
                "status": "replicated" if order["status"] == "filled" else order["status"],
                "label": PAPER_LABEL,
            })
        except BrokerError as exc:
            replicated.append({
                "symbol": pos["symbol"],
                "source_side": pos["side"],
                "source_quantity": pos["quantity"],
                "paper_quantity": 0.0,
                "price": None,
                "quote_ts": stamp,
                "status": "failed",
                "reason": str(exc),
                "label": PAPER_LABEL,
            })
    # Drift is against what the source holds, in source units.
    for row in replicated:
        signed = row["source_quantity"] if row["source_side"] == "buy" else -row["source_quantity"]
        row["source_signed"] = signed
        row["drift_quantity"] = row["paper_quantity"] - signed
    final = load_book(book.id)
    return {
        "status": "ok" if all(r["status"] == "replicated" for r in replicated) and not any(
            r["status"] == "skipped" for r in rows
        ) else "partial",
        "label": PAPER_LABEL,
        "portfolio_id": book.id,
        "portfolio": final.name,
        "starting_cash": given,
        "topup": topup,
        "required_notional": required,
        "rows": replicated,
        "skipped": rows,
        "account": final.account(),
        "as_of": _now(),
    }


# ── baskets and broadcast ──────────────────────────────────────────────────


def _expected_label(broker_name: str) -> str:
    from showme.server_routes.broker import _expected_confirmation_token

    return _expected_confirmation_token(broker_name)


def _is_paper(broker: BaseBroker) -> bool:
    return isinstance(broker, PaperPortfolioBroker) or broker.name == "paper"


def _validate_leg(index: int, leg: Any, basket_id: str, confirmations: dict[str, str]) -> dict[str, Any]:
    from showme.brokers import get_broker
    from showme.brokers.paper_book import _side, _symbol

    if not isinstance(leg, dict):
        raise BrokerError("leg must be an object")
    name = str(leg.get("broker") or "").strip()
    if not name:
        raise BrokerError("leg needs a broker (paper:<id> or a connected account name)")
    symbol = _symbol(leg.get("symbol"))
    side = _side(leg.get("side"))
    try:
        qty = float(leg.get("quantity"))
    except (TypeError, ValueError) as exc:
        raise BrokerError("quantity must be numeric") from exc
    if not math.isfinite(qty) or qty <= 0:
        raise BrokerError("quantity must be a positive finite number")
    kind = str(leg.get("order_type") or "market").strip().lower()
    if kind not in ORDER_TYPES:
        raise BrokerError(f"order_type must be one of {', '.join(ORDER_TYPES)}")
    try:
        broker = get_broker(name)
    except KeyError as exc:
        raise BrokerError(f"unknown account {name}") from exc
    live = not _is_paper(broker)
    model_price: float | None = None
    model_raw = leg.get("model_price")
    if model_raw not in (None, ""):
        # A per-contract model price (OSA premium x 100) for an OCC option leg on
        # a PAPER portfolio. It is labelled model-priced everywhere it appears.
        if live:
            raise BrokerError("model_price is only accepted for PAPER portfolios")
        if not _OCC_RE.match(symbol):
            raise BrokerError("model_price is only accepted for OCC option symbols")
        try:
            model_price = float(model_raw)
        except (TypeError, ValueError) as exc:
            raise BrokerError("model_price must be numeric") from exc
        if not math.isfinite(model_price) or model_price <= 0:
            raise BrokerError("model_price must be a positive finite number")
    model_inputs: dict[str, float | None] = {"vol": None, "rate": None, "div_yield": None}
    if model_price is not None:
        # Inputs that let the position be re-marked from the OSA model later. Blank
        # inputs leave the position unmarked (never a guessed vol).
        model_inputs = {
            "vol": _model_input(leg.get("model_iv"), "model_iv", 0.0001, 5.0),
            "rate": _model_input(leg.get("model_rate"), "model_rate", -0.1, 1.0),
            "div_yield": _model_input(leg.get("model_div_yield"), "model_div_yield", 0.0, 1.0),
        }
    if live:
        # Live venues do not take margin fields here; refuse rather than
        # silently placing a simplified order (same rule as /api/broker/orders).
        leverage_raw = leg.get("leverage")
        margin_raw = str(leg.get("margin_mode") or "cross").strip().lower()
        if (leverage_raw not in (None, "") and float(leverage_raw) != 1.0) or margin_raw != "cross" or bool(
            leg.get("reduce_only", False)
        ):
            raise BrokerError(
                f"leverage, margin_mode and reduce_only are only supported on PAPER portfolios, not {broker.name}"
            )
        expected = _expected_label(broker.name)
        if not expected or confirmations.get(broker.name) != expected:
            raise BrokerError(
                f"typed confirmation missing or wrong for live account {broker.name}; echo its account label"
            )
    return {
        "index": index,
        "broker": broker.name,
        "live": live,
        "symbol": symbol,
        "side": side,
        "quantity": qty,
        "order_type": kind,
        "limit_price": leg.get("limit_price"),
        "stop_price": leg.get("stop_price"),
        "leverage": leg.get("leverage", 1),
        "margin_mode": leg.get("margin_mode", "cross"),
        "reduce_only": bool(leg.get("reduce_only", False)),
        "client_id": str(leg.get("client_id") or f"{basket_id}:{index}"),
        "model_price": model_price,
        "model_inputs": model_inputs if model_price is not None else None,
        "label": PAPER_LABEL if not live else "LIVE",
    }


async def verify_listed_contracts(
    normalized: list[dict[str, Any]],
    listing_fn: ListingFn | None = None,
) -> list[dict[str, Any]]:
    """Refusals for OCC option legs whose contract the chain does not list.

    One chain read per underlying and expiry, shared by every leg of the basket.
    A chain that cannot be read refuses its legs as unverified. Non-option legs
    have no listing to compare and are not checked here.
    """
    from .option_listing import listing_problem, yfinance_listing

    fetch = listing_fn if listing_fn is not None else yfinance_listing
    errors: list[dict[str, Any]] = []
    cache: dict[tuple[str, str], tuple[Any, str]] = {}
    for leg in normalized:
        parts = _occ_parts(leg["symbol"])
        if parts is None:
            continue
        root, expiry_date, is_call, strike = parts
        expiry = expiry_date.isoformat()
        key = (root, expiry)
        if key not in cache:
            try:
                listing = await asyncio.wait_for(fetch(root, expiry), timeout=LISTING_TIMEOUT_S)
                cache[key] = (listing, "")
            except Exception as exc:  # noqa: BLE001 - any chain failure leaves the listing unverified
                cache[key] = (None, str(exc) or type(exc).__name__)
        listing, why = cache[key]
        problem = listing_problem(
            listing, root=root, expiry=expiry, is_call=is_call, strike=strike, unverified_reason=why,
        )
        if problem:
            errors.append({"index": leg["index"], "status": "unlisted", "reason": problem})
    return errors


async def run_basket(
    legs: list[Any],
    *,
    quote_fn: QuoteFn,
    confirmations: dict[str, str],
    dry_run: bool,
    basket_id: str | None = None,
    previous: list[dict[str, Any]] | None = None,
    listing_fn: ListingFn | None = None,
) -> dict[str, Any]:
    """Validate every leg first (all or nothing), then place them in order.

    Every OCC option leg must be listed on its option chain before anything is
    previewed or placed; one unlisted leg refuses the whole basket and names its
    position. Placement is sequential. A failing leg is reported and does not roll back
    the legs already placed, so the caller can retry only the failed ones by
    passing the earlier result rows back as ``previous``. Paper legs dedupe on
    ``client_id``; live legs carry it in their notes but dedupe is the venue's job.
    The ``index`` in every error row is the leg's position in ``legs`` as sent, not
    the position the user entered it; a caller that reorders legs (the OSA pane sends
    sells first) must map it back.
    """
    key = basket_id or uuid.uuid4().hex[:10]
    errors: list[dict[str, Any]] = []
    normalized: list[dict[str, Any]] = []
    for index, leg in enumerate(legs):
        try:
            normalized.append(_validate_leg(index, leg, key, confirmations))
        except (BrokerError, KeyError, ValueError) as exc:
            errors.append({"index": index, "status": "invalid", "reason": str(exc)})
    if not errors:
        errors = await verify_listed_contracts(normalized, listing_fn)
    if errors:
        return {
            "status": "rejected",
            "basket_id": key,
            "label": PAPER_LABEL,
            "placed": 0,
            "legs": [],
            "errors": sorted(errors, key=lambda e: e["index"]),
            "as_of": _now(),
        }

    done = {int(r["index"]) for r in (previous or []) if r.get("status") == "placed"}
    priced: dict[str, tuple[float | None, str | None]] = {}
    rows: list[dict[str, Any]] = []
    for leg in normalized:
        if leg.get("model_price") is not None:
            # Option leg priced from the OSA model: no quote is fetched, and the
            # row says so. The price is never presented as a live quote.
            price: float | None = float(leg["model_price"])
            stamp: str | None = None
            source: str | None = "model"
        else:
            if leg["symbol"] not in priced:
                live_price, live_stamp, _err = await last_price(leg["symbol"], quote_fn)
                priced[leg["symbol"]] = (live_price, live_stamp)
            price, stamp = priced[leg["symbol"]]
            source = "live" if price is not None else None
        notional = leg["quantity"] * price if price is not None else None
        row = {
            "index": leg["index"],
            "broker": leg["broker"],
            "label": leg["label"] if source != "model" else f"{leg['label']} model-priced",
            "symbol": leg["symbol"],
            "side": leg["side"],
            "quantity": leg["quantity"],
            "order_type": leg["order_type"],
            "reference_price": price,
            "price_source": source,
            "quote_ts": stamp,
            "notional": notional,
            "client_id": leg["client_id"],
        }
        if dry_run:
            row["status"] = "preview"
        elif leg["index"] in done:
            row["status"] = "skipped_already_placed"
        else:
            row.update(await _place_leg(leg, price, stamp, quote_fn))
        rows.append(row)
    placed = sum(1 for r in rows if r.get("status") == "placed")
    failed = sum(1 for r in rows if r.get("status") == "failed")
    total_notional = sum(r["notional"] or 0.0 for r in rows if r.get("status") in ("preview", "placed"))
    unpriced = sorted({r["symbol"] for r in rows if r["reference_price"] is None and r["order_type"] == "market"})
    return {
        "status": "preview" if dry_run else ("ok" if failed == 0 else "partial"),
        "basket_id": key,
        "label": PAPER_LABEL if not any(leg["live"] for leg in normalized) else "LIVE+PAPER",
        "placed": placed,
        "failed": failed,
        "total_notional": total_notional,
        "unpriced_symbols": unpriced,
        "model_priced_legs": sum(1 for r in rows if r.get("price_source") == "model"),
        "legs": rows,
        "errors": [],
        "as_of": _now(),
    }


async def _place_leg(
    leg: dict[str, Any],
    price: float | None,
    stamp: str | None,
    quote_fn: QuoteFn,
) -> dict[str, Any]:
    from showme.brokers import get_broker

    try:
        broker = get_broker(leg["broker"])
        if _is_paper(broker):
            name = leg["broker"]
            if name.startswith("paper:"):
                portfolio_id = name.partition(":")[2]
                with edit_book(portfolio_id) as book:
                    existing = next(
                        (o for o in book.state["orders"] if o.get("client_id") == leg["client_id"]),
                        None,
                    )
                    if existing is not None:
                        return {"status": "skipped_duplicate", "order_id": existing["id"]}
                    order = book.submit(
                        symbol=leg["symbol"],
                        side=leg["side"],
                        quantity=leg["quantity"],
                        order_type=leg["order_type"],
                        limit_price=leg["limit_price"],
                        stop_price=leg["stop_price"],
                        leverage=leg["leverage"],
                        margin_mode=leg["margin_mode"],
                        reduce_only=leg["reduce_only"],
                        client_id=leg["client_id"],
                        reference_price=price,
                        quote_ts=stamp,
                    )
                    inputs = leg.get("model_inputs") or {}
                    if leg.get("model_price") is not None and inputs.get("vol") is not None:
                        # Keep the model inputs so the option position can be re-marked later.
                        book.state.setdefault("option_models", {})[leg["symbol"]] = {
                            "vol": inputs["vol"],
                            "rate": inputs.get("rate") or 0.0,
                            "div_yield": inputs.get("div_yield") or 0.0,
                        }
                return {"status": "placed", "order_id": order["id"], "order_status": order["status"]}
        notes = f"client:{leg['client_id']}"
        if _is_paper(broker) and price is not None:
            # Legacy PAPER broker reads its fill price from a "last:" hint.
            notes = f"{notes} last:{price}"
        order = await broker.submit_order(
            symbol=leg["symbol"],
            side=leg["side"],
            quantity=leg["quantity"],
            order_type=leg["order_type"],
            limit_price=leg["limit_price"],
            stop_price=leg["stop_price"],
            notes=notes,
        )
        return {"status": "placed", "order_id": order.id, "order_status": order.status.value}
    except Exception as exc:  # noqa: BLE001 - per-leg failure is reported, not raised
        return {"status": "failed", "reason": str(exc)}


async def broadcast(
    *,
    accounts: list[str],
    order: dict[str, Any],
    quote_fn: QuoteFn,
    confirmations: dict[str, str],
    dry_run: bool,
) -> dict[str, Any]:
    """Send one order spec to every selected account as a basket."""
    if not accounts:
        raise BrokerError("select at least one account to broadcast to")
    basket_id = uuid.uuid4().hex[:10]
    legs = [{**order, "broker": account, "client_id": f"{basket_id}:{account}"} for account in accounts]
    result = await run_basket(
        legs,
        quote_fn=quote_fn,
        confirmations=confirmations,
        dry_run=dry_run,
        basket_id=basket_id,
    )
    result["mode"] = "broadcast"
    return result


# ── target position ────────────────────────────────────────────────────────


async def _signed_position(broker: BaseBroker, symbol: str) -> float:
    rows = await broker.list_positions()
    for row in rows:
        if str(row.symbol).upper() == symbol:
            qty = float(row.quantity)
            return qty if row.side.value == "buy" else -qty
    return 0.0


async def target_position(
    *,
    broker_name: str,
    symbol: str,
    target_qty: float,
    quote_fn: QuoteFn,
    confirmations: dict[str, str],
    submit: bool,
) -> dict[str, Any]:
    """Trade the delta to reach ``target_qty`` (signed; negative is short).

    The position is read fail-closed: if the read fails no order is sent,
    because a failed read must never look like a flat book. Submission takes a
    per-(account, symbol) lock and re-reads the position inside it.
    """
    from showme.brokers import get_broker

    sym = str(symbol or "").strip().upper()
    if not sym:
        raise BrokerError("symbol is required")
    try:
        target = float(target_qty)
    except (TypeError, ValueError) as exc:
        raise BrokerError("target_qty must be numeric") from exc
    if not math.isfinite(target):
        raise BrokerError("target_qty must be finite")
    broker = get_broker(broker_name)
    base: dict[str, Any] = {"broker": broker.name, "symbol": sym, "target_qty": target, "label": "PAPER" if _is_paper(broker) else "LIVE"}
    try:
        current = await _signed_position(broker, sym)
    except Exception as exc:  # noqa: BLE001 - fail closed
        return {**base, "status": "position_unavailable", "reason": str(exc), "order": None, "as_of": _now()}
    delta = target - current
    base.update({"current_qty": current, "delta_qty": delta})
    if abs(delta) < 1e-12:
        return {**base, "status": "at_target", "order": None, "as_of": _now()}
    side = "buy" if delta > 0 else "sell"
    qty = abs(delta)
    base.update({"side": side, "quantity": qty})
    if not submit:
        return {**base, "status": "preview", "order": None, "as_of": _now()}
    if not _is_paper(broker):
        expected = _expected_label(broker.name)
        if not expected or confirmations.get(broker.name) != expected:
            return {**base, "status": "confirmation_required", "order": None, "as_of": _now()}

    lock = _TARGET_LOCKS.setdefault((broker.name, sym), asyncio.Lock())
    async with lock:
        try:
            current = await _signed_position(broker, sym)
        except Exception as exc:  # noqa: BLE001
            return {**base, "status": "position_unavailable", "reason": str(exc), "order": None, "as_of": _now()}
        delta = target - current
        if abs(delta) < 1e-12:
            return {**base, "status": "at_target", "current_qty": current, "delta_qty": 0.0, "order": None, "as_of": _now()}
        side = "buy" if delta > 0 else "sell"
        qty = abs(delta)
        try:
            if _is_paper(broker):
                price, _stamp, err = await last_price(sym, quote_fn)
                if err or price is None:
                    return {**base, "status": "no_price", "reason": err, "order": None, "as_of": _now()}
                if isinstance(broker, PaperPortfolioBroker):
                    order = await broker.submit_order(
                        symbol=sym, side=side, quantity=qty, order_type="market",
                        reference_price=price, notes=f"target {target:g}",
                    )
                else:
                    # Legacy PAPER broker takes its fill price from a "last:" hint.
                    order = await broker.submit_order(
                        symbol=sym, side=side, quantity=qty, order_type="market",
                        notes=f"target {target:g} last:{price}",
                    )
            else:
                order = await broker.submit_order(
                    symbol=sym, side=side, quantity=qty, order_type="market",
                    notes=f"target {target:g}",
                )
        except Exception as exc:  # noqa: BLE001
            return {**base, "status": "failed", "reason": str(exc), "order": None, "as_of": _now()}
    return {
        **base,
        "status": "submitted",
        "current_qty": current,
        "delta_qty": delta,
        "side": side,
        "quantity": qty,
        "order": order.to_dict(),
        "as_of": _now(),
    }


__all__ = [
    "QuoteFn",
    "broadcast",
    "last_price",
    "mark_portfolio",
    "place_paper_order",
    "replicate_into_paper",
    "run_basket",
    "target_position",
]
