"""Alpaca broker adapter — US equity, paper + live commission-free."""

from __future__ import annotations

import asyncio
import os
from typing import Any

from showme.engine.core.broker import (
    BaseBroker, BrokerOrder, BrokerPosition, BrokerBalance, OrderSide, OrderType
)


class AlpacaBrokerAdapter(BaseBroker):
    name = "alpaca"
    supports_short = True
    supports_leverage = False
    supported_asset_classes = ("EQUITY", "ETF")

    def __init__(self, config: dict[str, Any] | None = None) -> None:
        super().__init__(config)
        self.api_key = os.environ.get("ALPACA_API_KEY", "")
        self.api_secret = os.environ.get("ALPACA_API_SECRET", "")
        self.use_paper = os.environ.get("ALPACA_USE_PAPER", "true").lower() == "true"
        self._client = None

    async def connect(self) -> None:
        try:
            from alpaca.trading.client import TradingClient  # type: ignore
            self._client = TradingClient(self.api_key, self.api_secret, paper=self.use_paper)
            self._connected = True
        except Exception:
            self._connected = False

    async def disconnect(self) -> None:
        self._connected = False
        self._client = None

    async def place_order(self, order: BrokerOrder) -> str:
        if not self._connected:
            await self.connect()
        if not self._client:
            return "alpaca:disconnected"
        from alpaca.trading.requests import MarketOrderRequest, LimitOrderRequest  # type: ignore
        from alpaca.trading.enums import OrderSide as ASide, TimeInForce as ATIF  # type: ignore
        side = ASide.BUY if order.side == OrderSide.BUY else ASide.SELL
        tif = ATIF.GTC
        req = (LimitOrderRequest if order.order_type == OrderType.LIMIT else MarketOrderRequest)(
            symbol=order.instrument.symbol, qty=order.quantity, side=side, time_in_force=tif,
            **({"limit_price": order.price} if order.order_type == OrderType.LIMIT else {})
        )
        # alpaca-py's TradingClient is a sync HTTP SDK — never call it on
        # the event loop; a slow order request would stall every stream.
        result = await asyncio.to_thread(self._client.submit_order, req)
        return str(result.id)

    async def cancel_order(self, order_id: str) -> bool:
        if not self._client:
            return False
        try:
            await asyncio.to_thread(self._client.cancel_order_by_id, order_id)
            return True
        except Exception:
            return False

    async def get_open_orders(self) -> list[dict[str, Any]]:
        if not self._client:
            return []
        try:
            orders = await asyncio.to_thread(self._client.get_orders)
            return [o.model_dump() for o in orders]
        except Exception:
            return []

    async def get_closed_orders(self, limit: int = 200) -> list[dict[str, Any]]:
        """Closed orders (filled, cancelled, expired) so fills can be recorded after an order leaves the open list."""
        if not self._client:
            return []
        try:
            from alpaca.trading.enums import QueryOrderStatus  # type: ignore
            from alpaca.trading.requests import GetOrdersRequest  # type: ignore

            request = GetOrdersRequest(status=QueryOrderStatus.CLOSED, limit=max(1, min(int(limit), 500)))
            orders = await asyncio.to_thread(self._client.get_orders, request)
            return [o.model_dump() for o in orders]
        except Exception:
            return []

    async def get_positions(self) -> list[BrokerPosition]:
        if not self._client:
            return []
        try:
            from showme.engine.core.instrument import Instrument, AssetClass
            positions = await asyncio.to_thread(self._client.get_all_positions)
            return [
                BrokerPosition(
                    instrument=Instrument(symbol=p.symbol, asset_class=AssetClass.EQUITY,
                                           exchange=p.exchange or None,
                                           currency="USD"),
                    quantity=float(p.qty), avg_price=float(p.avg_entry_price),
                    unrealized_pnl=float(p.unrealized_pl or 0),
                ) for p in positions
            ]
        except Exception:
            return []

    async def get_balance(self) -> list[BrokerBalance]:
        if not self._client:
            return []
        try:
            acc = await asyncio.to_thread(self._client.get_account)
            return [BrokerBalance(currency="USD", total=float(acc.equity),
                                   available=float(acc.cash))]
        except Exception:
            return []
