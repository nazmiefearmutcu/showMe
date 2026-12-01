"""WebSocket route for symbol-level quote streaming.

Also exposes ``/api/stream/stats`` because both endpoints share the stream-hub
provider injected via ``AppDeps.get_stream_hub``.
"""
from __future__ import annotations

import asyncio
import contextlib
import hmac
import logging
import os
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, FastAPI, WebSocket, WebSocketDisconnect

from ..ws_topics import (
    TOPIC_CRYPTO_TICKER,
    TOPIC_MARKET_MAP,
    TOPIC_QUOTE,
    TOPIC_TRADING_ORDERS,
    WS_TOPICS,
)
from . import AppDeps

LOG = logging.getLogger("showme.server.websocket")

# Crypto ticker topic: updates are coalesced to 50 ms frames; at most 24 pairs.
CRYPTO_TICKER_COALESCE_S = 0.05
CRYPTO_TICKER_MAX_PAIRS = 24


def _build_crypto_feeds(pairs: list[tuple[str, str]]) -> list[Any]:
    """Producer factory for ``/ws/crypto-ticker`` (a seam so tests inject fakes)."""
    from showme.engine.data_sources.crypto.exchange_tickers import build_feeds

    return build_feeds(pairs)


def _ws_gate_code(websocket: WebSocket, deps: AppDeps) -> int | None:
    """Origin and token gate shared by the crypto ticker topic.

    Mirrors ``/ws/quote``: returns the close code to refuse with, or ``None``.
    """
    origin = websocket.headers.get("origin")
    require_origin = os.environ.get("SHOWME_WS_REQUIRE_ORIGIN", "1").strip().lower() not in {
        "0", "false", "no", "off",
    }
    if require_origin and not origin:
        return 1008
    if origin is not None and origin not in deps.ws_allowed_origins:
        return 1008
    expected_token = os.environ.get("SHOWME_AUTH_TOKEN")
    require_token = os.environ.get("SHOWME_WS_REQUIRE_TOKEN", "1").strip().lower() not in {
        "0", "false", "no", "off",
    }
    if expected_token and require_token:
        provided = _extract_ws_token(websocket) or ""
        if not hmac.compare_digest(provided, expected_token):
            return 4401
    return None


def _extract_ws_token(websocket: WebSocket) -> str | None:
    """SEC-13: pull the bearer token from any of the WS-compatible channels.

    Browser ``new WebSocket(url)`` API can't set arbitrary HTTP headers,
    so we accept the token via three transports (any one wins):
    1. ``?token=...`` query parameter (most common, easy from JS)
    2. ``X-ShowMe-Token`` header (Tauri shell can inject this)
    3. ``Sec-WebSocket-Protocol: showme.token.<value>`` subprotocol token
       (RFC 6455 standard; survives URL-stripping proxies)
    """
    qs_token = websocket.query_params.get("token")
    if qs_token:
        return qs_token
    hdr_token = websocket.headers.get("x-showme-token") or websocket.headers.get(
        "X-ShowMe-Token"
    )
    if hdr_token:
        return hdr_token
    protos = websocket.headers.get("sec-websocket-protocol", "")
    for proto in (p.strip() for p in protos.split(",")):
        if proto.startswith("showme.token."):
            return proto[len("showme.token.") :]
    return None


def _empty_stream_stats_envelope() -> dict[str, Any]:
    """S07: honest empty envelope returned when no stream-hub provider is wired."""
    return {
        "ok": True,
        "hub_present": False,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "stale_threshold_ms": 0,
        "totals": {
            "channel_count": 0,
            "subscriber_count": 0,
            "live_count": 0,
            "stale_count": 0,
            "reconnecting_count": 0,
            "error_count": 0,
            "dropped_tick_count": 0,
        },
        "channels": [],
    }


_ALPACA_TASK: "asyncio.Task[Any] | None" = None


def _ensure_alpaca_stream() -> dict[str, Any]:
    """Start the Alpaca trade_updates reader once, only when the user has a key.

    Returns the stream status for the ``hello`` frame. Without a key the status is
    ``not_configured`` and no socket is opened.
    """
    global _ALPACA_TASK
    from showme.brokers.alpaca import AlpacaTradeUpdates
    from showme.trading_safety.order_events import publish_order_event

    stream = AlpacaTradeUpdates()
    status = stream.status()
    if not stream.configured:
        return status
    if _ALPACA_TASK is None or _ALPACA_TASK.done():
        _ALPACA_TASK = asyncio.create_task(stream.run(publish_order_event), name="alpaca-trade-updates")
        status = {**status, "state": "connecting"}
    return status


_BINANCE_TASK: "asyncio.Task[Any] | None" = None


def _ensure_binance_stream() -> dict[str, Any]:
    """Start the Binance user-data reader once, only when the user has a key.

    Same contract as ``_ensure_alpaca_stream``: ``not_configured`` and no socket
    without a key; the status is returned for the ``hello`` frame.
    """
    global _BINANCE_TASK
    from showme.brokers.binance_user_stream import BinanceUserDataStream
    from showme.trading_safety.order_events import publish_order_event

    stream = BinanceUserDataStream()
    status = stream.status()
    if not stream.configured:
        return status
    if _BINANCE_TASK is None or _BINANCE_TASK.done():
        _BINANCE_TASK = asyncio.create_task(stream.run(publish_order_event), name="binance-user-stream")
        status = {**status, "state": "connecting"}
    return status


def _authenticated_subprotocol(websocket: WebSocket) -> str | None:
    """Echo an offered, authenticated protocol so browser negotiation succeeds.

    Called only after the origin/token gate; query/header-only clients do not
    offer a protocol and keep the existing plain websocket handshake.
    """
    token = _extract_ws_token(websocket)
    offered = [value.strip() for value in websocket.headers.get("sec-websocket-protocol", "").split(",")]
    protocol = f"showme.token.{token}" if token else None
    return protocol if protocol in offered else None


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    def _hub_stats() -> dict[str, Any]:
        if deps.get_stream_hub is None:
            return _empty_stream_stats_envelope()
        hub = deps.get_stream_hub()
        if hub is None:
            return _empty_stream_stats_envelope()
        try:
            stats = hub.stats()
        except Exception as exc:  # noqa: BLE001
            LOG.warning("hub.stats() raised: %s", exc)
            envelope = _empty_stream_stats_envelope()
            envelope["hub_present"] = True
            envelope["ok"] = False
            envelope["error"] = str(exc) or exc.__class__.__name__
            return envelope
        if not isinstance(stats, dict):
            envelope = _empty_stream_stats_envelope()
            envelope["hub_present"] = True
            envelope["ok"] = False
            envelope["error"] = "hub.stats() returned non-dict"
            return envelope
        stats["hub_present"] = True
        return stats

    @router.get("/api/stream/stats")
    async def stream_stats() -> dict[str, Any]:
        """Return live stream-hub telemetry (S07 envelope).

        Never collapses to a no-op shape when a hub provider is wired —
        callers can always trust ``totals``/``channels`` to reflect reality.
        ``websocket_topics`` lists the websocket endpoints themselves (open
        connections, messages sent, last send, errors) even without a hub.
        """
        payload = _hub_stats()
        payload["websocket_topics"] = WS_TOPICS.snapshot()
        return payload

    @router.websocket("/ws/quote/{symbol}")
    async def ws_quote(websocket: WebSocket, symbol: str) -> None:
        """Round 29 — Symbol-level real-time quote stream."""
        # Validate symbol cheaply before doing any work.
        if not symbol or len(symbol) > 32 or not all(
            ch.isalnum() or ch in "._:=^-" for ch in symbol
        ):
            await websocket.close(code=4400)
            return
        # QA-fix: Origin header is now MANDATORY for the /ws/quote stream.
        # Previously a missing header was treated as "non-browser client" and
        # passed through, which let any local process bypass the CORS-style
        # allowlist. Browser/Tauri clients always send Origin; legitimate
        # internal test code can set SHOWME_WS_REQUIRE_ORIGIN=0 to opt out.
        origin = websocket.headers.get("origin")
        require_origin = os.environ.get(
            "SHOWME_WS_REQUIRE_ORIGIN", "1"
        ).strip().lower() not in {"0", "false", "no", "off"}
        if require_origin and not origin:
            LOG.warning("ws_quote %s rejected: missing Origin header", symbol)
            WS_TOPICS.error(TOPIC_QUOTE, "rejected: missing Origin header")
            # 1008 = policy violation (RFC 6455). Tests assert this code.
            await websocket.close(code=1008)
            return
        if origin is not None and origin not in deps.ws_allowed_origins:
            LOG.warning(
                "ws_quote %s rejected: Origin %r not in allowlist", symbol, origin
            )
            WS_TOPICS.error(TOPIC_QUOTE, "rejected: Origin not in allowlist")
            await websocket.close(code=1008)
            return
        # SEC-13: AUTH gate. The HTTP auth_token_middleware only matches
        # /api/* paths, so /ws/quote was previously unauthenticated — any
        # local process could tap the live tick stream by knowing the port.
        # When SHOWME_AUTH_TOKEN is set we require a matching token via
        # query param, X-ShowMe-Token header, or Sec-WebSocket-Protocol
        # ``showme.token.<value>`` subprotocol. Browsers can only use the
        # query/subprotocol forms because the WebSocket constructor has no
        # custom-header API. Set SHOWME_WS_REQUIRE_TOKEN=0 to opt out in
        # internal test setups.
        expected_token = os.environ.get("SHOWME_AUTH_TOKEN")
        require_token = os.environ.get(
            "SHOWME_WS_REQUIRE_TOKEN", "1"
        ).strip().lower() not in {"0", "false", "no", "off"}
        if expected_token and require_token:
            provided = _extract_ws_token(websocket) or ""
            if not hmac.compare_digest(provided, expected_token):
                LOG.warning(
                    "ws_quote %s rejected: missing or invalid token", symbol
                )
                WS_TOPICS.error(TOPIC_QUOTE, "rejected: missing or invalid token")
                # 4401 = app-specific "unauthorized" (close codes 4000-4999
                # are reserved for application use per RFC 6455 §7.4.2).
                await websocket.close(code=4401)
                return
        await websocket.accept(subprotocol=_authenticated_subprotocol(websocket))
        WS_TOPICS.connect(TOPIC_QUOTE)
        try:
            hub = deps.get_stream_hub() if deps.get_stream_hub else None
            if hub is None:
                await websocket.send_json({"error": "stream hub unavailable"})
                await websocket.close()
                return
            try:
                sub = await hub.subscribe(symbol)
            except Exception as exc:  # noqa: BLE001
                await websocket.send_json({"error": str(exc)})
                await websocket.close()
                return
            async with sub as queue:
                # HNT-04: a client that disconnects while the channel is silent
                # (Binance WSS reconnect backoff, thinly-traded polling symbol)
                # only surfaces on the RECEIVE side — the old handler never read
                # the socket after accept, so it parked on queue.get() forever
                # and leaked the queue + handler coroutine + channel
                # subscription. Mirror flowmap_ws: one receive-side watcher
                # task races the queue in asyncio.wait; on disconnect the
                # finally below cancels the watcher and the ``async with sub``
                # releases the hub subscription.
                async def _watch_disconnect() -> None:
                    while True:
                        message = await websocket.receive()
                        if message["type"] == "websocket.disconnect":
                            return
                        # This channel is server-push only; any inbound text
                        # or binary frame is ignored (kept for liveness).

                watcher = asyncio.create_task(
                    _watch_disconnect(), name=f"ws-quote-recv-{symbol}"
                )
                try:
                    while True:
                        tick_task = asyncio.ensure_future(queue.get())
                        done, _pending = await asyncio.wait(
                            {watcher, tick_task},
                            return_when=asyncio.FIRST_COMPLETED,
                        )
                        if tick_task not in done:
                            # Watcher finished first: the client is gone.
                            tick_task.cancel()
                            return
                        tick = tick_task.result()
                        await websocket.send_json(tick.to_dict())
                        WS_TOPICS.publish(TOPIC_QUOTE)
                except WebSocketDisconnect:
                    return
                except Exception as exc:  # noqa: BLE001
                    LOG.warning("ws_quote %s: %s", symbol, exc)
                    WS_TOPICS.error(TOPIC_QUOTE, str(exc) or exc.__class__.__name__)
                    with contextlib.suppress(Exception):
                        await websocket.close()
                finally:
                    watcher.cancel()
                    await asyncio.gather(watcher, return_exceptions=True)
        finally:
            WS_TOPICS.disconnect(TOPIC_QUOTE)
    # MAP receives one shared aggregate feed, rather than opening a connection
    # and REST loop for every one of its hundred visible crypto instruments.
    from ..market_map_stream import MarketMapStream
    map_feed = MarketMapStream()
    app.state.market_map_stream = map_feed

    @router.websocket("/ws/market-map")
    async def ws_market_map(websocket: WebSocket) -> None:
        origin = websocket.headers.get("origin")
        require_origin = os.environ.get("SHOWME_WS_REQUIRE_ORIGIN", "1").lower().strip() not in {"0", "false", "off", "no"}
        if (require_origin and not origin) or (origin is not None and origin not in deps.ws_allowed_origins):
            await websocket.close(code=1008)
            return
        token = os.environ.get("SHOWME_AUTH_TOKEN")
        require_token = os.environ.get("SHOWME_WS_REQUIRE_TOKEN", "1").lower().strip() not in {"0", "false", "off", "no"}
        if token and require_token and not hmac.compare_digest(_extract_ws_token(websocket) or "", token):
            await websocket.close(code=4401)
            return
        await websocket.accept(subprotocol=_authenticated_subprotocol(websocket))
        WS_TOPICS.connect(TOPIC_MARKET_MAP)
        try:
            async with map_feed.subscribe() as queue:
                watcher = asyncio.create_task(websocket.receive())
                incoming = None
                try:
                    while True:
                        incoming = asyncio.create_task(queue.get())
                        done, _ = await asyncio.wait({watcher, incoming}, return_when=asyncio.FIRST_COMPLETED)
                        if watcher in done:
                            incoming.cancel()
                            await asyncio.gather(incoming, return_exceptions=True)
                            return
                        await websocket.send_json(incoming.result())
                        WS_TOPICS.publish(TOPIC_MARKET_MAP)
                except (WebSocketDisconnect, RuntimeError):
                    return
                finally:
                    watcher.cancel()
                    if incoming is not None:
                        incoming.cancel()
                    await asyncio.gather(watcher, *([incoming] if incoming is not None else []), return_exceptions=True)
        finally:
            WS_TOPICS.disconnect(TOPIC_MARKET_MAP)

    @router.websocket("/ws/crypto-ticker")
    async def ws_crypto_ticker(websocket: WebSocket) -> None:
        """Push-only crypto ticker topic from Binance, Kraken and HyperLiquid.

        Query: ``pairs=venue:SYMBOL,...`` (max 24). Server frames:
        ``{"type": "ticks", "ticks": [...], "venues": {...}?}``. Updates are
        coalesced to ``CRYPTO_TICKER_COALESCE_S`` (50 ms); a venue's state
        (live | reconnecting | degraded | polled) rides along when it changes.
        """
        from showme.engine.data_sources.crypto.exchange_tickers import (
            STATE_DEGRADED,
            VenueState,
        )

        close_code = _ws_gate_code(websocket, deps)
        if close_code is not None:
            await websocket.close(code=close_code)
            return
        pairs: list[tuple[str, str]] = []
        for item in (websocket.query_params.get("pairs") or "").split(","):
            if not item.strip():
                continue
            venue, sep, symbol = item.strip().partition(":")
            if not sep:
                await websocket.close(code=4400)
                return
            pairs.append((venue.strip().lower(), symbol.strip()))
        if not pairs or len(pairs) > CRYPTO_TICKER_MAX_PAIRS:
            await websocket.close(code=4400)
            return
        try:
            feeds = _build_crypto_feeds(pairs)
        except ValueError:
            await websocket.close(code=4400)
            return
        await websocket.accept(subprotocol=_authenticated_subprotocol(websocket))
        WS_TOPICS.connect(TOPIC_CRYPTO_TICKER)

        ticks: dict[tuple[str, str], dict[str, Any]] = {}
        dirty: set[tuple[str, str]] = set()
        venue_states: dict[str, str] = {}
        state_dirty = False

        async def _pump(feed: Any) -> None:
            nonlocal state_dirty
            try:
                async for event in feed.run():
                    if isinstance(event, VenueState):
                        if venue_states.get(event.venue) != event.state:
                            venue_states[event.venue] = event.state
                            state_dirty = True
                        continue
                    key = (event.venue, event.symbol)
                    ticks[key] = event.to_dict()
                    dirty.add(key)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - one venue must not kill the topic
                LOG.warning("crypto ticker venue %s stopped: %s", getattr(feed, "venue", "?"), exc)
                venue_states[getattr(feed, "venue", "?")] = STATE_DEGRADED
                state_dirty = True

        async def _flush() -> None:
            nonlocal state_dirty
            while True:
                await asyncio.sleep(CRYPTO_TICKER_COALESCE_S)
                if not dirty and not state_dirty:
                    continue
                frame: dict[str, Any] = {
                    "type": "ticks",
                    "ticks": [ticks[key] for key in sorted(dirty)],
                }
                if state_dirty:
                    frame["venues"] = dict(venue_states)
                dirty.clear()
                state_dirty = False
                await websocket.send_json(frame)
                WS_TOPICS.publish(TOPIC_CRYPTO_TICKER)

        async def _watch() -> None:
            while True:
                message = await websocket.receive()
                if message["type"] == "websocket.disconnect":
                    return

        pumps = [asyncio.create_task(_pump(feed), name=f"crypto-ticker-{feed.venue}") for feed in feeds]
        flusher = asyncio.create_task(_flush(), name="crypto-ticker-flush")
        watcher = asyncio.create_task(_watch(), name="crypto-ticker-watch")
        try:
            await asyncio.wait({watcher, flusher}, return_when=asyncio.FIRST_COMPLETED)
        except WebSocketDisconnect:
            pass
        finally:
            for task in (*pumps, flusher, watcher):
                task.cancel()
            await asyncio.gather(*pumps, flusher, watcher, return_exceptions=True)
            WS_TOPICS.disconnect(TOPIC_CRYPTO_TICKER)

    @router.websocket("/ws/trading/orders")
    async def ws_trading_orders(websocket: WebSocket) -> None:
        """Order state pushes: accepted, filled, cancelled (paper broker) and
        queued, rejected, failed (order guard).

        Same origin and token gate as the quote stream. The first frame is a
        ``hello`` with the recent events, so a client that reconnects does not
        miss a state change from while it was away. The REST order list stays the
        source of truth; the pane falls back to polling when this socket is down.
        """
        from showme.trading_safety.order_events import ORDER_EVENTS

        origin = websocket.headers.get("origin")
        require_origin = os.environ.get("SHOWME_WS_REQUIRE_ORIGIN", "1").lower().strip() not in {"0", "false", "off", "no"}
        if require_origin and not origin:
            WS_TOPICS.error(TOPIC_TRADING_ORDERS, "rejected: missing Origin header")
            await websocket.close(code=1008)
            return
        if origin is not None and origin not in deps.ws_allowed_origins:
            WS_TOPICS.error(TOPIC_TRADING_ORDERS, "rejected: Origin not in allowlist")
            await websocket.close(code=1008)
            return
        token = os.environ.get("SHOWME_AUTH_TOKEN")
        require_token = os.environ.get("SHOWME_WS_REQUIRE_TOKEN", "1").lower().strip() not in {"0", "false", "off", "no"}
        if token and require_token and not hmac.compare_digest(_extract_ws_token(websocket) or "", token):
            WS_TOPICS.error(TOPIC_TRADING_ORDERS, "rejected: missing or invalid token")
            await websocket.close(code=4401)
            return
        await websocket.accept(subprotocol=_authenticated_subprotocol(websocket))
        WS_TOPICS.connect(TOPIC_TRADING_ORDERS)
        try:
            alpaca_status = _ensure_alpaca_stream()
            binance_status = _ensure_binance_stream()
            sub = ORDER_EVENTS.subscribe()
            watcher = asyncio.create_task(websocket.receive())
            incoming = None
            try:
                await websocket.send_json({
                    "type": "hello",
                    "channel": "trading_orders",
                    "recent": ORDER_EVENTS.recent(50),
                    "alpaca": alpaca_status,
                    "binance": binance_status,
                })
                WS_TOPICS.publish(TOPIC_TRADING_ORDERS)
                while True:
                    incoming = asyncio.create_task(sub.queue.get())
                    done, _ = await asyncio.wait({watcher, incoming}, return_when=asyncio.FIRST_COMPLETED)
                    if watcher in done:
                        message = watcher.result()
                        if isinstance(message, dict) and message.get("type") == "websocket.receive":
                            # A frame from the client on this push-only channel ends the session; close
                            # it cleanly instead of leaving the socket open with no handler.
                            await websocket.close(code=1000)
                        return
                    await websocket.send_json(incoming.result())
                    WS_TOPICS.publish(TOPIC_TRADING_ORDERS)
            except (WebSocketDisconnect, RuntimeError):
                return
            finally:
                ORDER_EVENTS.unsubscribe(sub)
                watcher.cancel()
                if incoming is not None:
                    incoming.cancel()
                await asyncio.gather(watcher, *([incoming] if incoming is not None else []), return_exceptions=True)
        except Exception as exc:  # noqa: BLE001 — recorded for the data-hub table, then re-raised
            # Covers stream start-up and the send loop alike; recording here keeps one error per failure.
            LOG.warning("ws_trading_orders: %s", exc)
            WS_TOPICS.error(TOPIC_TRADING_ORDERS, str(exc) or exc.__class__.__name__)
            raise
        finally:
            WS_TOPICS.disconnect(TOPIC_TRADING_ORDERS)

    app.include_router(router)
