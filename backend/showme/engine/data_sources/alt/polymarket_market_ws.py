"""Keyless Polymarket CLOB market channel: live book snapshots and last-trade prints.

Public endpoint, no account or key:
    wss://ws-subscriptions-clob.polymarket.com/ws/market
    subscribe: {"assets_ids": [<token id>...], "type": "market"}

Design rules (same as polymarket_detail):

- Book snapshots are throttled: a new snapshot for an asset is committed at
  most once every ``THROTTLE_SECONDS``; intermediate snapshots are coalesced
  and the latest pending one is committed on the next read.
- A snapshot is only served while it is fresh (``FRESH_SECONDS``). When the
  socket is down or the asset has gone quiet, callers get ``None`` and fall
  back to the REST ``/book`` poll. Nothing is invented.
- Live prints are kept per condition id, de-duplicated, capped at
  ``TRADE_CAP`` rows (newest kept).
- The socket only starts when ``ENABLED`` is true (env ``SHOWME_POLY_MARKET_WS``,
  default on). Tests turn it off and mock HTTP instead.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import time
from collections.abc import Callable, Iterable
from typing import Any

from showme.engine.data_sources.alt import polymarket_detail as pd

WS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/market"
THROTTLE_SECONDS = 0.5
FRESH_SECONDS = 5.0
TRADE_CAP = 500
SOURCE_LABEL = "CLOB WS"
ENABLED = os.environ.get("SHOWME_POLY_MARKET_WS", "1").strip() != "0"

_DIGITS = set("0123456789")


def parse_market_message(message: Any) -> list[dict[str, Any]]:
    """Decode one market-channel frame into events. Unknown frames yield nothing.

    A frame may be a single object or a JSON list of objects. Events:
      {"kind": "book", "asset_id", "market", "book": <parse_book output>}
      {"kind": "trade", "asset_id", "market", "trade": <parse_trades row>}
    """
    items = message if isinstance(message, list) else [message]
    out: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        kind = item.get("event_type")
        asset = item.get("asset_id")
        if asset in (None, ""):
            continue
        asset = str(asset)
        market = item.get("market")
        if kind == "book":
            book = pd.parse_book(item)
            if book.get("tick_size") is None:
                book["tick_size"] = pd._f(item.get("tick_size"))
            out.append({"kind": "book", "asset_id": asset, "market": market, "book": book})
        elif kind == "last_trade_price":
            ts = item.get("timestamp")
            price, size = item.get("price"), item.get("size")
            key = f"ws:{asset}:{ts}:{price}:{size}:{item.get('side')}"
            rows = pd.parse_trades([{
                "price": price, "size": size, "side": item.get("side"),
                "timestamp": ts, "transactionHash": key,
            }])
            if rows:
                row = rows[0]
                row["id"] = key
                row["source"] = SOURCE_LABEL
                out.append({"kind": "trade", "asset_id": asset, "market": market, "trade": row})
    return out


class MarketChannel:
    """In-process cache fed by one public socket. The clock is injectable for tests."""

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._assets: set[str] = set()
        self._books: dict[str, dict[str, Any]] = {}
        self._books_at: dict[str, float] = {}
        self._last_commit: dict[str, float] = {}
        self._pending: dict[str, tuple[dict[str, Any], float]] = {}
        self._trades: dict[str, dict[str, dict[str, Any]]] = {}
        self._task: asyncio.Task[None] | None = None
        self._socket: Any = None
        self.connected = False

    # ── ingest (pure, deterministic) ────────────────────────────────────
    def ingest(self, message: Any) -> int:
        """Apply one decoded frame. Returns the number of events applied."""
        events = parse_market_message(message)
        for event in events:
            if event["kind"] == "book":
                self._offer_book(event["asset_id"], event["book"])
            else:
                self._add_trade(event["market"] or event["asset_id"], event["trade"])
        return len(events)

    def _offer_book(self, asset: str, book: dict[str, Any]) -> None:
        now = self._clock()
        last = self._last_commit.get(asset)
        if last is None or now - last >= THROTTLE_SECONDS:
            self._commit(asset, book, data_at=now, now=now)
        else:
            # Keep the arrival time with the pending snapshot: freshness is the
            # age of the data, not the moment a read happened to commit it.
            self._pending[asset] = (book, now)

    def _commit(self, asset: str, book: dict[str, Any], *, data_at: float, now: float) -> None:
        self._books[asset] = book
        self._books_at[asset] = data_at
        self._last_commit[asset] = now
        self._pending.pop(asset, None)

    def _add_trade(self, market: str, trade: dict[str, Any]) -> None:
        rows = self._trades.setdefault(str(market), {})
        rows[trade["id"]] = trade
        while len(rows) > TRADE_CAP:
            rows.pop(next(iter(rows)))

    # ── reads ───────────────────────────────────────────────────────────
    def live_book(self, asset: str, max_age: float = FRESH_SECONDS) -> dict[str, Any] | None:
        """Latest committed snapshot if fresh, else None (the caller falls back to REST)."""
        now = self._clock()
        pending = self._pending.get(asset)
        if pending is not None:
            last = self._last_commit.get(asset)
            if last is None or now - last >= THROTTLE_SECONDS:
                book, arrived = pending
                self._commit(asset, book, data_at=arrived, now=now)
        at = self._books_at.get(asset)
        if at is None or now - at > max_age:
            return None
        return dict(self._books[asset])

    def live_trades(self, market: str) -> list[dict[str, Any]]:
        """Live prints for a condition id, newest first."""
        rows = list(self._trades.get(str(market), {}).values())
        rows.sort(key=lambda r: r["t"] or 0, reverse=True)
        return [dict(r) for r in rows]

    def subscribed(self) -> set[str]:
        return set(self._assets)

    # ── socket management ───────────────────────────────────────────────
    async def subscribe(self, assets: Iterable[str]) -> None:
        """Add token ids to the subscription and make sure the socket task runs."""
        new = {str(a) for a in assets if a and set(str(a)) <= _DIGITS}
        added = new - self._assets
        self._assets |= new
        if self._socket is not None and added:
            await self._send({"assets_ids": sorted(added), "operation": "subscribe"})
        self.ensure_started()

    def ensure_started(self) -> None:
        if not ENABLED:
            return
        if self._task is None or self._task.done():
            self._task = asyncio.ensure_future(self._run())

    async def _send(self, payload: dict[str, Any]) -> None:
        socket = self._socket
        if socket is None:
            return
        with contextlib.suppress(Exception):
            await socket.send(json.dumps(payload))

    async def _run(self) -> None:
        import websockets

        backoff = 1.0
        while True:
            try:
                async with websockets.connect(
                    WS_URL, open_timeout=5, close_timeout=1, ping_interval=None, max_size=4_000_000,
                ) as socket:
                    self._socket = socket
                    self.connected = True
                    backoff = 1.0
                    if self._assets:
                        await socket.send(json.dumps({"assets_ids": sorted(self._assets), "type": "market"}))
                    last_frame = time.monotonic()
                    while True:
                        try:
                            raw = await asyncio.wait_for(socket.recv(), timeout=10)
                        except asyncio.TimeoutError:
                            if time.monotonic() - last_frame > 60:
                                break
                            await socket.send("PING")
                            continue
                        last_frame = time.monotonic()
                        if raw == "PONG":
                            continue
                        with contextlib.suppress(ValueError):
                            self.ingest(json.loads(raw))
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - reconnect; REST fallback serves reads meanwhile
                pass
            finally:
                self._socket = None
                self.connected = False
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 60.0)

    async def close(self) -> None:
        task, self._task = self._task, None
        if task is not None:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


_channel: MarketChannel | None = None


def get_channel() -> MarketChannel:
    global _channel
    if _channel is None:
        _channel = MarketChannel()
    return _channel


__all__ = [
    "ENABLED", "FRESH_SECONDS", "MarketChannel", "SOURCE_LABEL", "THROTTLE_SECONDS", "TRADE_CAP",
    "WS_URL", "get_channel", "parse_market_message",
]
