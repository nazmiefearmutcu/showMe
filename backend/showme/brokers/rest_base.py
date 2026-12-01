"""Shared httpx REST plumbing for the native broker adapters.

Every native adapter (IBKR Client Portal, Upstox, Angel One, Dhan, Fyers,
Shoonya) derives from :class:`RestBroker`. It owns the parts that must be
identical everywhere:

* credentials come from the saved credential record; a missing secret raises
  :class:`NotConfigured` instead of calling the vendor anonymously;
* the HTTP transport is injectable (``httpx.MockTransport`` in tests), so no
  test ever reaches the network;
* trading calls are gated on the credential's ``trade`` permission;
* a vendor error becomes :class:`BrokerError` with the status code, never an
  empty result that could be mistaken for a flat, funded account.
"""
from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from .base import (
    BaseBroker,
    BrokerError,
    NotConfigured,
    NotSupported,
    Order,
    OrderSide,
    OrderStatus,
    OrderType,
    Position,
)

OPEN_STATUSES: frozenset[OrderStatus] = frozenset({
    OrderStatus.NEW,
    OrderStatus.ACCEPTED,
    OrderStatus.PARTIALLY_FILLED,
})


class RestBroker(BaseBroker):
    """Base for httpx-backed adapters.

    Subclasses set ``name``, ``base_url`` and ``required_secrets``, return vendor
    auth headers from :meth:`_headers`, and implement the BaseBroker contract
    with :meth:`_request`.
    """

    name: str = "rest"
    base_url: str = ""
    required_secrets: tuple[str, ...] = ()

    def __init__(
        self,
        *,
        secrets: dict[str, str] | None = None,
        permissions: Sequence[str] | None = None,
        base_url: str | None = None,
        transport: Any | None = None,
        timeout: float = 15.0,
    ) -> None:
        self._secrets = {str(k): str(v or "").strip() for k, v in (secrets or {}).items()}
        self._permissions: tuple[str, ...] | None = (
            tuple(permissions) if permissions is not None else None
        )
        if base_url:
            self.base_url = base_url.rstrip("/")
        self._transport = transport
        self._timeout = timeout

    # ── configuration ────────────────────────────────────────────────────

    def _secret(self, key: str) -> str:
        value = self._secrets.get(key, "")
        if not value:
            raise NotConfigured(f"{self.name}: credential field '{key}' is not saved")
        return value

    def _check_required(self) -> None:
        for key in self.required_secrets:
            self._secret(key)

    def _require(self, perm: str) -> None:
        if self._permissions is not None and perm not in self._permissions:
            raise NotSupported(
                f"credential lacks '{perm}' permission "
                f"(has: {','.join(self._permissions) or 'none'})"
            )

    def _headers(self) -> dict[str, str]:
        """Vendor auth headers. Subclasses override and read their secrets here."""
        return {"Accept": "application/json"}

    def _client_kwargs(self) -> dict[str, Any]:
        kwargs: dict[str, Any] = {
            "base_url": self.base_url,
            "headers": self._headers(),
            "timeout": self._timeout,
        }
        if self._transport is not None:
            kwargs["transport"] = self._transport
        return kwargs

    def _unreachable(self, exc: Exception) -> BrokerError:
        return BrokerError(f"{self.name}: request failed ({type(exc).__name__}: {exc})")

    # ── transport ────────────────────────────────────────────────────────

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json: Any | None = None,
        data: dict[str, Any] | None = None,
        content: bytes | None = None,
        headers: dict[str, str] | None = None,
    ) -> Any:
        """Send one request. ``content`` is sent byte-for-byte, so an adapter that
        signs its body (ICICI Breeze) signs exactly what leaves the process.
        ``headers`` are merged over the adapter's default headers for this call."""
        import httpx  # lazy: importing this module never touches the network stack

        # Headers are built from the secrets, so a missing secret is reported
        # before any request leaves the process.
        self._check_required()
        try:
            kwargs = self._client_kwargs()
            if headers:
                kwargs["headers"] = {**kwargs["headers"], **headers}
            async with httpx.AsyncClient(**kwargs) as client:
                res = await client.request(
                    method, path, params=params, json=json, data=data, content=content,
                )
        except httpx.TransportError as exc:
            raise self._unreachable(exc) from exc
        if res.status_code >= 400:
            raise BrokerError(f"{self.name} {method} {path}: HTTP {res.status_code} {res.text[:240]}")
        if not res.content:
            return {}
        try:
            return res.json()
        except ValueError as exc:
            raise BrokerError(f"{self.name} {method} {path}: non-JSON response") from exc

    # ── shared behaviour ─────────────────────────────────────────────────

    async def connection_status(self) -> dict[str, Any]:
        """Live probe used by AIM and the credential route.

        Returns ``{"state": "connected" | "not_configured" | "error", "detail"}``.
        It never raises: an unconfigured or unreachable adapter is a state.
        """
        try:
            await self.account()
        except NotConfigured as exc:
            return {"state": "not_configured", "detail": str(exc)}
        except Exception as exc:  # noqa: BLE001 - reported as a state
            return {"state": "error", "detail": str(exc) or type(exc).__name__}
        return {"state": "connected", "detail": "live account call answered"}

    async def close_position(self, symbol: str, *, quantity: float | None = None) -> Order:
        positions = await self.list_positions()
        match = next((p for p in positions if p.symbol.upper() == symbol.upper()), None)
        if match is None:
            raise BrokerError(f"{self.name}: no open position in {symbol}")
        qty = float(quantity) if quantity is not None else float(match.quantity)
        if qty <= 0 or qty > float(match.quantity):
            raise BrokerError(f"{self.name}: close quantity {qty} outside 0..{match.quantity}")
        side = OrderSide.SELL if match.side == OrderSide.BUY else OrderSide.BUY
        return await self.submit_order(
            symbol=match.symbol, side=side, quantity=qty, order_type=OrderType.MARKET,
        )

    async def aclose(self) -> None:
        return None


def side_of(value: Any) -> OrderSide:
    """Map vendor buy/sell markers (text, +1/-1, B/S) to :class:`OrderSide`."""
    text = str(value).strip().upper()
    if text in {"BUY", "B", "1", "+1", "1.0", "LONG"}:
        return OrderSide.BUY
    return OrderSide.SELL


def as_float(value: Any, default: float | None = None) -> float | None:
    """Vendor numbers arrive as strings or numbers. Blanks are gaps, not zeros."""
    if value is None or value == "":
        return default
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    return number if number == number else default  # NaN -> default


def position_from(
    symbol: str,
    signed_quantity: float,
    *,
    entry_price: float | None = None,
    current_price: float | None = None,
    unrealized_pnl: float | None = None,
    realized_pnl: float = 0.0,
    raw: dict[str, Any] | None = None,
) -> Position:
    """Position with the direction in ``side`` and the absolute size in ``quantity``."""
    side = OrderSide.BUY if signed_quantity >= 0 else OrderSide.SELL
    return Position(
        symbol=symbol,
        side=side,
        quantity=abs(float(signed_quantity)),
        entry_price=entry_price,
        current_price=current_price,
        unrealized_pnl=unrealized_pnl,
        realized_pnl=realized_pnl,
        raw=raw or {},
    )


def check_prices(order_type: OrderType, limit_price: float | None, stop_price: float | None) -> None:
    """Refuse a LIMIT or STOP order whose price is missing or not positive.

    An adapter must never send ``0`` as a price to a live exchange: the vendor
    would either reject it or fill at a price the user never chose.
    """
    kind = getattr(order_type, "value", order_type)
    if order_type in (OrderType.LIMIT, OrderType.STOP_LIMIT):
        if limit_price is None or not float(limit_price) > 0:
            raise BrokerError(f"{kind} order needs a positive limit price")
    if order_type in (OrderType.STOP, OrderType.STOP_LIMIT):
        if stop_price is None or not float(stop_price) > 0:
            raise BrokerError(f"{kind} order needs a positive stop price")


def expect_rows(payload: Any, label: str) -> list[dict[str, Any]]:
    """Vendor row list. ``None``/empty means an empty book; a list keeps its dict
    rows; any other payload is an error, never a silent flat account."""
    if payload is None or payload == {} or payload == "":
        return []
    if not isinstance(payload, list):
        raise BrokerError(f"{label}: unexpected payload (expected a list of rows)")
    return [row for row in payload if isinstance(row, dict)]


def filter_status(orders: list[Order], status: str) -> list[Order]:
    """``open`` keeps working orders, ``closed`` keeps finished ones, and any
    other value matches the normalised status name."""
    key = (status or "open").lower()
    if key == "open":
        return [o for o in orders if o.status in OPEN_STATUSES]
    if key == "closed":
        return [o for o in orders if o.status not in OPEN_STATUSES]
    return [o for o in orders if o.status.value == key]


__all__ = [
    "RestBroker",
    "OPEN_STATUSES",
    "as_float",
    "check_prices",
    "expect_rows",
    "filter_status",
    "position_from",
    "side_of",
]
