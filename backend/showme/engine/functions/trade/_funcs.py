"""EMSX, AIM, TSOX, FXGO, BBGT, TCA — trade function suite."""

from __future__ import annotations

import asyncio
import logging
import math
import re
from datetime import datetime, timezone
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.broker import (
    BrokerOrder, OrderSide, OrderType, TimeInForce
)
from showme.engine.core.instrument import AssetClass, Instrument

LOG = logging.getLogger("showme.engine.functions.trade")


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _fx_now_utc() -> datetime:
    """Current UTC time for FX quote-age checks (a seam tests can pin)."""
    return datetime.now(timezone.utc)


# Asset classes that can never describe a ``=F`` futures contract (EMSX#4).
_FUTURES_INCOMPATIBLE_CLASSES = frozenset({
    "EQUITY", "ETF", "REIT", "FUND", "INDEX", "CRYPTO", "FX", "MACRO",
})


def _futures_asset_class_conflict(instrument: Instrument) -> str | None:
    """Return the declared class when it contradicts a ``=F`` futures symbol."""
    symbol = str(instrument.symbol or "").strip().upper()
    if not symbol.endswith("=F"):
        return None
    declared = str(getattr(instrument.asset_class, "value", instrument.asset_class)).upper()
    return declared if declared in _FUTURES_INCOMPATIBLE_CLASSES else None


def _select_broker(deps: Any, asset_class: AssetClass) -> Any:
    """Map asset class → broker adapter from deps."""
    pref = {
        AssetClass.CRYPTO: "binance_broker",
        AssetClass.EQUITY: "alpaca_broker",
        AssetClass.ETF: "alpaca_broker",
        AssetClass.FX: "oanda_broker",
        AssetClass.BOND: "ibkr_broker",
        AssetClass.COMMODITY: "ibkr_broker",
        AssetClass.DERIVATIVE: "ibkr_broker",
    }
    return getattr(deps, pref.get(asset_class, "binance_broker"), None)


# Last closed-orders lookup per broker (monotonic seconds); see AIMFunction._ingest_fills.
_CLOSED_LOOKUP_LAST: dict[str, float] = {}
_CLOSED_LOOKUP_MIN_INTERVAL_S = 60.0


def _first_present(raw: dict[str, Any], *keys: str) -> Any:
    """First non-None value among ``keys`` (broker dumps name the same field differently)."""
    for key in keys:
        if raw.get(key) is not None:
            return raw.get(key)
    return None


def _margin_model_preview(*, asset_class: str, quantity: float, price: float | None, side: str) -> dict[str, Any]:
    """Labelled margin figure for an EMSX preview.

    Equity tickets get the Reg-T initial margin estimate from ``margin_engine``. It
    is a model, not a broker figure, and the label says so. Other asset classes
    have no margin model here, so the field says that instead of showing a number.
    """
    model = "Reg-T initial margin (margin_engine, 50%)"
    if asset_class != "EQUITY":
        return {
            "model": None,
            "initial_margin": None,
            "note": f"no margin model for {asset_class}; margin is not estimated for this ticket",
        }
    try:
        from showme.brokers.equity_order import reg_t_initial_margin

        initial = reg_t_initial_margin(quantity, price, side)
    except Exception as exc:  # noqa: BLE001 - a failed model is a gap with its reason, not a zero
        return {"model": model, "initial_margin": None, "note": f"margin model unavailable: {type(exc).__name__}"}
    if initial is None:
        return {"model": model, "initial_margin": None, "note": "no price was given, so no margin estimate is shown"}
    return {
        "model": model,
        "initial_margin": round(float(initial), 2),
        "note": "model estimate from margin_engine, not a broker figure",
    }


@FunctionRegistry.register
class EMSXFunction(BaseFunction):
    """EMSX — Execution Management."""
    code = "EMSX"
    name = "Execution Management"
    category = "trade"

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        if instrument is None:
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    "status": "input_required",
                    "reason": f"{self.code} ticket requires a symbol before preview or submit.",
                    "broker": "paper",
                    "next_actions": [
                        "Pass ?symbol=... (e.g. ?symbol=EURUSD for FXGO).",
                        "Or set a symbol via the ticket controls in the workspace.",
                    ],
                },
                sources=["paper_ticket"],
                metadata={"preview_only": True},
            )
        quantity = _float_param(params.get("quantity"))
        side = str(params.get("side", "BUY")).upper()
        order_type = str(params.get("type", params.get("order_type", "MARKET"))).upper()
        tif = str(params.get("tif", params.get("time_in_force", "GTC"))).upper()
        submit = _truthy(params.get("submit"))
        # BBGT/C + EMSX guard (campaign 2026-09-11 F9): the manifests declare
        # ``paper_mode`` as a REQUIRED boolean defaulting True ("safe-by-default
        # rebuild contract"), but the engine never read the parameter — an API
        # or agent caller passing ``submit=true`` went straight to a live
        # broker order. Enforce it here at the single shared boundary:
        #   * paper_mode absent / True / any non-explicit-false value → paper;
        #   * only an explicit False arms the submit path, and even then a
        #     broker adapter must exist or we refuse (provider_unavailable).
        paper_mode = _paper_mode_enabled(params.get("paper_mode"))
        live_armed = submit and not paper_mode
        if quantity <= 0:
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    "status": "input_required",
                    "reason": "Trade ticket needs a positive quantity before it can be previewed or submitted.",
                    "broker": "paper",
                    "symbol": instrument.symbol,
                    "asset_class": instrument.asset_class.value,
                    "side": side,
                    "quantity": quantity,
                    "order_type": order_type,
                    "time_in_force": tif,
                    "tif": tif,
                    "next_actions": [
                        "Enter a positive quantity in the ticket controls.",
                        "Keep submit=false for preview-only runs.",
                    ],
                },
                sources=["paper_ticket"],
                metadata={"preview_only": True},
            )
        # WB1-G16 (EMSX#1-#3, TSOX#4): the EMSX/TSOX ticket contract is checked
        # before any preview or broker call. BBGT and FXGO inherit this method
        # and keep their existing behaviour; only the codes listed in
        # _STRICT_TICKET_CODES go through the validation below.
        strict_ticket = self.code in _STRICT_TICKET_CODES
        ticket: dict[str, Any] = {}
        if strict_ticket:
            ticket_error, ticket = _validate_ticket_fields(
                quantity=quantity, side=side, order_type=order_type, tif=tif,
                price=params.get("price"), leverage=params.get("leverage"),
            )
            if ticket_error is not None:
                return _ticket_input_error_result(
                    self.code, instrument, ticket_error,
                    side=side, quantity=quantity, order_type=order_type, tif=tif,
                )
        # EMSX#4: the caller-declared asset_class overrides the symbol resolver,
        # so a futures ticket declared as an equity/fund/FX class would reach the
        # wrong broker. Refuse before any broker is selected or contacted. Scoped
        # to EMSX: TSOX/FXGO/BBGT inherit this method and keep their behaviour.
        futures_conflict = (
            _futures_asset_class_conflict(instrument) if self.code == "EMSX" else None
        )
        if futures_conflict is not None:
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    "status": "input_error",
                    "reason": (
                        f"{instrument.symbol} is a futures contract but the ticket asset_class is "
                        f"{futures_conflict}; no broker was contacted. Futures tickets route as DERIVATIVE."
                    ),
                    "broker": None,
                    "symbol": instrument.symbol,
                    "asset_class": futures_conflict,
                    "side": side,
                    "quantity": quantity,
                    "order_type": order_type,
                    "time_in_force": tif,
                    "tif": tif,
                    "next_actions": [
                        "Set asset_class to DERIVATIVE for CME futures and preview again.",
                    ],
                },
                sources=["paper_ticket"],
                metadata={"preview_only": True, "provider_errors": []},
            )
        broker = _select_broker(self.deps, instrument.asset_class)
        if broker is None and live_armed:
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    "status": "provider_unavailable",
                    "reason": (
                        f"No broker is configured for asset class "
                        f"{instrument.asset_class.value}; cannot submit."
                    ),
                    "broker": None,
                    "symbol": instrument.symbol,
                    "asset_class": instrument.asset_class.value,
                    "side": side,
                    "quantity": quantity,
                    "order_type": order_type,
                    "time_in_force": tif,
                    "tif": tif,
                    "next_actions": [
                        "Configure a broker for this asset class in Settings -> Secrets.",
                        "Re-run with submit=false to keep working in preview mode.",
                    ],
                },
                sources=["no_live_source"],
                metadata={
                    "fallback": True,
                    "provider_errors": [
                        f"no broker adapter wired for {instrument.asset_class.value}",
                    ],
                },
            )
        if broker is None or not live_armed:
            # Session-14 fix: preview used to drop the user-supplied limit
            # price and leverage entirely. The UI then showed an empty
            # "Price: —" row, hiding the fact that the value the user typed
            # was carried through. Echo both fields back so the preview is
            # actually a faithful round-trip of what the trader requested.
            if strict_ticket:
                price_param = ticket["price"]
                leverage_param = ticket["leverage"]
            else:
                price_param = _float_param(params.get("price"), default=0.0) if params.get("price") not in (None, "") else None
                leverage_param = params.get("leverage")
            preview = {
                "broker": "paper",
                "status": "preview",
                "submit": False,
                "paper_mode": paper_mode,
                "broker_available": broker is not None,
                "symbol": instrument.symbol,
                "asset_class": instrument.asset_class.value,
                "side": side,
                "quantity": quantity,
                "order_type": order_type,
                "time_in_force": tif,
                "tif": tif,
                "price": price_param,
                "leverage": leverage_param,
                "next_actions": [
                    "Review the ticket values.",
                    "Use the broker order endpoint or Advanced submit=true only after confirming the trade.",
                ],
            }
            preview["margin_model"] = _margin_model_preview(
                asset_class=instrument.asset_class.value,
                quantity=float(quantity),
                price=float(price_param) if isinstance(price_param, (int, float)) and price_param > 0 else None,
                side=str(side),
            )
            if submit and not live_armed:
                # Honest signal: the caller asked for submit but the safe
                # paper_mode guard blocked it. Say so instead of silently
                # returning the normal preview.
                preview["reason"] = (
                    "paper_mode is on (safe default) — submit=true was ignored; "
                    "returning a paper preview."
                )
                preview["next_actions"] = [
                    "Review the ticket values.",
                    "To arm a live order set paper_mode=false in addition to submit=true (the UI does this only after the confirm gate).",
                ]
            return FunctionResult(code=self.code, instrument=instrument, data=preview,
                                  sources=["paper_ticket"], metadata={"preview_only": True})
        order = BrokerOrder(
            instrument=instrument,
            side=OrderSide(side),
            quantity=quantity,
            order_type=OrderType(order_type),
            price=ticket["price"] if strict_ticket else params.get("price"),
            time_in_force=TimeInForce(tif),
            leverage=ticket["leverage"] if strict_ticket else params.get("leverage"),
        )
        # Record the book touch on the consumed side before sending, so TCA can
        # measure touch-basis slippage once fills land. None when unavailable.
        from showme.trading_safety.guard import fetch_touch_price

        touch_price = await fetch_touch_price(instrument.symbol, side)
        order_id = await broker.place_order(order)
        # Per PY-LINT-05 P0: do NOT silently swallow audit-write failures
        # after a real broker fill. The local audit row is the regulatory /
        # reconciliation trail; losing it after a successful place_order
        # is the data-loss-mask scenario the audit calls out.
        try:
            from showme.engine.services.order_history import record_order
            record_order(
                broker=broker.name, order_id=str(order_id),
                symbol=instrument.symbol,
                asset_class=instrument.asset_class.value,
                side=order.side.value, quantity=order.quantity,
                price=order.price, leverage=order.leverage,
                type=order.order_type.value, tif=order.time_in_force.value,
                metadata={"client_order_id": order.client_order_id, "touch_price": touch_price},
            )
        except Exception:
            LOG.exception(
                "audit_event failed for order %s (broker=%s, symbol=%s)",
                order.client_order_id,
                broker.name,
                instrument.symbol,
            )
            raise
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={
                # F9 [H]: the old success payload was only {order_id, broker},
                # so the pane's "submitted/filled" branch was unreachable and a
                # real order rendered as a preview. Echo the ticket back with
                # an honest lifecycle status ("submitted" — the broker accepted
                # the order; ``place_order`` does not report fills).
                "status": "submitted",
                "broker": broker.name,
                "order_id": str(order_id),
                "symbol": instrument.symbol,
                "asset_class": instrument.asset_class.value,
                "side": side,
                "quantity": quantity,
                "order_type": order_type,
                "time_in_force": tif,
                "tif": tif,
                "price": ticket["price"] if strict_ticket else params.get("price"),
                "leverage": ticket["leverage"] if strict_ticket else params.get("leverage"),
                "next_actions": [
                    "Track the working order in AIM (broker + order_id).",
                    "A fill will appear in the AIM ledger once the broker reports it.",
                ],
            },
            sources=[broker.name],
            metadata={"preview_only": False, "submitted": True},
        )


@FunctionRegistry.register
class AIMFunction(BaseFunction):
    """AIM — Order Management (open + filled across brokers)."""
    code = "AIM"
    name = "Order Management"
    category = "trade"

    _BROKERS = ("binance_broker", "alpaca_broker", "ibkr_broker", "oanda_broker")

    # Lifecycle states that count as working when a live adapter lists the
    # order. "submitted" is included: a broker that reports it (IBKR "Submitted")
    # is working the order. History rows never reach this check; EMSX/BBGT write
    # "submitted" to history at placement and that row is never broker-confirmed.
    _OPEN_STATUSES = frozenset({
        "open", "new", "accepted", "pending", "pending_new", "working",
        "partially_filled", "submitted",
    })

    _FIELD_DICTIONARY = {
        "created_at": "Order creation timestamp.",
        "broker": "Adapter name (binance_broker, alpaca_broker, ...).",
        "order_id": "Broker-assigned order identifier.",
        "symbol": "Canonical instrument symbol.",
        "side": "BUY or SELL.",
        "quantity": "Order size in base units.",
        "price": "Limit price; null for market orders.",
        "type": "MARKET / LIMIT / ...",
        "tif": "Time-in-force directive.",
        "status": "open / filled / partially_filled / cancelled / rejected.",
        "filled_qty": "Quantity executed so far.",
        "avg_fill_px": "Volume-weighted average fill price.",
    }

    _METHODOLOGY = (
        "AIM iterates over every configured broker adapter (binance/alpaca/ibkr/oanda) one at a time "
        "(sequential, not parallel), calling get_open_orders() and collecting per-broker results. "
        "provider_mode=cached_snapshot skips live polling. Provider failures are recorded as "
        "warnings without dropping rows from working brokers. The persisted local order_history "
        "store contributes a configurable tail of recent orders so the user sees a cross-broker "
        "chronological ledger even when individual brokers are momentarily down. AIM never mutates "
        "state — it is the read-only counterpart to EMSX/BBGT/FXGO/TSOX."
    )

    @staticmethod
    def _broker_identities(key: str, broker: Any) -> set[str]:
        """Names one adapter's orders are stored under: its config key and its ``.name``."""
        ids = {key}
        nm = getattr(broker, "name", None)
        if isinstance(nm, str) and nm:
            ids.add(nm)
        return ids

    @staticmethod
    def _normalise_order(broker_name: str, raw: Any, *, from_history: bool = False) -> dict[str, Any]:
        """Coerce a broker open-order dict (or a stored history row) into the AIM table schema."""
        if not isinstance(raw, dict):
            raw = {"raw": raw}
        ts = raw.get("ts")
        created = raw.get("created_at") or raw.get("createdAt") or raw.get("time")
        if created is None and ts is not None:
            try:
                created = datetime.fromtimestamp(float(ts), tz=timezone.utc).isoformat()
            except (TypeError, ValueError, OSError):
                created = None
        status = raw.get("status")
        if status is None:
            status = "filled" if from_history else "open"
        return {
            "created_at": created,
            "broker": raw.get("broker") or broker_name,
            "order_id": raw.get("order_id") or raw.get("orderId") or raw.get("id"),
            "symbol": raw.get("symbol"),
            "side": (str(raw.get("side")).upper() if raw.get("side") is not None else None),
            "quantity": raw.get("quantity") if raw.get("quantity") is not None else raw.get("qty"),
            "price": raw.get("price"),
            "type": raw.get("type") or raw.get("order_type"),
            "tif": raw.get("tif") or raw.get("time_in_force"),
            "status": status,
            "filled_qty": _first_present(raw, "filled_qty", "filledQty"),
            "avg_fill_px": _first_present(raw, "avg_fill_px", "avgFillPx", "filled_avg_price"),
        }

    @staticmethod
    def _to_positive_float(value: Any) -> float | None:
        try:
            out = float(value)
        except (TypeError, ValueError):
            return None
        return out if math.isfinite(out) and out > 0 else None

    # Pending fill lookups only look at local rows written this recently; older
    # unfilled rows (cancelled, expired) stop costing a closed-orders request.
    _FILL_LOOKBACK_S = 7 * 24 * 3600

    async def _ingest_fills(self, name: str, broker: Any, open_orders: list[Any]) -> None:
        """Record broker-reported executions on existing local order rows.

        Fills come from the broker's own order reads (open orders now, closed
        orders for rows that left the open list). Only rows already recorded at
        submit are updated, so this never invents an order. The stored average
        is the broker's execution average; TCA reads it when no per-fill list exists.
        """
        import time as _time

        from showme.engine.services.order_history import list_orders, record_fill_snapshot

        idents = self._broker_identities(name, broker)
        for raw in open_orders:
            live = self._normalise_order(name, raw, from_history=False)
            qty = self._to_positive_float(live.get("filled_qty"))
            px = self._to_positive_float(live.get("avg_fill_px"))
            if live.get("order_id") is not None and qty is not None and px is not None:
                record_fill_snapshot(brokers=idents, order_id=str(live["order_id"]),
                                     filled_qty=qty, avg_fill=px)
        fetch_closed = getattr(broker, "get_closed_orders", None)
        if not callable(fetch_closed):
            return
        cutoff = _time.time() - self._FILL_LOOKBACK_S
        pending: set[str] = set()
        for ident in idents:
            for row in list_orders(broker=ident, limit=200) or []:
                md = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
                if md.get("avg_fill") is None and row.get("order_id") is not None \
                        and float(row.get("ts") or 0) >= cutoff:
                    pending.add(str(row["order_id"]))
        if not pending:
            return
        # A row that never fills (cancelled, expired) stays pending for the lookback, so
        # without a throttle every poll would send a closed-orders request. One lookup per
        # broker per _CLOSED_LOOKUP_MIN_INTERVAL_S; a failed lookup still counts as the attempt.
        now = _time.monotonic()
        last = _CLOSED_LOOKUP_LAST.get(name)
        if last is not None and now - last < _CLOSED_LOOKUP_MIN_INTERVAL_S:
            return
        _CLOSED_LOOKUP_LAST[name] = now
        for raw in (await fetch_closed(limit=200)) or []:
            live = self._normalise_order(name, raw, from_history=False)
            oid = live.get("order_id")
            if oid is None or str(oid) not in pending:
                continue
            qty = self._to_positive_float(live.get("filled_qty"))
            px = self._to_positive_float(live.get("avg_fill_px"))
            if qty is not None and px is not None:
                record_fill_snapshot(brokers=idents, order_id=str(oid), filled_qty=qty, avg_fill=px)

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        provider_errors: list[str] = []
        warnings: list[str] = []
        rows: list[dict[str, Any]] = []
        brokers_online: list[str] = []
        # (broker identity, order_id) pairs that a live adapter currently lists.
        live_keys: set[tuple[str, str]] = set()

        broker_filter = params.get("broker_filter") or []
        if isinstance(broker_filter, str):
            broker_filter = [broker_filter]
        targets = [b for b in self._BROKERS if (not broker_filter or b in broker_filter)]

        # provider_mode=cached_snapshot skips live adapter polling entirely and
        # serves only the local history tail; any other value polls live.
        provider_mode = str(params.get("provider_mode") or "").strip().lower()
        skip_live = provider_mode == "cached_snapshot"
        if provider_mode and provider_mode not in {"live_exchange", "cached_snapshot"}:
            warnings.append(f"AIM: unsupported provider_mode={provider_mode!r}; live broker polling was used.")
        # brokers_checked: configured adapters AIM actually attempted a poll on
        # (failed polls included, unconfigured adapters and cached_snapshot excluded).
        polled: list[str] = []

        for name in ([] if skip_live else targets):
            broker = getattr(self.deps, name, None)
            if broker is None:
                continue
            polled.append(name)
            try:
                open_orders = await broker.get_open_orders()
            except Exception as exc:  # noqa: BLE001
                provider_errors.append(f"{name}.get_open_orders: {str(exc) or type(exc).__name__}")
                warnings.append(f"{name} unavailable: {str(exc) or type(exc).__name__}")
                continue
            brokers_online.append(name)
            try:
                await self._ingest_fills(name, broker, list(open_orders or []))
            except Exception as exc:  # noqa: BLE001 - fill capture must never break the working-orders view
                provider_errors.append(f"{name} fill ingestion: {str(exc) or type(exc).__name__}")
            for raw in (open_orders or []):
                live_row = self._normalise_order(name, raw, from_history=False)
                # Only a live broker listing proves an order is working now.
                live_row["confirmed_open"] = (
                    str(live_row.get("status") or "").lower() in self._OPEN_STATUSES
                )
                rows.append(live_row)
                if live_row.get("order_id") is not None:
                    for ident in self._broker_identities(name, broker):
                        live_keys.add((ident, str(live_row["order_id"])))

        # Native credential-backed adapters (httpx: Upstox, Angel One, Dhan, Fyers,
        # Shoonya, IBKR Client Portal). Each registered one is probed. A missing
        # credential, a closed gateway or an unanswered session is a state row,
        # never an empty book that could read as a flat, funded account.
        adapter_states: list[dict[str, Any]] = []
        if not skip_live:
            try:
                from showme.brokers.factory import adapter_states as catalog_states
                from showme.brokers.factory import get_broker as native_broker
                from showme.brokers.factory import probe_native_adapters

                probed = await probe_native_adapters()
                probed_exchanges = {row["exchange_id"] for row in probed}
                adapter_states.extend(
                    row for row in catalog_states() if row["exchange_id"] not in probed_exchanges
                )
                for live in probed:
                    adapter_states.append(dict(live))
                    polled.append(live["name"])
                    if live["state"] == "error":
                        provider_errors.append(f"{live['name']}.connection: {live['detail']}")
                        warnings.append(f"{live['name']} unavailable: {live['detail']}")
                        continue
                    if live["state"] != "connected":
                        continue
                    brokers_online.append(live["name"])
                    try:
                        native_orders = await native_broker(live["name"]).list_orders(status="open")
                    except Exception as exc:  # noqa: BLE001
                        provider_errors.append(f"{live['name']}.list_orders: {str(exc) or type(exc).__name__}")
                        warnings.append(f"{live['name']} unavailable: {str(exc) or type(exc).__name__}")
                        continue
                    for order in native_orders:
                        native_raw = {
                            "order_id": order.id,
                            "symbol": order.symbol,
                            "side": order.side.value,
                            "quantity": order.quantity,
                            "price": order.limit_price,
                            "type": order.order_type.value,
                            "tif": order.time_in_force.value,
                            "status": order.status.value,
                            "filled_qty": order.filled_quantity,
                            "avg_fill_px": order.avg_fill_price,
                        }
                        native_row = self._normalise_order(live["name"], native_raw, from_history=False)
                        native_row["confirmed_open"] = (
                            str(native_row.get("status") or "").lower() in self._OPEN_STATUSES
                        )
                        rows.append(native_row)
                        if native_row.get("order_id") is not None:
                            live_keys.add((live["name"], str(native_row["order_id"])))
            except Exception as exc:  # noqa: BLE001 - AIM must keep answering
                provider_errors.append(f"native_adapters: {str(exc) or type(exc).__name__}")

        # Persisted order history (cross-broker tail)
        raw_limit = params.get("limit", 200)
        try:
            limit_int = int(raw_limit) if raw_limit is not None else 200
        except (TypeError, ValueError):
            limit_int = 200
            provider_errors.append(f"AIM: ignoring non-integer limit={raw_limit!r}")
        limit_int = max(1, min(limit_int, 1000))
        history_rows: list[dict[str, Any]] = []
        try:
            from showme.engine.services.order_history import list_orders
            if broker_filter:
                # History rows are stored under the adapter's .name (not its
                # config key), so query every name the filtered adapters use.
                identities: set[str] = set()
                for name in targets:
                    identities |= self._broker_identities(name, getattr(self.deps, name, None))
                raw_history: list[dict[str, Any]] = []
                for ident in sorted(identities):
                    raw_history.extend(list_orders(broker=ident, limit=limit_int) or [])
                raw_history.sort(key=lambda r: r.get("ts") or 0, reverse=True)
                raw_history = raw_history[:limit_int]
            else:
                raw_history = list_orders(limit=limit_int) or []
            for raw in raw_history:
                history_rows.append(self._normalise_order("history", raw, from_history=True))
        except Exception as exc:  # noqa: BLE001
            provider_errors.append(f"order_history.list_orders: {str(exc) or type(exc).__name__}")
            warnings.append(f"order history unavailable: {str(exc) or type(exc).__name__}")
        # A history row that a live adapter already lists is the same order:
        # keep the live row only, so it is neither duplicated nor double counted.
        # AIM#3-RQ: one order can be stored under an adapter's .name AND its config
        # key. Map every stored name to the config key, then drop history rows
        # for an order already listed live and keep one row per (broker, order_id)
        # (list_orders is newest-first, so the first row wins).
        alias_to_key: dict[str, str] = {}
        for key in self._BROKERS:
            for ident in self._broker_identities(key, getattr(self.deps, key, None)):
                alias_to_key.setdefault(ident, key)

        def _canon_broker(value: Any) -> str:
            text = str(value)
            return alias_to_key.get(text, text)

        known_names = set(alias_to_key) | set(alias_to_key.values())
        seen_history: set[tuple[str, str]] = set()
        unique_history: list[dict[str, Any]] = []
        # AIM#3-RQ: history_rows is newest-first, so the first row for an order wins.
        dropped_labels: dict[str, set[str]] = {}
        for r in history_rows:
            if r.get("order_id") is None:
                unique_history.append(r)
                continue
            oid = str(r.get("order_id"))
            canon = _canon_broker(r.get("broker"))
            if canon in known_names:
                key_pair = (canon, oid)
                if key_pair in live_keys or key_pair in seen_history:
                    continue
            else:
                # The history store is written once per placement, so one order_id
                # under labels no adapter resolves to is one order recorded twice:
                # count it once, keyed by order_id alone.
                key_pair = ("<unresolved>", oid)
                if key_pair in seen_history:
                    dropped_labels.setdefault(oid, set()).add(str(r.get("broker")))
                    continue
            seen_history.add(key_pair)
            unique_history.append(r)
        history_rows = unique_history
        for oid, labels in sorted(dropped_labels.items()):
            kept = next(
                str(r.get("broker")) for r in history_rows if str(r.get("order_id")) == oid
            )
            warnings.append(
                f"Duplicate order_id {oid} recorded under unmatched broker name(s) "
                + ", ".join(sorted(labels))
                + f" was counted once, as '{kept}' (the newest record)."
            )
        # Any order_id still recorded under more than one resolved name is listed
        # and counted separately, because the response cannot prove it is one order.
        names_by_order: dict[str, set[str]] = {}
        for r in history_rows:
            if r.get("order_id") is not None:
                names_by_order.setdefault(str(r["order_id"]), set()).add(_canon_broker(r.get("broker")))
        shared_ids = sorted(oid for oid, names in names_by_order.items() if len(names) > 1)
        if shared_ids:
            warnings.append(
                "Possible duplicate order(s): order_id " + ", ".join(shared_ids)
                + " recorded under different broker names; each row is listed and counted separately."
            )
        # The history store is written once at placement and never updated on
        # fills or closes, so no history row can prove a working order: it is
        # shown for the audit trail but never counted as open.
        for r in history_rows:
            r["confirmed_open"] = False
        # A 'submitted' row no live broker confirms may be stale (filled, closed).
        unconfirmed = [r for r in history_rows if str(r.get("status") or "").lower() == "submitted"]
        if unconfirmed:
            warnings.append(
                f"{len(unconfirmed)} order(s) recorded as 'submitted' in local history could not be "
                "confirmed open by a live broker; their current status may have changed since placement."
            )
        rows.extend(history_rows)

        # Optional status filter (manifest input).
        status_filter = params.get("status_filter") or []
        if isinstance(status_filter, str):
            status_filter = [status_filter]
        if status_filter:
            wanted = {str(s).lower() for s in status_filter}
            rows = [r for r in rows if str(r.get("status") or "").lower() in wanted]

        open_count = sum(1 for r in rows if r.get("confirmed_open") is True)
        filled_count = sum(
            1 for r in rows if str(r.get("status") or "").lower() in {"filled", "partially_filled"}
        )

        def _notional(r: dict[str, Any]) -> float | None:
            # None = not computable (market order with no price or fill price).
            try:
                qty = float(r.get("quantity") or 0.0)
                px_raw = r.get("price")
                if px_raw in (None, ""):
                    px_raw = r.get("avg_fill_px")
                if px_raw in (None, ""):
                    return None
                return qty * float(px_raw)
            except (TypeError, ValueError):
                return None

        notionals = [_notional(r) for r in rows]
        priced_count = sum(1 for n in notionals if n is not None)
        unpriced_count = len(rows) - priced_count
        # Quantities are base units and prices are quote units, and rows span
        # several symbols, so the total is an indicative sum, not a USD figure.
        total_notional = round(sum(n for n in notionals if n is not None), 2)
        if unpriced_count:
            warnings.append(
                f"{unpriced_count} unpriced order(s) (no price or fill price) are excluded from the indicative notional total."
            )

        data_mode = "live_exchange" if brokers_online else "not_configured"
        if (not brokers_online and history_rows) or skip_live:
            data_mode = "cached_snapshot"

        cards = {
            "open_count": open_count,
            "filled_today": filled_count,
            "brokers_online": len(brokers_online),
            "total_notional": total_notional,
            "notional_basis": "indicative_unconverted",
            "priced_count": priced_count,
            "unpriced_count": unpriced_count,
            "unconfirmed_submitted_count": len(unconfirmed),
            "data_mode": data_mode,
            "as_of": _utc_now_iso(),
        }

        if not rows:
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    "status": "empty",
                    "reason": "No open or recent orders were found in configured brokers or local order history.",
                    "rows": [],
                    "orders": [],
                    "cards": cards,
                    "brokers_checked": list(polled),
                    "provider_mode": provider_mode or None,
                    "data_mode": data_mode,
                    "as_of": cards["as_of"],
                    "methodology": self._METHODOLOGY,
                    "field_dictionary": self._FIELD_DICTIONARY,
                    "next_actions": [
                        "Use BBGT/EMSX/FXGO/TSOX to preview a ticket.",
                        "Submitted broker orders will appear here after they are accepted or filled.",
                    ],
                },
                sources=["order_history"],
                warnings=warnings,
                metadata={"empty": True, "provider_errors": provider_errors, "row_count": 0},
            )

        metadata: dict[str, Any] = {"row_count": len(rows)}
        if provider_errors:
            metadata["provider_errors"] = provider_errors
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": "ok",
                "rows": rows,
                "orders": rows,
                "cards": cards,
                "brokers_checked": list(polled),
                "brokers_online": brokers_online,
                "adapter_states": adapter_states,
                "provider_mode": provider_mode or None,
                "data_mode": data_mode,
                "as_of": cards["as_of"],
                "methodology": self._METHODOLOGY,
                "field_dictionary": self._FIELD_DICTIONARY,
            },
            sources=["order_history"] + brokers_online,
            warnings=warnings,
            metadata=metadata,
        )


# TSOX#2: US Treasury yield quotes (mirrors server.BOND_SYMBOLS). These are yields,
# not prices, so a price-unit limit cannot be checked against them.
_YIELD_QUOTED_SYMBOLS = frozenset({
    "US1M", "US3M", "US6M", "US1Y", "US2Y", "US3Y", "US5Y", "US7Y", "US10Y", "US20Y", "US30Y",
})


def _is_yield_quoted(symbol: str) -> bool:
    return str(symbol or "").upper().replace("-", "") in _YIELD_QUOTED_SYMBOLS


def _tsox_ticket_type(params: dict[str, Any]) -> str:
    """The order type the TSOX ticket uses: type, then order_type, then MARKET.

    A blank value counts as absent here (TSOX#2), so a blank "type" cannot hide
    an order_type=LIMIT from the yield guard.
    """
    for key in ("type", "order_type"):
        value = params.get(key)
        if value not in (None, ""):
            return str(value).strip().upper()
    return "MARKET"


@FunctionRegistry.register
class TSOXFunction(EMSXFunction):
    """TSOX — Treasury / Bond order ticket."""
    code = "TSOX"
    name = "Treasury Order Entry"
    # Cash Treasuries (BOND) and CME Treasury futures (DERIVATIVE, e.g. ZN=F).
    asset_classes = (AssetClass.BOND, AssetClass.DERIVATIVE)

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        yield_quoted = instrument is not None and _is_yield_quoted(instrument.symbol)
        ticket_type = _tsox_ticket_type(params)
        if yield_quoted and ticket_type == "LIMIT":
            # TSOX#2: a yield quote cannot take a price-unit limit. There is no
            # yield-to-price conversion here (it needs the bond's terms), so the
            # ticket says so instead of previewing the price as valid.
            return _ticket_input_error_result(
                self.code, instrument,
                {
                    "field": "price",
                    "reason": (
                        f"{instrument.symbol} is quoted as a yield, not a price. A limit price in price "
                        "units cannot be checked against it and no yield-to-price conversion is "
                        "performed. Trade a price-quoted instrument (for example ZN=F) or source the bond's terms."
                    ),
                },
                side=str(params.get("side", "BUY")).upper(),
                quantity=_float_param(params.get("quantity")),
                order_type="LIMIT",
                tif=str(params.get("tif", params.get("time_in_force", "GTC"))).upper(),
            )
        result = await super().execute(instrument=instrument, **params)
        if isinstance(result.data, dict):
            # WB1-G16 TSOX#3: bond-ticket analytics are not in the ticket inputs,
            # so say so explicitly instead of leaving them silently absent.
            result.data["analytics"] = _tsox_analytics_not_computed()
        # The MARKET note belongs to a previewed MARKET ticket only, not to an input_error.
        errored = isinstance(result.data, dict) and result.data.get("status") == "input_error"
        if yield_quoted and ticket_type == "MARKET" and not errored:
            result.warnings.append(
                f"{instrument.symbol} is quoted as a yield; a MARKET ticket has no price and no "
                "yield-to-price conversion is performed."
            )
        return result


@FunctionRegistry.register
class FXGOFunction(EMSXFunction):
    """FXGO — FX trading desk with a live keyless spot dealing board."""
    code = "FXGO"
    name = "FX Trading"
    asset_classes = (AssetClass.FX,)

    # Default dealing-board grid (majors + key crosses). yfinance FX pairs use
    # the ``EURUSD=X`` style ticker.
    _BOARD_PAIRS = (
        "EURUSD", "GBPUSD", "USDJPY", "USDCHF",
        "AUDUSD", "USDCAD", "NZDUSD", "EURGBP",
        "EURJPY", "GBPJPY",
    )

    # A spot quote older than this is shown as a stale reference, never as a
    # live price (e.g. a Friday-close quote read on the weekend).
    _QUOTE_STALE_AFTER_SECONDS = 3600

    _BOARD_FIELD_DICTIONARY = {
        "pair": "FX pair (base/quote).",
        "bid": "Indicative bid (quote per base) — mid minus half a synthetic spread; not a quoted venue bid.",
        "ask": "Indicative ask (quote per base) — mid plus half a synthetic spread; not a quoted venue ask.",
        "bid_ask_basis": "synthetic_indicative — bid/ask are derived from the spot mid, never a broker or venue quote.",
        "mid": "Mid price (last traded spot).",
        "spread": "Ask minus bid, in quote units.",
        "spread_pips": "Spread expressed in pips.",
        "change": "Absolute change vs the prior daily session close (one-day bar).",
        "change_pct": "Percent change vs the prior daily session close (one-day bar).",
        "previous_close": "Prior daily session close (the bar before the latest one), not the start of the 5-day window.",
        "previous_close_date": "UTC date of the prior daily session bar that previous_close comes from.",
        "quote_time": "UTC time the provider printed the mid (regularMarketTime). Unknown when the provider omits it.",
        "quote_age_seconds": "Seconds between the quote time and the request. Above the stale threshold the board is reference, not live.",
        "as_of": "Quote time of the oldest quote on the board (null when the provider gave no quote time).",
        "fetched_at": "When ShowMe fetched the board (not a market time).",
    }

    _BOARD_METHODOLOGY = (
        "FXGO surfaces a keyless FX dealing board: spot mid for each major/cross is pulled "
        "from yfinance (EURUSD=X style tickers); a fixed synthetic 1-pip dealing spread "
        "(0.0001 quote units, or 0.01 for JPY-quoted pairs; not scaled to liquidity) is applied "
        "around the mid to derive indicative "
        "bid/ask so the board reads like a venue ladder without any keyed broker feed. When a "
        "ticket (quantity/side/submit) is supplied, FXGO falls back to the EMSX two-mode "
        "safe-by-default trade-ticket contract (paper preview unless explicitly armed)."
    )

    @staticmethod
    def _to_yf_fx(pair: str) -> str:
        # FX tickers are alphabetic; strip anything else so user-supplied
        # ``pairs`` cannot smuggle path segments / query chars into the Yahoo
        # chart URL. Returns "" when nothing alphabetic survives so the caller
        # can skip the pair rather than request a malformed ``=X`` symbol.
        # The Yahoo ``=X`` suffix must be removed BEFORE the non-letter strip:
        # the strip deletes "=" first, so ``GBPUSD=X`` used to become
        # ``GBPUSDX`` and requested the non-existent ``GBPUSDX=X`` (404).
        text = str(pair or "").strip().upper()
        if text.endswith("=X"):
            text = text[:-2]
        base = re.sub(r"[^A-Z]", "", text)
        if not base:
            return ""
        return f"{base}=X"

    @staticmethod
    def _pip_size(pair: str) -> float:
        return 0.01 if pair.upper().endswith("JPY") else 0.0001

    def _fetch_fx_spot(self, pair: str) -> tuple[float | None, float | None]:
        """Return (mid, previous_close) for an FX pair from a keyless source.

        Uses Yahoo's public chart endpoint with the FX ``EURUSD=X`` ticker.
        Tests monkeypatch this method to inject a deterministic spot without
        network. Raises on a real network outage so the caller can degrade to
        ``provider_unavailable``.
        """
        import requests

        yf_symbol = self._to_yf_fx(pair)
        if not yf_symbol:
            # Nothing alphabetic in the pair → no resolvable Yahoo ticker.
            # Degrade to "no spot" so the caller skips this row instead of
            # requesting a malformed symbol.
            return (None, None)
        resp = requests.get(
            f"https://query1.finance.yahoo.com/v8/finance/chart/{yf_symbol}",
            params={"range": "5d", "interval": "1d", "includePrePost": "false"},
            headers={"User-Agent": "showMe/1.0", "Accept": "application/json"},
            timeout=4.0,
        )
        resp.raise_for_status()
        payload = resp.json() or {}
        result = (((payload.get("chart") or {}).get("result") or [None])[0]) or {}
        meta = result.get("meta") or {}
        quote = (((result.get("indicators") or {}).get("quote") or [None])[0]) or {}
        # Pair each daily bar's close with its timestamp; bars without a close
        # (e.g. an unfinished bar) are skipped.
        raw_closes = list(quote.get("close") or [])
        raw_ts = list(result.get("timestamp") or [])
        bars = [
            (raw_ts[i] if i < len(raw_ts) else None, c)
            for i, c in enumerate(raw_closes)
            if c is not None
        ]
        closes = [c for _, c in bars]
        last_close = closes[-1] if closes else None
        mid = meta.get("regularMarketPrice") or last_close
        # Prior session = the daily bar before the latest one. Yahoo's
        # chartPreviousClose / previousClose for range=5d is the close BEFORE
        # the whole 5-session window, so it must never stand in for the
        # one-day previous close.
        # regularMarketTime is when the quoted price printed; it is the honest
        # as-of for the mid, not the moment we fetched it.
        quote_time = None
        try:
            if meta.get("regularMarketTime") is not None:
                quote_time = datetime.fromtimestamp(int(meta["regularMarketTime"]), tz=timezone.utc)
        except (TypeError, ValueError, OverflowError, OSError):
            quote_time = None
        # FXGO#2: the base is the last daily bar dated BEFORE the quote's UTC
        # session date. Taking "the second-to-last close" was wrong when the
        # newest bar has no close yet (null bars are dropped), which moved the
        # base two sessions back and presented a two-session move as one day.
        prev = None
        prev_date = None
        if quote_time is not None:
            quote_day = quote_time.date()
            prior = [
                (ts, c) for ts, c in bars
                if ts is not None
                and datetime.fromtimestamp(int(ts), tz=timezone.utc).date() < quote_day
            ]
            if prior:
                prior_ts, prev = prior[-1]
                prev_date = datetime.fromtimestamp(int(prior_ts), tz=timezone.utc).date().isoformat()
        elif len(bars) >= 2:
            # No quote time, so the session cannot be pinned. The row is already
            # flagged as unknown freshness; its previous_close_date states the
            # bar actually used.
            prev_ts, prev = bars[-2]
            if prev_ts is not None:
                prev_date = datetime.fromtimestamp(int(prev_ts), tz=timezone.utc).date().isoformat()
        return (
            float(mid) if mid is not None else None,
            float(prev) if prev is not None else None,
            {"previous_close_date": prev_date, "quote_time": quote_time},
        )

    def _board_row(self, pair: str) -> dict[str, Any] | None:
        spot = self._fetch_fx_spot(pair)
        mid, prev = spot[0], spot[1]
        spot_meta = spot[2] if len(spot) > 2 and isinstance(spot[2], dict) else {}
        if mid is None or mid <= 0:
            return None
        pip = self._pip_size(pair)
        # Indicative dealing spread: ~1 pip for majors, widen for JPY/cross.
        spread = pip * 1.0
        bid = round(mid - spread / 2.0, 6)
        ask = round(mid + spread / 2.0, 6)
        change = None
        change_pct = None
        try:
            if prev is not None and float(prev) != 0:
                change = round(mid - float(prev), 6)
                change_pct = round((mid - float(prev)) / float(prev) * 100.0, 4)
        except (TypeError, ValueError):
            change = None
            change_pct = None
        quote_time = spot_meta.get("quote_time")
        quote_age = None
        if isinstance(quote_time, datetime):
            quote_age = max(0, int((_fx_now_utc() - quote_time).total_seconds()))
        return {
            "pair": pair.upper(),
            "symbol": pair.upper(),
            "bid": bid,
            "ask": ask,
            "bid_ask_basis": "synthetic_indicative",
            "mid": round(mid, 6),
            "spread": round(ask - bid, 6),
            "spread_pips": round((ask - bid) / pip, 2),
            "change": change,
            "change_pct": change_pct,
            "previous_close": (round(float(prev), 6) if prev is not None else None),
            "previous_close_date": spot_meta.get("previous_close_date"),
            "quote_time": quote_time.isoformat() if isinstance(quote_time, datetime) else None,
            "quote_age_seconds": quote_age,
        }

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        # When the caller is composing an actual order (any ticket intent), defer
        # to the inherited EMSX two-mode safe-by-default trade-ticket contract.
        ticket_intent = (
            _float_param(params.get("quantity")) > 0
            or _truthy(params.get("submit"))
            or params.get("side") is not None
        )
        if ticket_intent:
            return await super().execute(instrument=instrument, **params)

        # Default path: live FX dealing board (keyless spot grid w/ bid/ask/spread).
        # ``pairs`` is the board's own input. ``symbols`` is read only when the
        # caller supplied it: the router drops the injected FX agent peer group
        # (EURUSD/GBPUSD/USDJPY) for FXGO (_agent_runtime._route_function_params),
        # so a surviving ``symbols`` list is a caller's board request (FXGO#5).
        pairs = params.get("pairs")
        board_source = "explicit_pairs"
        if isinstance(pairs, str):
            pairs = [p.strip() for p in pairs.split(",") if p.strip()]
        if not pairs:
            symbols = params.get("symbols")
            if isinstance(symbols, str):
                symbols = symbols.split(",")
            if isinstance(symbols, (list, tuple)):
                cleaned = [str(s).strip() for s in symbols if str(s).strip()]
                if cleaned:
                    pairs = cleaned
                    board_source = "explicit_symbols"
        if not pairs:
            # A symbol is only a board request when the caller supplied it;
            # the router sets __explicit_symbol=False when it injected one.
            explicit_symbol = params.get("__explicit_symbol", True) is not False
            single = None
            if explicit_symbol:
                single = params.get("symbol") or (instrument.symbol if instrument else None)
            if single:
                pairs = [single]
                board_source = "explicit_symbol"
            else:
                pairs = list(self._BOARD_PAIRS)
                board_source = "default"

        # ``pairs`` is user-supplied — cap it to a sane board size so a caller
        # cannot fan out hundreds of blocking ``requests.get`` threads at once.
        board_warnings: list[str] = []
        _MAX_BOARD_PAIRS = 25
        if len(pairs) > _MAX_BOARD_PAIRS:
            board_warnings.append(
                f"Requested {len(pairs)} pairs; board capped to first "
                f"{_MAX_BOARD_PAIRS}."
            )
            pairs = pairs[:_MAX_BOARD_PAIRS]

        # ``_board_row`` does a blocking ``requests.get`` per pair. Running the
        # default 10-pair board sequentially in this ``async`` method would
        # freeze the whole sidecar event loop for up to 10×4s. Offload each
        # fetch to a worker thread and gather them concurrently so the loop
        # stays responsive and the board refresh is ~one timeout, not ten.
        rows: list[dict[str, Any]] = []
        provider_errors: list[str] = []
        results = await asyncio.gather(
            *(asyncio.to_thread(self._board_row, str(pair)) for pair in pairs),
            return_exceptions=True,
        )
        for pair, result in zip(pairs, results, strict=False):
            if isinstance(result, Exception):
                provider_errors.append(f"{pair}: {result}")
                continue
            if result is not None:
                rows.append(result)

        fetched_at = _utc_now_iso()
        # as_of is the OLDEST quote on the board (the honest freshness bound);
        # None when the provider gave no quote time.
        aged_rows = [r for r in rows if r.get("quote_age_seconds") is not None]
        oldest = max(aged_rows, key=lambda r: r["quote_age_seconds"]) if aged_rows else None
        as_of = oldest["quote_time"] if oldest else None
        stale_rows = [
            r for r in aged_rows
            if r["quote_age_seconds"] > self._QUOTE_STALE_AFTER_SECONDS
        ]
        if not rows:
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    "status": "provider_unavailable",
                    "broker": "paper",
                    "symbol": (instrument.symbol if instrument else (pairs[0] if pairs else "EURUSD")),
                    "side": "BUY",
                    "quantity": 0,
                    "order_type": "MARKET",
                    "tif": "GTC",
                    "rows": [],
                    "cards": {"data_mode": "provider_unavailable", "as_of": None},
                    "data_mode": "provider_unavailable",
                    "as_of": None,
                    "fetched_at": fetched_at,
                    "methodology": self._BOARD_METHODOLOGY,
                    "field_dictionary": self._BOARD_FIELD_DICTIONARY,
                    "warning": "FX spot board unavailable from yfinance.",
                    "next_actions": [
                        "Retry shortly — the keyless FX feed may be rate-limited.",
                        "Pass ?symbol=EURUSD&quantity=... to compose an order ticket instead.",
                    ],
                },
                sources=["yfinance"],
                warnings=["FX spot board unavailable from yfinance."]
                + board_warnings
                + ([f"errors: {provider_errors}"] if provider_errors else []),
                metadata={"fallback": True, "provider_errors": provider_errors},
            )

        # Honesty: the board's data_mode reflects how much of the requested
        # board actually survived the provider calls. Claiming live_exchange
        # while most pairs 404'd is exactly the false-labelling defect the
        # FN-WAVE survey caught.
        total_requested = len(rows) + len(provider_errors)
        # FXGO#1: a row without a provider quote time has unverifiable age, so
        # it can never be presented as a live price (data policy: explicit state).
        unknown_time = [r["pair"] for r in rows if r.get("quote_time") is None]
        if provider_errors and len(rows) < total_requested:
            board_mode = "delayed_reference"
            board_warnings.append(
                f"Board degraded: {len(rows)}/{total_requested} pairs returned "
                "quotes; the rest failed upstream and are NOT shown."
            )
        elif stale_rows or unknown_time:
            # The feed answered, but the newest quote is old (e.g. the FX
            # market is closed) or its age is unknown: a reference price, not a live one.
            board_mode = "delayed_reference"
            if stale_rows:
                board_warnings.append(
                    f"Stale quotes: {len(stale_rows)}/{len(rows)} pair(s) were last "
                    f"quoted more than {self._QUOTE_STALE_AFTER_SECONDS // 60} minutes "
                    f"before the request (oldest quote {as_of}). Shown as reference, "
                    "not a live price."
                )
        else:
            # Yahoo spot quotes with an indicative spread - not a venue's
            # two-way board, so never "live_exchange".
            board_mode = "live_yfinance_quote"
        if unknown_time:
            board_warnings.append(
                "Quote time not reported by the provider for: "
                + ", ".join(unknown_time)
                + "; freshness of these rows is unknown, so they are shown as "
                "reference, not a live price."
            )

        # Card summary mirrors the EMSX/manifest card slots while reflecting the
        # live board: show the top pair's indicative two-way quote.
        top = rows[0]
        # FXGO#1-RQ: cards.status must follow board_mode, not only staleness.
        # A degraded board (upstream failures) is not "ok" even when the rows
        # that survived are fresh.
        if board_mode == "live_yfinance_quote":
            card_status = "ok"
        elif provider_errors and len(rows) < total_requested and not (stale_rows or unknown_time):
            card_status = "degraded"
        else:
            card_status = "stale"
        cards = {
            "status": card_status,
            "broker": "indicative",
            "symbol": top["pair"],
            "side": "TWO_WAY",
            "quantity": len(rows),
            "order_type": "BOARD",
            "tif": "RT",
            "price": top["mid"],
            "as_of": as_of,
            "data_mode": board_mode,
        }
        warnings = board_warnings + (
            [f"errors: {provider_errors}"] if provider_errors else []
        )
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={
                "status": "ok",
                "broker": "indicative",
                "symbol": top["pair"],
                "side": "TWO_WAY",
                "quantity": len(rows),
                "order_type": "BOARD",
                "tif": "RT",
                "rows": rows,
                "cards": cards,
                "data_mode": board_mode,
                "requested_pairs": [str(p).upper() for p in pairs],
                "board_source": board_source,
                "bid_ask_basis": "synthetic_indicative",
                "as_of": as_of,
                "fetched_at": fetched_at,
                "methodology": self._BOARD_METHODOLOGY,
                "field_dictionary": self._BOARD_FIELD_DICTIONARY,
                "next_actions": [
                    "Click a pair then pass ?symbol=...&quantity=... to compose an order ticket.",
                ],
            },
            sources=["yfinance"],
            warnings=warnings,
            metadata={
                "row_count": len(rows),
                "requested_count": total_requested,
                "provider_errors": provider_errors,
            },
        )


def _is_treasury_future_symbol(symbol: str | None) -> bool:
    """True for CME Treasury futures (ZN=F, ZB=F ...), using the server's classifier."""
    if not symbol:
        return False
    # Lazy import: showme.server imports the engine, so a module-level import cycles.
    from showme.server import looks_like_treasury_future

    return bool(looks_like_treasury_future(str(symbol)))


@FunctionRegistry.register
class BBGTFunction(EMSXFunction):
    """BBGT — Bloomberg Trade (multi-asset)."""
    code = "BBGT"
    name = "Multi-Asset Trade Ticket"

    # BBGT ticket vocabulary (manifest bbgt_seed.py). Validated here, before the
    # shared EMSX engine, so EMSX / TSOX / FXGO keep their existing behaviour.
    _SIDES = ("BUY", "SELL")
    _ORDER_TYPES = ("MARKET", "LIMIT")
    _TIFS = ("DAY", "GTC", "IOC", "FOK")

    @staticmethod
    def _ticket_text(params: dict[str, Any], keys: tuple[str, ...], default: str) -> str:
        for key in keys:
            value = params.get(key)
            if value not in (None, ""):
                return str(value).strip().upper()
        return default

    @staticmethod
    def _ticket_field(params: dict[str, Any], keys: tuple[str, ...]) -> str | None:
        """Normalised ticket text, or None when absent or blank. Never defaulted."""
        for key in keys:
            value = params.get(key)
            if value not in (None, ""):
                text = str(value).strip().upper()
                if text:
                    return text
        return None

    @staticmethod
    def _fx_quote_currency(symbol: str) -> str | None:
        """Quote (second) leg of an FX pair such as EURUSD, EUR/USD or EURUSD=X; None if not parseable."""
        text = str(symbol or "").strip().upper().removesuffix("=X")
        match = re.fullmatch(r"([A-Z]{3})[/_\-]?([A-Z]{3})", text)
        return match.group(2) if match else None

    @staticmethod
    def _limit_price(params: dict[str, Any]) -> float | None:
        raw = params.get("price")
        if raw in (None, ""):
            return None
        try:
            price = float(raw)
        except (TypeError, ValueError):
            return None
        if not (0.0 < price < float("inf")):
            return None
        return price

    async def _indicative_last(self, instrument: Instrument) -> tuple[float | None, str | None, str | None, str | None]:
        """Return (last, as_of, source, reason) from the keyless quote adapter, or a reason it is absent."""
        yf = getattr(self.deps, "yfinance", None)
        if yf is None:
            return None, None, None, "No indicative quote adapter is wired, so a MARKET notional cannot be computed."
        from showme.engine.core.base_data_source import DataKind, DataRequest

        try:
            quote = await asyncio.wait_for(
                yf.fetch(DataRequest(
                    kind=DataKind.QUOTE,
                    instrument=instrument,
                    extra={"timeout": 2.0},
                )),
                timeout=2.5,
            )
        except Exception as exc:  # noqa: BLE001 — quote is best-effort; degrade honestly
            return None, None, None, f"Indicative quote unavailable ({type(exc).__name__}); MARKET notional not computed."
        try:
            last = float(getattr(quote, "last", None))
        except (TypeError, ValueError):
            last = None
        if last is None or not (0.0 < last < float("inf")):
            return None, None, None, "Indicative quote returned no usable last price; MARKET notional not computed."
        ts = getattr(quote, "timestamp", None)
        as_of = ts.isoformat() if hasattr(ts, "isoformat") else None
        source = getattr(quote, "source", None) or "yfinance"
        return last, as_of, str(source), None

    _US_VENUES = frozenset({"NASDAQ", "NYSE", "AMEX", "ARCA", "NYSEARCA", "BATS"})

    @classmethod
    def _listing_currency(cls, instrument: Instrument) -> tuple[str | None, str | None]:
        """(currency, reason) for a non-FX notional. Labelled only when explicitly known:
        a non-default instrument currency, or a US venue. Otherwise null with a reason,
        because Instrument.currency silently defaults to USD."""
        currency = str(instrument.currency or "").strip().upper()
        if currency and currency != "USD":
            return currency, None
        if str(instrument.exchange or "").strip().upper() in cls._US_VENUES:
            return "USD", None
        return None, (
            f"Listing currency for {instrument.symbol} is not explicitly known "
            "(the instrument carries the default currency); notional currency is not labelled."
        )

    async def _notional_fields(
        self, instrument: Instrument, quantity: float, limit_price: float | None,
    ) -> dict[str, Any]:
        """Pre-trade notional = quantity x (limit price, else indicative last), never a fabricated value."""
        fee_note = "No commission or fee estimate: no free fee source is wired."
        currency_reason: str | None = None
        if instrument.asset_class == AssetClass.FX:
            # An FX notional is denominated in the pair's quote leg, which is not
            # always instrument.currency (that field defaults to USD).
            quote_ccy = self._fx_quote_currency(instrument.symbol)
            if quote_ccy is None:
                return {
                    "reference_price": None,
                    "reference_price_basis": None,
                    "notional": None,
                    "notional_currency": None,
                    "notional_basis": "unavailable",
                    "notional_indicative": None,
                    "notional_as_of": None,
                    "notional_source": None,
                    "notional_reason": "FX quote currency could not be derived from the symbol; notional not computed.",
                    "notional_currency_reason": None,
                    "notional_note": fee_note,
                }
            currency = quote_ccy
        else:
            currency, currency_reason = self._listing_currency(instrument)
        if limit_price is not None:
            return {
                "reference_price": limit_price,
                "reference_price_basis": "limit_price",
                "notional": round(quantity * limit_price, 6),
                "notional_currency": currency,
                "notional_currency_reason": currency_reason,
                "notional_basis": "limit_price",
                "notional_indicative": False,
                "notional_as_of": _utc_now_iso(),
                "notional_source": None,
                "notional_reason": None,
                "notional_note": "quantity x limit price in quote currency; no contract multiplier applied. " + fee_note,
            }
        last, as_of, source, reason = await self._indicative_last(instrument)
        if last is None:
            return {
                "reference_price": None,
                "reference_price_basis": None,
                "notional": None,
                "notional_currency": currency,
                "notional_currency_reason": currency_reason,
                "notional_basis": "unavailable",
                "notional_indicative": None,
                "notional_as_of": None,
                "notional_source": None,
                "notional_reason": reason,
                "notional_note": fee_note,
            }
        return {
            "reference_price": last,
            "reference_price_basis": "indicative_last_quote",
            "notional": round(quantity * last, 6),
            "notional_currency": currency,
            "notional_currency_reason": currency_reason,
            "notional_basis": "indicative_last_quote",
            "notional_indicative": True,
            "notional_as_of": as_of,
            "notional_source": source,
            "notional_reason": None,
            "notional_note": "quantity x indicative last quote in quote currency; not an executable price. " + fee_note,
        }

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        if instrument is None:
            return await super().execute(instrument=None, **params)
        # Side has no default: a missing or blank side must never reach a broker
        # as BUY (data policy: no silent substitution on the armed path).
        # BBGT#2-RQ: type and TIF follow the same rule. A missing value is an
        # explicit input_required, never a silent MARKET / GTC substitution.
        side = self._ticket_field(params, ("side",))
        order_type = self._ticket_field(params, ("type", "order_type"))
        tif = self._ticket_field(params, ("tif", "time_in_force"))
        quantity = _float_param(params.get("quantity"))
        common: dict[str, Any] = {
            "broker": "paper",
            "symbol": instrument.symbol,
            "asset_class": instrument.asset_class.value,
            "side": side,
            "quantity": quantity,
            "order_type": order_type,
            "time_in_force": tif,
            "tif": tif,
        }
        # BBGT#1: an explicit asset class bypasses the symbol classifier, and
        # _select_broker would then route a CME Treasury future (ZN=F) to whichever
        # venue that class maps to (EQUITY -> alpaca, ETF -> alpaca, FX -> oanda,
        # CRYPTO -> binance, BOND/COMMODITY -> ibkr with the wrong margin model).
        # Only DERIVATIVE is the futures class, so every other explicit class is
        # refused before any preview or broker call.
        if instrument.asset_class != AssetClass.DERIVATIVE and _is_treasury_future_symbol(instrument.symbol):
            requested = instrument.asset_class.value
            return _ticket_input_error_result(
                self.code,
                instrument,
                {
                    "field": "asset_class",
                    "reason": (
                        f"{instrument.symbol} is a CME Treasury future and cannot be traded as "
                        f"{requested}: only a DERIVATIVE ticket is priced and routed as a futures "
                        "contract. Set the asset class to DERIVATIVE (IBKR desk) or leave it on "
                        "auto-detect."
                    ),
                },
                side=side or "",
                quantity=quantity,
                order_type=order_type or "",
                tif=tif or "",
            )
        if side is None:
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    **common,
                    "status": "input_required",
                    "field": "side",
                    "reason": "Side is required: choose BUY or SELL before previewing or submitting.",
                    "next_actions": ["Pick BUY or SELL in the ticket controls."],
                },
                sources=["paper_ticket"],
                metadata={"preview_only": True},
            )
        # Reject unknown enum values before anything is previewed or armed:
        # previously "HOLD" / "FOO" were echoed back as a valid preview.
        # A missing (None) type/TIF is handled by the input_required check below.
        for field_name, value, allowed in (
            ("side", side, self._SIDES),
            ("order_type", order_type, self._ORDER_TYPES),
            ("tif", tif, self._TIFS),
        ):
            if value is not None and value not in allowed:
                return FunctionResult(
                    code=self.code,
                    instrument=instrument,
                    data={
                        **common,
                        "status": "input_error",
                        "field": field_name,
                        "value": value,
                        "allowed": list(allowed),
                        "reason": f"{field_name.upper()} '{value}' is not supported; use one of {', '.join(allowed)}.",
                        "next_actions": ["Pick a supported value in the ticket controls and preview again."],
                    },
                    sources=["paper_ticket"],
                    metadata={"preview_only": True},
                )
        for missing_field, label, choices in (
            ("order_type", "Type", "MARKET or LIMIT"),
            ("tif", "TIF", "DAY, GTC, IOC or FOK"),
        ):
            if {"order_type": order_type, "tif": tif}[missing_field] is None:
                return FunctionResult(
                    code=self.code,
                    instrument=instrument,
                    data={
                        **common,
                        "status": "input_required",
                        "field": missing_field,
                        "reason": f"{label} is required: choose {choices} before previewing or submitting.",
                        "next_actions": [f"Pick a {label} value in the ticket controls."],
                    },
                    sources=["paper_ticket"],
                    metadata={"preview_only": True},
                )
        limit_price = self._limit_price(params) if order_type == "LIMIT" else None
        if order_type == "LIMIT" and limit_price is None:
            # A LIMIT ticket without a positive price must not preview as valid
            # or reach the broker with price=None.
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    **common,
                    "status": "input_required",
                    "field": "price",
                    "reason": "LIMIT order needs a limit price greater than zero before it can be previewed or submitted.",
                    "next_actions": [
                        "Enter a limit price in the ticket controls.",
                        "Or set Type to MARKET.",
                    ],
                },
                sources=["paper_ticket"],
                metadata={"preview_only": True},
            )
        # EMSX reads the raw params (str(...).upper() with no strip, and the
        # price passed straight to the broker order), so hand it the validated
        # ticket values instead of what the caller typed.
        ticket_params = {
            **params,
            "side": side,
            "type": order_type,
            "order_type": order_type,
            "tif": tif,
            "time_in_force": tif,
            "price": limit_price,
        }
        result = await super().execute(instrument=instrument, **ticket_params)
        if isinstance(result.data, dict) and result.data.get("status") in {"preview", "submitted"}:
            result.data.update(await self._notional_fields(instrument, quantity, limit_price))
        return result


# TCA is canonically registered via showme.engine.functions.trade.tca (TCAFunction).
# The legacy stub here was deleted to avoid the duplicate-code drift flagged in
# ARCH-10/PY-LINT-08.


def _float_param(value: Any, default: float = 0.0) -> float:
    try:
        return float(value if value not in (None, "") else default)
    except Exception:
        return default


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return False
    return str(value).strip().lower() in {"1", "true", "yes", "on"}


# WB1-G16: the EMSX/TSOX ticket contract. BBGT and FXGO inherit
# EMSXFunction.execute too and are deliberately excluded here.
_STRICT_TICKET_CODES = frozenset({"EMSX", "TSOX"})
_TICKET_SIDES = ("BUY", "SELL")
_TICKET_ORDER_TYPES = ("MARKET", "LIMIT")
_TICKET_TIFS = ("DAY", "GTC", "IOC", "FOK")
_TICKET_LEVERAGE_MAX = 125  # EMSX seed leverage max


def _validate_ticket_fields(
    *, quantity: float, side: str, order_type: str, tif: str, price: Any, leverage: Any,
) -> tuple[dict[str, str] | None, dict[str, Any]]:
    """Check a ticket against the EMSX/TSOX seed options and ranges.

    Returns ``(error, normalised)``. ``error`` is ``{"field", "reason"}`` for
    the first invalid field, else None. ``normalised`` holds the values the
    preview and the broker order are built from: ``price`` is None on MARKET
    and a positive float on LIMIT, ``leverage`` is an int or None.
    """
    def _bad(field: str, reason: str) -> tuple[dict[str, str], dict[str, Any]]:
        return {"field": field, "reason": reason}, {}

    if not math.isfinite(quantity) or quantity <= 0:
        return _bad("quantity", "Quantity must be a finite number greater than 0.")
    if side not in _TICKET_SIDES:
        return _bad("side", f"side must be BUY or SELL; got {side!r}.")
    if order_type not in _TICKET_ORDER_TYPES:
        return _bad("order_type", f"order_type must be MARKET or LIMIT; got {order_type!r}.")
    if tif not in _TICKET_TIFS:
        return _bad("tif", f"tif must be one of DAY, GTC, IOC, FOK; got {tif!r}.")
    limit_price: float | None = None
    if order_type == "LIMIT":
        try:
            limit_price = float(price) if price not in (None, "") else float("nan")
        except (TypeError, ValueError):
            limit_price = float("nan")
        if not math.isfinite(limit_price) or limit_price <= 0:
            return _bad("price", "LIMIT tickets need a limit price greater than 0.")
    lev: int | None = None
    if leverage not in (None, ""):
        try:
            lev_f = float(leverage)
        except (TypeError, ValueError):
            lev_f = float("nan")
        if (
            not math.isfinite(lev_f)
            or lev_f != int(lev_f)
            or not 1 <= lev_f <= _TICKET_LEVERAGE_MAX
        ):
            return _bad(
                "leverage",
                f"leverage must be a whole number from 1 to {_TICKET_LEVERAGE_MAX}; got {leverage!r}.",
            )
        lev = int(lev_f)
    return None, {"side": side, "order_type": order_type, "tif": tif,
                  "price": limit_price, "leverage": lev}


def _ticket_input_error_result(
    code: str, instrument: Instrument, error: dict[str, str], *,
    side: str, quantity: float, order_type: str, tif: str,
) -> FunctionResult:
    """Honest ``input_error`` for an invalid ticket; nothing reaches a broker."""
    field = error["field"]
    return FunctionResult(
        code=code,
        instrument=instrument,
        data={
            "status": "input_error",
            "reason": error["reason"],
            "field": field,
            "broker": "paper",
            "submit": False,
            "symbol": instrument.symbol,
            "asset_class": instrument.asset_class.value,
            "side": side,
            # NaN/inf cannot be serialised as JSON, so echo them as null.
            "quantity": quantity if math.isfinite(quantity) else None,
            "order_type": order_type,
            "time_in_force": tif,
            "tif": tif,
            "price": None,
            "leverage": None,
            "next_actions": [
                f"Correct the {field} field in the ticket controls and preview again.",
                "Nothing was sent to a broker.",
            ],
        },
        sources=["paper_ticket"],
        metadata={"preview_only": True, "submitted": False},
    )


def _tsox_analytics_not_computed() -> dict[str, Any]:
    """Explicit TSOX analytics state: listed, never estimated or defaulted."""
    return {
        "status": "not_computed",
        "reason": (
            "DV01, accrued interest, dirty price, settlement date and contract multiplier "
            "need the bond's modified duration, coupon schedule or the contract specification. "
            "The ticket inputs do not carry them and this ticket does not source them, "
            "so none are estimated."
        ),
        "not_computed": [
            "dv01", "accrued_interest", "dirty_price",
            "settlement_date", "contract_multiplier", "notional_face",
        ],
    }


def _paper_mode_enabled(value: Any) -> bool:
    """Safe-default parser for the ticket ``paper_mode`` guard (F9/C).

    Fail CLOSED: only an explicit falsy literal (``False`` / ``"false"`` /
    ``"0"`` / ``"no"`` / ``"off"``) disarms paper mode. Absent, ``None`` and
    any unrecognised value keep the ticket in paper mode, so a malformed API
    or agent call can never reach a live broker by accident.
    """
    if value is None:
        return True
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    return str(value).strip().lower() not in {"0", "false", "no", "off"}
