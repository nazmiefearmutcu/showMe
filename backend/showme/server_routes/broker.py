"""Broker routes: account info, positions, orders, cancel."""
from __future__ import annotations

import asyncio
import logging
import math
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException

from . import AppDeps
from ._models import OrderRequest

LOG = logging.getLogger("showme.server.broker")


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
            return {"broker": broker.name, "rows": [r.to_dict() for r in rows]}
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=502, detail=str(exc)) from exc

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
        notes = payload.notes or ""
        is_market = str(payload.order_type).strip().lower() == "market"
        is_paper = (
            isinstance(broker, PaperBroker)
            or broker.name == "paper"
            or broker.name.startswith("paper:")
        )
        from showme.brokers.paper_book import PaperPortfolioBroker

        is_portfolio = isinstance(broker, PaperPortfolioBroker)
        hint_price: float | None = None
        # PAPER portfolios take the live reference as an explicit argument, so
        # a "last:" typed into free-text notes can never become the fill price.
        if is_paper and is_market and payload.limit_price is None and (
            is_portfolio or "last:" not in notes
        ):
            hint_price = await _paper_market_hint(payload.symbol)
            if hint_price is not None and not is_portfolio:
                notes = f"{notes} last:{hint_price}".strip()
        leverage = payload.leverage if payload.leverage is not None else 1.0
        margin_mode = (payload.margin_mode or "cross").strip().lower()
        margin_requested = leverage != 1.0 or margin_mode != "cross" or payload.reduce_only
        if margin_requested and not is_portfolio:
            raise HTTPException(
                status_code=400,
                detail="leverage, margin_mode and reduce_only are only supported on PAPER portfolios",
            )
        margin_kwargs: dict[str, Any] = (
            {
                "leverage": leverage,
                "margin_mode": margin_mode,
                "reduce_only": bool(payload.reduce_only),
                "reference_price": hint_price,
            }
            if is_portfolio
            else {}
        )
        try:
            order = await broker.submit_order(
                symbol=payload.symbol.upper(),
                side=payload.side,
                quantity=payload.quantity,
                order_type=payload.order_type,
                time_in_force=payload.time_in_force,
                limit_price=payload.limit_price,
                stop_price=payload.stop_price,
                notes=notes,
                **margin_kwargs,
            )
        except BrokerError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        return {"broker": broker.name, "order": order.to_dict()}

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
