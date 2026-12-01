"""Per-agent paper book for Alpha Arena, built on the shared PaperBroker.

Each round the agent's target weights are turned into market orders against
the broker: the order size is target notional divided by the snapshot price,
minus the current signed holding. Fees and adverse slippage come from the
broker's own ``fee_bps`` / ``slippage_bps``. Symbols without a price this round
are skipped (a gap, never a zero price) and their holdings are carried at the
last known price.
"""

from __future__ import annotations

import math
from typing import Any, Mapping

from showme.brokers.base import OrderSide, OrderType, Position
from showme.brokers.paper import PaperBroker
from showme.strategies.fee_funding import funding_payment, side_sign

MIN_TRADE_NOTIONAL = 1.0
MAX_TRADE_LOG = 500
MAX_DECISION_LOG = 300
MAX_FUNDING_LOG = 500
# Full prompt text is kept for the newest decisions only; older ones keep their hash and size.
MAX_PROMPT_TEXT_LOG = 20


def _signed(side: OrderSide, qty: float) -> float:
    return qty if side == OrderSide.BUY else -qty


class AgentBook:
    def __init__(
        self,
        name: str,
        starting_capital: float,
        *,
        fee_bps: float,
        slippage_bps: float,
    ) -> None:
        self.name = name
        self.starting_capital = float(starting_capital)
        self.fee_bps = float(fee_bps)
        self.broker = PaperBroker(
            starting_capital, name=f"arena:{name}", fee_bps=fee_bps, slippage_bps=slippage_bps
        )
        self.trades: list[dict[str, Any]] = []
        self.decisions: list[dict[str, Any]] = []
        self.equity_curve: list[dict[str, Any]] = []
        self.traded_notional = 0.0
        self.tokens = 0
        self.realised_fills: list[float] = []
        # Protective stops by symbol: {"price": level, "set_bar_ms": bar it was set on, "side": "buy"|"sell"}.
        # A stop acts only on a bar newer than the one it was set on.
        self.stops: dict[str, dict[str, Any]] = {}
        self.funding_paid = 0.0
        self.funding_log: list[dict[str, Any]] = []

    # ── Holdings ────────────────────────────────────────────────────────

    def weight(self, symbol: str, prices: Mapping[str, float]) -> float:
        """Signed holding of ``symbol`` as a fraction of current equity, at ``prices``."""
        equity = self.mark(prices)
        price = prices.get(symbol)
        if equity <= 0 or price is None or not math.isfinite(price) or price <= 0:
            return 0.0
        return self.signed_qty(symbol) * float(price) / equity

    def set_stop(self, symbol: str, price: float, *, bar_ms: int) -> None:
        pos = self.broker._positions.get(symbol)
        if pos is None:
            return
        self.stops[symbol] = {"price": float(price), "set_bar_ms": int(bar_ms), "side": pos.side.value}

    def clear_stop(self, symbol: str) -> None:
        self.stops.pop(symbol, None)

    async def exit_stops(
        self,
        prices: Mapping[str, float],
        bar_ms: Mapping[str, int],
        *,
        when_ms: int,
        round_no: int,
    ) -> list[dict[str, Any]]:
        """Paper exits for stops the next bar has reached, filled at the stop level.

        Only a bar newer than the bar a stop was set on can trigger it. A long is
        closed when the bar's close is at or below its stop; a short when at or
        above. The exit is a market order priced at the stop level, so the broker's
        fee and slippage apply to it like any other fill.
        """
        exits: list[dict[str, Any]] = []
        for sym, stop in list(self.stops.items()):
            pos = self.broker._positions.get(sym)
            if pos is None or pos.quantity <= 0:
                self.stops.pop(sym, None)
                continue
            last = prices.get(sym)
            bar = bar_ms.get(sym)
            if last is None or bar is None or int(bar) <= int(stop["set_bar_ms"]):
                continue
            long_position = pos.side == OrderSide.BUY
            reached = float(last) <= stop["price"] if long_position else float(last) >= stop["price"]
            if not reached:
                continue
            held = self.signed_qty(sym)
            trade = await self._trade(
                sym, -held, held, float(stop["price"]), when_ms, round_no, reason="stop",
            )
            self.stops.pop(sym, None)
            exits.append(trade)
        return exits

    def accrue_funding(
        self,
        symbol: str,
        events: list[tuple[int, float]],
        *,
        price: float,
    ) -> list[dict[str, Any]]:
        """Charge the held position each funding event in ``events``; returns the entries charged.

        Notional is the position quantity at ``price`` (the last mark before the round).
        A long pays a positive rate and a short receives it, the same rule as the
        strategy backtest (strategies/fee_funding.py).
        """
        pos = self.broker._positions.get(symbol)
        if pos is None or pos.quantity <= 0 or not events:
            return []
        notional = float(pos.quantity) * float(price)
        sign_side = side_sign(pos.side.value)
        entries: list[dict[str, Any]] = []
        for t, rate in events:
            payment = funding_payment(notional, rate, pos.side.value)
            self.broker.cash -= payment
            self.funding_paid += payment
            entry = {
                "t": int(t),
                "symbol": symbol,
                "side": "long" if sign_side > 0 else "short",
                "rate": rate,
                "notional": round(notional, 4),
                "payment": round(payment, 6),
            }
            entries.append(entry)
            self.funding_log.append(entry)
        if len(self.funding_log) > MAX_FUNDING_LOG:
            del self.funding_log[: len(self.funding_log) - MAX_FUNDING_LOG]
        return entries

    # ── Holdings (continued) ────────────────────────────────────────────

    def held_symbols(self) -> list[str]:
        return list(self.broker._positions.keys())

    def signed_qty(self, symbol: str) -> float:
        pos = self.broker._positions.get(symbol)
        return _signed(pos.side, pos.quantity) if pos else 0.0

    def mark(self, prices: Mapping[str, float]) -> float:
        """Cash plus holdings. Holdings without a fresh price use their last known one."""
        total = self.broker.cash
        for sym, pos in self.broker._positions.items():
            px = prices.get(sym)
            if px is not None and math.isfinite(px) and px > 0:
                pos.current_price = float(px)
            ref = pos.current_price if pos.current_price is not None else pos.entry_price
            if ref is None:
                continue
            total += _signed(pos.side, pos.quantity) * float(ref)
        return total

    def unrealised_pnl(self) -> float:
        total = 0.0
        for pos in self.broker._positions.values():
            if pos.current_price is None or pos.entry_price is None:
                continue
            total += (float(pos.current_price) - float(pos.entry_price)) * _signed(pos.side, pos.quantity)
        return total

    def positions_view(self) -> list[dict[str, Any]]:
        rows = []
        for sym, pos in sorted(self.broker._positions.items()):
            rows.append(
                {
                    "symbol": sym,
                    "quantity": round(_signed(pos.side, pos.quantity), 8),
                    "entry_price": pos.entry_price,
                    "last_price": pos.current_price,
                }
            )
        return rows

    @property
    def fees_paid(self) -> float:
        return self.broker.fees_paid

    # ── Trading ─────────────────────────────────────────────────────────

    async def rebalance(
        self,
        targets: Mapping[str, float],
        prices: Mapping[str, float],
        *,
        when_ms: int,
        round_no: int,
    ) -> list[dict[str, Any]]:
        equity = self.mark(prices)
        plan: list[tuple[str, float, float, float]] = []
        for sym in sorted(set(targets) | set(self.held_symbols())):
            price = prices.get(sym)
            if price is None or not math.isfinite(price) or price <= 0:
                continue
            target_qty = float(targets.get(sym, 0.0)) * equity / float(price)
            held = self.signed_qty(sym)
            delta = target_qty - held
            if abs(delta) * float(price) < MIN_TRADE_NOTIONAL:
                continue
            plan.append((sym, delta, held, float(price)))
        # Reductions first: selling out of a position frees cash before any buy is
        # charged, so a rotation never drives the book's cash negative mid-round.
        plan.sort(key=lambda item: (item[1] > 0, item[0]))
        fills: list[dict[str, Any]] = []
        for sym, delta, held, price in plan:
            fills.append(await self._trade(sym, delta, held, price, when_ms, round_no))
        return fills

    async def _trade(
        self,
        sym: str,
        delta: float,
        held: float,
        price: float,
        when_ms: int,
        round_no: int,
        *,
        reason: str = "rebalance",
    ) -> dict[str, Any]:
        side = OrderSide.BUY if delta > 0 else OrderSide.SELL
        qty = abs(delta)
        before = self.broker._positions.get(sym)
        entry_before = before.entry_price if before else None
        fees_before = self.broker.fees_paid
        order = await self.broker.submit_order(
            symbol=sym,
            side=side,
            quantity=qty,
            order_type=OrderType.MARKET,
            notes=f"last:{price!r}",
        )
        fill_px = float(order.avg_fill_price or price)
        fee = self.broker.fees_paid - fees_before
        notional = qty * fill_px
        self.traded_notional += notional

        closing = 0.0
        realised_gross: float | None = None
        if held * delta < 0 and entry_before is not None:
            closing = min(qty, abs(held))
            direction = 1.0 if held > 0 else -1.0
            realised_gross = (fill_px - float(entry_before)) * closing * direction
        realised_net = None if realised_gross is None else realised_gross - fee
        if realised_net is not None:
            self.realised_fills.append(realised_net)

        trade = {
            "t": when_ms,
            "round": round_no,
            "symbol": sym,
            "side": side.value,
            "quantity": round(qty, 8),
            "reference_price": price,
            "fill_price": round(fill_px, 8),
            "notional": round(notional, 4),
            "fee": round(fee, 6),
            "realised_pnl_net": None if realised_net is None else round(realised_net, 6),
            "reason": reason,
        }
        self.trades.append(trade)
        if len(self.trades) > MAX_TRADE_LOG:
            del self.trades[: len(self.trades) - MAX_TRADE_LOG]
        return trade

    def record_decision(self, entry: dict[str, Any]) -> None:
        self.decisions.append(entry)
        if len(self.decisions) > MAX_DECISION_LOG:
            del self.decisions[: len(self.decisions) - MAX_DECISION_LOG]
        # Keep the full prompt for the newest decisions only; the hash and size stay for all of them.
        if len(self.decisions) > MAX_PROMPT_TEXT_LOG:
            self.decisions[-MAX_PROMPT_TEXT_LOG - 1].pop("prompt", None)

    def record_equity(self, when_ms: int, equity: float) -> None:
        self.equity_curve.append({"t": when_ms, "equity": round(equity, 6)})

    # ── Persistence ─────────────────────────────────────────────────────

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "starting_capital": self.starting_capital,
            "fee_bps": self.fee_bps,
            "slippage_bps": self.broker.slippage_bps,
            "cash": self.broker.cash,
            "fees_paid": self.broker.fees_paid,
            "positions": [
                {
                    "symbol": p.symbol,
                    "side": p.side.value,
                    "quantity": p.quantity,
                    "entry_price": p.entry_price,
                    "current_price": p.current_price,
                    "realized_pnl": p.realized_pnl,
                }
                for p in self.broker._positions.values()
            ],
            "trades": self.trades,
            "decisions": self.decisions,
            "equity_curve": self.equity_curve,
            "traded_notional": self.traded_notional,
            "tokens": self.tokens,
            "realised_fills": self.realised_fills,
            "stops": self.stops,
            "funding_paid": self.funding_paid,
            "funding_log": self.funding_log,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "AgentBook":
        book = cls(
            str(data["name"]),
            float(data["starting_capital"]),
            fee_bps=float(data.get("fee_bps", 0.0)),
            slippage_bps=float(data.get("slippage_bps", 0.0)),
        )
        book.broker.cash = float(data.get("cash", book.starting_capital))
        book.broker.fees_paid = float(data.get("fees_paid", 0.0))
        for raw in data.get("positions", []):
            pos = Position(
                symbol=str(raw["symbol"]),
                side=OrderSide(raw["side"]),
                quantity=float(raw["quantity"]),
                entry_price=raw.get("entry_price"),
                current_price=raw.get("current_price"),
                realized_pnl=float(raw.get("realized_pnl") or 0.0),
            )
            book.broker._positions[pos.symbol] = pos
        book.trades = list(data.get("trades", []))
        book.decisions = list(data.get("decisions", []))
        book.equity_curve = list(data.get("equity_curve", []))
        book.traded_notional = float(data.get("traded_notional", 0.0))
        book.tokens = int(data.get("tokens", 0))
        book.realised_fills = [float(x) for x in data.get("realised_fills", [])]
        book.stops = {
            str(sym): {
                "price": float(raw["price"]),
                "set_bar_ms": int(raw["set_bar_ms"]),
                "side": str(raw.get("side", "buy")),
            }
            for sym, raw in dict(data.get("stops") or {}).items()
        }
        book.funding_paid = float(data.get("funding_paid", 0.0))
        book.funding_log = list(data.get("funding_log", []))
        return book
