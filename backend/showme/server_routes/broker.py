"""Broker routes: account info, positions, orders, cancel."""
from __future__ import annotations

import asyncio
import logging
import math
from functools import lru_cache
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException
from fastapi.responses import JSONResponse

from showme.trading_safety.gate import RiskRejected
from showme.trading_safety.guard import OrderQueued, guarded_submit, normalize_origin
from showme.trading_safety.store import SafetyStoreCorrupt
from showme.trading_safety.limits import load_limits

from . import AppDeps
from . import broker_safety
from ._models import OrderRequest
from pydantic import BaseModel, ConfigDict, Field


class OrderPreviewRequest(BaseModel):
    """Body for POST /api/broker/order-preview. Read-only: nothing is placed."""

    model_config = ConfigDict(extra="ignore")

    broker: str | None = None
    symbol: str = Field(min_length=1, max_length=24)
    side: str = "buy"
    quantity: float = Field(gt=0)
    order_type: str = "market"
    limit_price: float | None = Field(default=None, gt=0)
    product_type: str = "delivery"

LOG = logging.getLogger("showme.server.broker")


def _limits_need_price() -> bool:
    """True when a notional limit needs a reference price for market orders.
    Unreadable settings count as needing one, so the gate fails closed."""
    try:
        return load_limits().needs_reference_price()
    except SafetyStoreCorrupt:
        return True


def _expected_confirmation_token(broker_name: str | None) -> str:
    """Return the typed-confirmation string the server expects.

    For ``paper`` (and any short, non-dynamic broker name) the broker
    name itself is the identity — the UI already prints it as the
    expected label in the confirmation modal. For credential-backed
    brokers (registered as ``{exchange_id}:{credential_id}``) we look
    up the credential record and use its ``account_label``.

    Returns ``""`` if the broker can't be resolved or the credential
    has been removed; the route then rejects with 400 so the caller
    cannot submit an ambiguous order.

    SEC-5: this value is non-secret metadata (the credential index and
    account labels are returned to the UI), so echoing it is a TYPO
    GUARD against mis-targeted or fat-fingered live actions. It is NOT
    an authorization control: any client able to read the labels can
    echo them. Real authorization for live actions needs a per-request
    token issued by the app, which this check does not provide.
    """
    if not broker_name:
        # ``None`` → caller wants the env default. Resolve through
        # ``get_broker`` so we still validate against the real name.
        try:
            from showme.brokers import get_broker
            broker_name = get_broker(None).name
        except Exception as exc:  # noqa: BLE001
            LOG.debug("default broker lookup failed: %s", exc)
            return ""
    if ":" not in broker_name:
        # ``paper``, ``alpaca``, etc. — single-token identity.
        return broker_name
    if broker_name.startswith("paper:"):
        # Persistent PAPER portfolio: its label is the portfolio name.
        from showme.brokers.paper_book import load_book

        try:
            return load_book(broker_name.partition(":")[2]).name
        except Exception as exc:  # noqa: BLE001
            LOG.debug("paper portfolio label lookup failed for %s: %s", broker_name, exc)
            return ""
    # Dynamic credential broker. Format: ``{exchange_id}:{credential_id}``.
    try:
        _, credential_id = broker_name.split(":", 1)
        from showme.brokers import CredentialStore
        store = CredentialStore.fresh()
        rec, _ = store.get(credential_id)
        return rec.account_label or ""
    except Exception as exc:  # noqa: BLE001
        LOG.debug("credential label lookup failed for %s: %s", broker_name, exc)
        return ""


def _provided_confirmation(body: dict[str, Any]) -> str:
    """Typed confirmation echoed by the client (same field rules as
    ``OrderRequest.resolved_confirmation``: ``confirmation_token`` wins, the
    legacy ``confirm_account_label`` alias is accepted)."""
    raw = body.get("confirmation_token") or body.get("confirm_account_label") or ""
    return str(raw).strip()


def _require_typed_confirmation(broker: Any, provided: str) -> None:
    """Reject a live-capable broker action unless the client echoed the
    account label. Shared by order submit and position close (SEC-4).

    This is a typo guard, not authorization (see SEC-5 on
    ``_expected_confirmation_token``). The only access control on these
    routes is the sidecar auth token, and it applies only when
    ``SHOWME_AUTH_TOKEN`` is set; with it unset the routes are open."""
    expected = _expected_confirmation_token(broker.name)
    if not expected:
        raise HTTPException(
            status_code=400,
            detail=(
                "confirmation_token required: no active account label "
                "could be resolved for broker "
                f"'{broker.name}'. Reconnect the credential and retry."
            ),
        )
    if not provided:
        raise HTTPException(
            status_code=400,
            detail=(
                "confirmation_token required: client must echo the "
                "account label as the typed confirmation "
                f"(expected '{expected}')."
            ),
        )
    if provided != expected:
        raise HTTPException(
            status_code=400,
            detail=(
                "confirmation_token mismatch: typed label does not "
                "match the active account."
            ),
        )


def _is_paper_broker(broker: Any) -> bool:
    """PAPER books (single and portfolio) take every product type and are not venue-gated."""
    from showme.brokers.paper import PaperBroker

    name = str(getattr(broker, "name", "") or "")
    return isinstance(broker, PaperBroker) or name == "paper" or name.startswith("paper:")


def _venue_product_types(broker: Any) -> tuple[str, ...]:
    """Product types a broker places. PAPER and Alpaca return the full set: Alpaca's
    real offer depends on the account (see ``supported_product_types``)."""
    from showme.brokers.alpaca import AlpacaPaperBroker
    from showme.brokers.equity_order import PRODUCT_TYPES

    if _is_paper_broker(broker) or isinstance(broker, AlpacaPaperBroker):
        return PRODUCT_TYPES
    declared = getattr(broker, "PRODUCT_TYPES", ("delivery",))
    return tuple(str(item) for item in declared) or ("delivery",)


@lru_cache(maxsize=1)
def _catalog_asset_classes() -> dict[str, tuple[str, ...]]:
    """Exchange id -> asset classes from the bundled catalog (empty when it cannot load)."""
    from showme.brokers.catalog.loader import load_catalog
    from showme.brokers.factory import _default_catalog_path

    try:
        catalog = load_catalog(_default_catalog_path())
    except Exception:  # noqa: BLE001 - no catalog means no asset-class metadata, not a guess
        return {}
    return {entry.id: tuple(entry.asset_classes) for entry in catalog.entries}


def _all_product_types() -> tuple[str, ...]:
    from showme.brokers.equity_order import PRODUCT_TYPES

    return PRODUCT_TYPES


def _asset_classes_for(broker: Any) -> tuple[str, ...]:
    """Asset classes the catalog lists for this venue (empty when the venue is not catalogued)."""
    return _catalog_asset_classes().get(str(getattr(broker, "name", "") or ""), ())


async def _enforce_venue_lot_size(
    broker: Any, symbol: str, quantity: float, reason_out: dict[str, str] | None = None,
) -> bool:
    """Lot-size rule for a non-Alpaca venue. Fails closed when the venue has an instrument
    record that cannot be read. Returns True when the increment was checked, False when the
    venue publishes no increment for the symbol (nothing to check against, not a pass claim).
    """
    from showme.brokers.base import NotSupported
    from showme.brokers.equity_order import lot_size_error

    fetch = getattr(broker, "instrument_meta", None)
    if fetch is None:
        return False
    try:
        meta = await fetch(symbol)
    except NotSupported as exc:
        if reason_out is not None:
            reason_out["lot_size_reason"] = str(exc)
        return False
    except ValueError as exc:
        # A symbol the venue cannot address (for example a bad Dhan security id) is the caller's error.
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:  # noqa: BLE001 - an unverified lot size is a refusal, not a pass
        raise HTTPException(
            status_code=503,
            detail=f"instrument record unavailable; lot size cannot be verified: {exc}",
        ) from exc
    lot = meta.get("lot_size")
    minimum = meta.get("min_order_size")
    reason = lot_size_error(quantity, lot, minimum)
    if reason:
        raise HTTPException(status_code=400, detail=reason)
    # Only a record that actually publishes an increment counts as checked; an empty record
    # passes the quantity through unchecked, and the caller must report that, not "verified".
    return bool((lot is not None and lot > 0) or (minimum is not None and minimum > 0))


async def _equity_order_gate(
    broker: Any,
    symbol: str,
    quantity: float,
    raw_product_type: str | None,
    lot_check: dict[str, str] | None = None,
) -> str:
    """Product-type and lot-size gate for equity submits. Fails closed.

    Returns the normalised product type. Every venue gets the format check;
    only Alpaca accounts also get the offered-by-account check, because only the
    Alpaca adapter reads a margin multiplier. Every non-Alpaca venue that publishes
    an instrument record gets the lot-size rule too. Paper portfolios are unaffected
    by the lot rule.

    When ``lot_check`` is given, it receives ``lot_size_check``: ``verified`` (the
    quantity was checked against the venue's increment), ``not_published`` (the venue
    publishes no increment for the symbol, so nothing was checked) or
    ``not_applicable`` (paper books). The submit response reports it so the caller
    never reads an unchecked quantity as a checked one.
    """
    from showme.brokers.alpaca import AlpacaPaperBroker
    from showme.brokers.equity_order import (
        lot_size_error,
        normalise_product_type,
        supported_product_types,
    )

    try:
        product_type = normalise_product_type(raw_product_type)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if _is_paper_broker(broker):
        if lot_check is not None:
            lot_check["lot_size_check"] = "not_applicable"
        return product_type
    if not isinstance(broker, AlpacaPaperBroker):
        # Every other venue: the adapter must place this product type, or the order
        # would go out under a label the venue does not use.
        offered_here = _venue_product_types(broker)
        if product_type not in offered_here:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"product type '{product_type}' is not placed by {broker.name}; "
                    f"this venue places: {', '.join(offered_here)}"
                ),
            )
        # The lot rule runs on every venue that publishes an instrument record, not only Alpaca.
        reason: dict[str, str] = {}
        checked = await _enforce_venue_lot_size(broker, symbol, quantity, reason)
        if lot_check is not None:
            lot_check["lot_size_check"] = "verified" if checked else "not_published"
            if not checked and reason.get("lot_size_reason"):
                lot_check["lot_size_reason"] = reason["lot_size_reason"]
        return product_type
    account: dict[str, Any] | None = None
    try:
        account = await broker.account()
    except Exception:  # noqa: BLE001 - delivery needs no margin record; others are refused below
        account = None
    offered = supported_product_types(account)["supported"]
    if product_type not in offered:
        raise HTTPException(
            status_code=400,
            detail=f"product type '{product_type}' is not offered by this account",
        )
    try:
        meta = await broker.instrument_meta(symbol)
    except Exception as exc:  # noqa: BLE001 - an unverified lot size is a refusal, not a pass
        raise HTTPException(
            status_code=503,
            detail=f"instrument record unavailable; lot size cannot be verified: {exc}",
        ) from exc
    reason = lot_size_error(quantity, meta.get("lot_size"), meta.get("min_order_size"))
    if reason:
        raise HTTPException(status_code=400, detail=reason)
    if lot_check is not None:
        lot_check["lot_size_check"] = "verified"
    return product_type


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    async def _paper_market_hint(symbol: str) -> float | None:
        """E2: resolve a live ``last`` price for a paper market order.

        W3 made the paper broker reject market orders without a resolvable
        fill price (``last:`` hint / limit_price) instead of filling at 0.
        To keep that from regressing the UI's paper flow, the route fetches
        a real quote and appends a ``last: <price>`` hint to the notes.
        Returns None when no honest price is available — the order then
        fails with the broker's own 400 rather than a fabricated price.
        """
        from showme.quotes import fetch_quote_snapshot

        try:
            snapshot = await asyncio.wait_for(
                fetch_quote_snapshot(symbol), timeout=5.0
            )
        except Exception as exc:  # noqa: BLE001 — no quote, no hint
            LOG.debug("paper hint quote fetch failed for %s: %s", symbol, exc)
            return None
        if str((snapshot or {}).get("source") or "") == "showme_quote_template":
            return None  # an offline placeholder is never a fill price
        try:
            price = float((snapshot or {}).get("last"))
        except (TypeError, ValueError):
            return None
        if not math.isfinite(price) or price <= 0:
            return None
        return price

    @router.get("/api/broker/info")
    async def broker_info(name: str | None = None) -> dict[str, Any]:
        from showme.brokers import get_broker, list_brokers
        try:
            broker = get_broker(name)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        try:
            account = await broker.account()
        except Exception as exc:  # noqa: BLE001
            account = {"error": str(exc)}
        return {
            "broker": broker.name,
            "registered": list_brokers(),
            "account": account,
        }

    @router.get("/api/broker/positions")
    async def broker_positions(name: str | None = None) -> dict[str, Any]:
        from showme.brokers import get_broker
        try:
            broker = get_broker(name)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        try:
            rows = await broker.list_positions()
            return {"broker": broker.name, "rows": [r.to_dict() for r in rows]}
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @router.post("/api/broker/positions/{symbol}/close")
    async def broker_close_position(
        symbol: str,
        payload: dict[str, Any] | None = None,
        name: str | None = None,
    ) -> dict[str, Any]:
        from showme.brokers import get_broker
        body = payload or {}
        try:
            broker = get_broker(
                str(body.get("broker") or name) if (body.get("broker") or name) else None
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        # SEC-4: a close submits a live exit order (quantity omitted closes the
        # whole position), so it needs the same typed-account-label gate as
        # POST /api/broker/orders before the broker is asked to act.
        _require_typed_confirmation(broker, _provided_confirmation(body))
        qty = body.get("quantity")
        try:
            quantity = float(qty) if qty not in (None, "") else None
        except (TypeError, ValueError) as exc:
            raise HTTPException(status_code=400, detail="quantity must be numeric") from exc
        try:
            order = await broker.close_position(symbol, quantity=quantity)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"broker": broker.name, "order": order.to_dict()}

    @router.get("/api/broker/orders")
    async def broker_orders(
        name: str | None = None,
        status: str = "open",
        limit: int = 100,
    ) -> dict[str, Any]:
        from showme.brokers import get_broker
        try:
            broker = get_broker(name)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        try:
            rows = await broker.list_orders(status=status, limit=limit)
            from showme.brokers.order_meta import enrich_rows

            return {
                "broker": broker.name,
                "rows": enrich_rows(broker.name, [r.to_dict() for r in rows]),
            }
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    @router.get("/api/broker/product-types")
    async def broker_product_types(name: str | None = None) -> dict[str, Any]:
        """Equity product types this venue places, read from the adapter's own declaration.

        Alpaca's real offer depends on its account; the order preview gives that answer.
        """
        from showme.brokers import get_broker
        from showme.brokers.alpaca import AlpacaPaperBroker

        try:
            broker = get_broker(name)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        if isinstance(broker, AlpacaPaperBroker):
            source = "Alpaca offers product types by account; see the order preview"
        elif _is_paper_broker(broker):
            source = "PAPER book: every product type is simulated"
        else:
            source = f"declared by the {broker.name} adapter from the product code it sends"
        placed = _venue_product_types(broker)
        asset_classes = _asset_classes_for(broker)
        paper = _is_paper_broker(broker)
        # The selector follows asset-class metadata: equity venues (and PAPER books) show the
        # product choice even when only one type is placed, with the other types disabled.
        selector = bool(paper or "equity" in asset_classes or len(placed) > 1)
        options = [
            {
                "value": name,
                "placed": name in placed,
                "reason": None if name in placed else f"{broker.name} does not place {name} orders",
            }
            for name in _all_product_types()
        ]
        return {
            "broker": broker.name,
            "product_types": list(placed),
            "source": source,
            "asset_classes": list(asset_classes),
            "selector": selector,
            "options": options,
        }

    @router.get("/api/broker/orders/{order_id}")
    async def broker_order_status(order_id: str, name: str | None = None) -> dict[str, Any]:
        """Status of one order by its broker id, from the broker's own record.

        Alpaca and IBKR answer with a by-id request; other venues are searched in
        their open and closed listings. An id the venue no longer lists is a 404
        with the reason, never a guessed status.
        """
        from showme.brokers import get_broker
        from showme.brokers.base import BrokerError, NotSupported
        from showme.brokers.order_meta import enrich_rows

        try:
            broker = get_broker(name)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        wanted = str(order_id or "").strip()
        if not wanted:
            raise HTTPException(status_code=400, detail="order id is required")
        try:
            order = await broker.get_order(wanted)
        except NotSupported as exc:
            raise HTTPException(status_code=501, detail=str(exc)) from exc
        except BrokerError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        if order is None:
            raise HTTPException(
                status_code=404,
                detail=f"{broker.name} no longer lists order {wanted}; its status is unknown",
            )
        row = enrich_rows(broker.name, [order.to_dict()])[0]
        return {"broker": broker.name, "order": row, "source": f"{broker.name} order record"}

    @router.post("/api/broker/orders")
    async def broker_submit_order(payload: OrderRequest) -> dict[str, Any]:
        from showme.brokers import BrokerError, PaperBroker, get_broker
        try:
            broker = get_broker(payload.broker)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        # SEC-09 — A02-2026-05-24. Server-side typed-confirmation gate.
        # The UI ``OrderTicket.tsx`` makes the user re-type the account
        # label; here we enforce the same contract so any client
        # (curl, mis-wired UI, broken script) gets rejected before the
        # broker is asked to fill anything. Applies to paper too: keeping
        # the contract uniform makes wiring a live credential a no-op for
        # the UI and removes "but it worked in paper" regressions.
        _require_typed_confirmation(broker, payload.resolved_confirmation())
        # E2: paper market orders need a resolvable fill price. When the
        # caller supplied none (no ``last:`` hint, no limit_price), fetch
        # a live quote and append the hint ourselves so the honest-reject
        # change in the paper broker does not break the default UI flow.
        try:
            origin = normalize_origin(payload.origin)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        lot_check: dict[str, str] = {}
        product_type = await _equity_order_gate(
            broker,
            payload.symbol.strip().upper(),
            payload.quantity,
            payload.product_type,
            lot_check,
        )
        if product_type != "delivery" and origin != "manual":
            # The approval queue stores plain orders and would drop the product type.
            raise HTTPException(
                status_code=400,
                detail="intraday and margin product types can only be placed manually",
            )
        notes = payload.notes or ""
        is_market = str(payload.order_type).strip().lower() == "market"
        is_paper = (
            isinstance(broker, PaperBroker)
            or broker.name == "paper"
            or broker.name.startswith("paper:")
        )
        from showme.brokers.paper_book import PaperPortfolioBroker

        is_portfolio = isinstance(broker, PaperPortfolioBroker)
        market_without_limit = is_market and payload.limit_price is None
        reference: float | None = payload.limit_price
        if market_without_limit:
            # A market order needs a price for paper fills and for the notional
            # limits; fetch a live quote only when something uses it.
            if is_paper or origin != "manual" or _limits_need_price():
                reference = await _paper_market_hint(payload.symbol)
            # PAPER portfolios take the live reference as an explicit argument, so
            # a "last:" typed into free-text notes can never become the fill price.
            if is_paper and not is_portfolio and "last:" not in notes and reference is not None:
                notes = f"{notes} last:{reference}".strip()
        leverage = payload.leverage if payload.leverage is not None else 1.0
        margin_mode = (payload.margin_mode or "cross").strip().lower()
        margin_requested = leverage != 1.0 or margin_mode != "cross" or payload.reduce_only
        if margin_requested and not is_portfolio:
            raise HTTPException(
                status_code=400,
                detail="leverage, margin_mode and reduce_only are only supported on PAPER portfolios",
            )
        if margin_requested and origin != "manual":
            # The approval queue stores plain orders; a queued margin order would
            # later fill without its leverage terms, so refuse it up front.
            raise HTTPException(
                status_code=400,
                detail="leverage, margin_mode and reduce_only orders can only be placed manually",
            )
        option_tags = payload.product is not None or payload.lot_size is not None
        if option_tags and not is_portfolio:
            raise HTTPException(
                status_code=400,
                detail="product and lot_size are only supported on PAPER portfolios",
            )
        if option_tags and origin != "manual":
            raise HTTPException(
                status_code=400,
                detail="product and lot_size orders can only be placed manually",
            )
        broker_kwargs: dict[str, Any] = (
            {
                "leverage": leverage,
                "margin_mode": margin_mode,
                "reduce_only": bool(payload.reduce_only),
                "reference_price": reference if market_without_limit else None,
            }
            if is_portfolio
            else {}
        )
        if is_portfolio and payload.product is not None:
            broker_kwargs["product"] = payload.product
        if is_portfolio and payload.lot_size is not None:
            broker_kwargs["lot_size"] = payload.lot_size
        if is_portfolio:
            # The equity product type is kept on the PAPER order record. Other venues
            # do not store it, so their response says so instead of implying it.
            broker_kwargs["product_type"] = product_type
        try:
            order = await guarded_submit(
                broker,
                origin=origin,
                symbol=payload.symbol.upper(),
                side=payload.side,
                quantity=payload.quantity,
                order_type=payload.order_type,
                time_in_force=payload.time_in_force,
                limit_price=payload.limit_price,
                stop_price=payload.stop_price,
                notes=notes,
                reference_price=reference,
                reduce_only=bool(payload.reduce_only) and is_portfolio,
                broker_kwargs=broker_kwargs,
            )
        except OrderQueued as queued:
            return JSONResponse(
                status_code=202,
                content={"broker": broker.name, "queued": queued.item},
            )
        except RiskRejected as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except BrokerError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        order_row = order.to_dict()
        order_row["product_type"] = product_type
        # PAPER books keep product_type on the order record. Live venues do not, so
        # it goes to the local order-metadata sidecar keyed by the broker's order id.
        stored_locally = False
        if not is_portfolio:
            from showme.brokers.order_meta import record_order_meta

            stored_locally = record_order_meta(
                broker.name,
                str(order_row.get("id") or ""),
                {
                    "product_type": product_type,
                    "symbol": order_row.get("symbol"),
                    "side": order_row.get("side"),
                },
            )
        if is_portfolio:
            product_store: str | None = "paper_book"
        elif stored_locally:
            product_store = "local_order_meta"
        else:
            product_store = None
        order_row["product_type_source"] = product_store
        lot_state = lot_check.get("lot_size_check", "not_applicable")
        return {
            "broker": broker.name,
            "product_type": product_type,
            "product_type_persisted": product_store is not None,
            "product_type_store": product_store,
            "lot_size_check": lot_state,
            "lot_size_note": (
                f"{lot_check.get('lot_size_reason') or f'{broker.name} publishes no lot size for {payload.symbol.strip().upper()}'}; "
                "the quantity was submitted without a lot-size check"
                if lot_state == "not_published"
                else None
            ),
            "order": order_row,
        }

    @router.post("/api/broker/order-preview")
    async def broker_order_preview(payload: OrderPreviewRequest) -> dict[str, Any]:
        """Read-only equity order preview: product types, lot size, margin.

        Every figure traces to the broker's own account or asset record, or to
        the local Reg-T model (labelled). Missing data is returned as null with
        a note; the route never fabricates a price.
        """
        from showme.brokers import get_broker
        from showme.brokers.alpaca import AlpacaPaperBroker
        from showme.brokers.equity_order import (
            normalise_product_type,
            preview_equity_order,
            reg_t_initial_margin,
            supported_product_types,
            valid_equity_symbol,
        )

        try:
            broker = get_broker(payload.broker)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        try:
            product_type = normalise_product_type(payload.product_type)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        symbol = payload.symbol.strip().upper()
        if not valid_equity_symbol(symbol):
            raise HTTPException(status_code=400, detail=f"invalid equity symbol '{payload.symbol}'")
        side = str(payload.side).strip().lower()
        if side not in ("buy", "sell"):
            raise HTTPException(status_code=400, detail="side must be 'buy' or 'sell'")
        if not isinstance(broker, AlpacaPaperBroker):
            return {
                "broker": broker.name,
                "symbol": symbol,
                "supported": False,
                "reason": "equity product types, lot size and margin preview are implemented for Alpaca accounts only",
            }

        account: dict[str, Any] | None = None
        account_error: str | None = None
        try:
            account = await broker.account()
        except Exception as exc:  # noqa: BLE001 — preview degrades, never 502s
            account_error = str(exc)
        meta: dict[str, Any] = {}
        meta_error: str | None = None
        try:
            meta = await broker.instrument_meta(symbol)
        except Exception as exc:  # noqa: BLE001
            meta_error = str(exc)

        price = payload.limit_price
        price_source = "limit price" if price is not None else None
        if price is None:
            price = await _paper_market_hint(symbol)
            if price is not None:
                price_source = "live quote (showme quote feed)"
        model_margin = reg_t_initial_margin(payload.quantity, price, side)
        preview = preview_equity_order(
            quantity=payload.quantity,
            price=price,
            product_type=product_type,
            account=account,
            lot_size=meta.get("lot_size"),
            min_order_size=meta.get("min_order_size"),
            model_initial_margin=model_margin,
        )
        types = supported_product_types(account)
        notes = list(preview.pop("notes"))
        if account_error:
            notes.append(f"account unavailable: {account_error}")
        if meta_error:
            notes.append(f"instrument record unavailable: {meta_error}")
        if product_type not in types["supported"]:
            notes.append(f"product type '{product_type}' is not offered by this account")
        return {
            "broker": broker.name,
            "symbol": symbol,
            "supported": True,
            "side": side,
            "product_type": product_type,
            "product_types": types,
            "price_source": price_source,
            "lot": {
                "lot_size": meta.get("lot_size"),
                "min_order_size": meta.get("min_order_size"),
                "source": meta.get("source") if meta else None,
            },
            "preview": {**preview, "notes": notes},
            "account_source": "alpaca GET /v2/account" if account is not None else None,
        }

    @router.delete("/api/broker/orders/{order_id}")
    async def broker_cancel_order(order_id: str, name: str | None = None) -> dict[str, Any]:
        from showme.brokers import get_broker
        try:
            broker = get_broker(name)
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        try:
            ok = await broker.cancel_order(order_id)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        return {"broker": broker.name, "ok": bool(ok)}

    app.include_router(router)
    broker_safety.register(app, deps)
