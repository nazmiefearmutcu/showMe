"""Push-only exchange ticker producers (keyless public WebSockets).

Three venues feed one ticker topic for the crypto ticker strip:

- Binance spot: combined ``<sym>@ticker/<sym>@aggTrade`` stream. The 24h
  change comes from the ticker frame; trade flow (aggressor buy and sell base
  volume over a 60 s window) comes from the aggTrade frames. The parsers live
  in :mod:`showme.flowmap.binance_feed`, the feed that already runs there.
- Kraken v2: ``ticker`` channel (last price and 24h ``change_pct``, pushed).
- HyperLiquid: ``allMids`` channel (mid prices, pushed). The allMids frame has
  no 24h change, so the previous-day price is seeded once per connection from
  ``metaAndAssetCtxs`` and the change is computed locally.

Every producer follows one contract:

- It yields :class:`TickerUpdate` (one per priced symbol) and
  :class:`VenueState` (``live`` | ``reconnecting`` | ``degraded`` | ``polled``).
- A crashed socket reconnects with exponential backoff (base 1 s, cap 15 s).
- After ``max_ws_failures`` consecutive sessions that delivered no data, the
  producer switches to REST polling, labelled ``polled``, and retries the
  socket after ``ws_retry_after_s``. Polled values never carry flow numbers.
- A missing value is ``None`` (a gap), never zero.

The WebSocket transport and the REST getter are injectable so tests never
touch the network. None of these venues needs a key.
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
import re
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Iterable
from typing import Any

from showme.flowmap.binance_feed import (
    TradeFlowWindow,
    _parse_agg_trade,
    parse_binance_ticker_24h,
)

LOG = logging.getLogger("showme.crypto.exchange_tickers")

VENUE_BINANCE = "binance"
VENUE_KRAKEN = "kraken"
VENUE_HYPERLIQUID = "hyperliquid"
VENUES: tuple[str, ...] = (VENUE_BINANCE, VENUE_KRAKEN, VENUE_HYPERLIQUID)

STATE_LIVE = "live"
STATE_RECONNECTING = "reconnecting"
STATE_DEGRADED = "degraded"
STATE_POLLED = "polled"

BINANCE_WS_URL = "wss://stream.binance.com:9443/stream?streams={streams}"
BINANCE_REST_URL = "https://api.binance.com/api/v3/ticker/24hr"
KRAKEN_WS_URL = "wss://ws.kraken.com/v2"
KRAKEN_REST_URL = "https://api.kraken.com/0/public/Ticker"
HYPERLIQUID_WS_URL = "wss://api.hyperliquid.xyz/ws"
HYPERLIQUID_REST_URL = "https://api.hyperliquid.xyz/info"

DEFAULT_BACKOFF_BASE_S = 1.0
DEFAULT_BACKOFF_CAP_S = 15.0
DEFAULT_MAX_WS_FAILURES = 2
DEFAULT_WS_RETRY_AFTER_S = 60.0
DEFAULT_POLL_INTERVAL_S = 10.0
MAX_SYMBOLS_PER_VENUE = 12

_SYMBOL_PATTERNS: dict[str, re.Pattern[str]] = {
    VENUE_BINANCE: re.compile(r"^[A-Z0-9]{5,20}$"),
    VENUE_KRAKEN: re.compile(r"^[A-Z0-9]{2,10}/[A-Z]{2,6}$"),
    VENUE_HYPERLIQUID: re.compile(r"^[A-Z0-9]{1,12}$"),
}
_KRAKEN_QUOTES = ("USDT", "USDC", "USD", "EUR", "GBP", "BTC", "ETH")


# --- events ------------------------------------------------------------------------


class TickerUpdate:
    """One priced symbol. ``None`` fields are gaps."""

    __slots__ = (
        "venue",
        "symbol",
        "last",
        "change_pct_24h",
        "buy_flow",
        "sell_flow",
        "state",
        "ts_ms",
    )

    def __init__(
        self,
        venue: str,
        symbol: str,
        last: float | None,
        change_pct_24h: float | None,
        *,
        buy_flow: float | None = None,
        sell_flow: float | None = None,
        state: str = STATE_LIVE,
        ts_ms: int = 0,
    ) -> None:
        self.venue = venue
        self.symbol = symbol
        self.last = last
        self.change_pct_24h = change_pct_24h
        self.buy_flow = buy_flow
        self.sell_flow = sell_flow
        self.state = state
        self.ts_ms = ts_ms

    def to_dict(self) -> dict[str, Any]:
        return {
            "venue": self.venue,
            "symbol": self.symbol,
            "last": self.last,
            "change_pct_24h": self.change_pct_24h,
            "buy_flow": self.buy_flow,
            "sell_flow": self.sell_flow,
            "state": self.state,
            "ts_ms": self.ts_ms,
        }

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return f"TickerUpdate({self.venue}:{self.symbol} last={self.last} state={self.state})"


class VenueState:
    __slots__ = ("venue", "state")

    def __init__(self, venue: str, state: str) -> None:
        self.venue = venue
        self.state = state

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return f"VenueState({self.venue} {self.state})"


TickerEvent = TickerUpdate | VenueState

# Opens one socket for ``url``, sends each subscribe frame, yields raw frames
# until the server closes the socket.
WsTransport = Callable[[str, list[str]], AsyncIterator[str | bytes]]
# (method, url, params, json_body) -> decoded JSON body.
RestFn = Callable[[str, str, dict[str, Any] | None, Any | None], Awaitable[Any]]


async def _default_ws_transport(url: str, subscribe: list[str]) -> AsyncIterator[str | bytes]:
    import websockets  # lazy: the module parses without the dependency

    async with websockets.connect(url, ping_interval=20, open_timeout=10) as conn:
        for frame in subscribe:
            await conn.send(frame)
        async for raw in conn:
            yield raw


async def _default_rest(
    method: str,
    url: str,
    params: dict[str, Any] | None,
    body: Any | None,
) -> Any:
    import httpx

    async with httpx.AsyncClient(timeout=10.0) as client:
        resp = await client.request(method, url, params=params, json=body)
        resp.raise_for_status()
        return resp.json()


# --- pure helpers ------------------------------------------------------------------


def normalize_pair(venue: str, raw: str) -> str | None:
    """Canonical symbol for ``venue`` or ``None`` when invalid.

    Binance ``BTCUSDT`` (``BTC-USDT`` and ``BTC/USDT`` are accepted and
    flattened), Kraken ``BTC/USD`` (``BTCUSD`` is accepted and re-slashed),
    HyperLiquid ``BTC``.
    """
    text = str(raw or "").strip().upper()
    if venue == VENUE_BINANCE:
        text = text.replace("/", "").replace("-", "")
    elif venue == VENUE_KRAKEN and "/" not in text:
        for quote in _KRAKEN_QUOTES:
            if text.endswith(quote) and len(text) > len(quote):
                text = f"{text[: -len(quote)]}/{quote}"
                break
    pattern = _SYMBOL_PATTERNS.get(venue)
    if pattern is None or not pattern.match(text):
        return None
    return text


def _finite(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _loads(raw: str | bytes) -> dict[str, Any] | None:
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def parse_kraken_ticker_row(row: dict[str, Any], ts_ms: int) -> TickerUpdate | None:
    """One ``ticker`` channel row (WS v2). Kraken's ``change_pct`` is the 24h change."""
    symbol = str(row.get("symbol", "")).upper()
    last = _finite(row.get("last"))
    if last is not None and last <= 0:
        last = None
    change = _finite(row.get("change_pct"))
    if not symbol or (last is None and change is None):
        return None
    return TickerUpdate(VENUE_KRAKEN, symbol, last, change, ts_ms=ts_ms)


def hyperliquid_change_pct(last: float | None, prev_day: float | None) -> float | None:
    if last is None or prev_day is None or prev_day <= 0:
        return None
    return (last - prev_day) / prev_day * 100.0


def parse_hyperliquid_ctxs(data: Any) -> dict[str, tuple[float | None, float | None]]:
    """``metaAndAssetCtxs`` response -> ``{coin: (markPx, prevDayPx)}``."""
    if not isinstance(data, list) or len(data) != 2:
        return {}
    meta, ctxs = data
    universe = meta.get("universe") if isinstance(meta, dict) else None
    if not isinstance(universe, list) or not isinstance(ctxs, list):
        return {}
    out: dict[str, tuple[float | None, float | None]] = {}
    for asset, ctx in zip(universe, ctxs, strict=False):
        if not isinstance(asset, dict) or not isinstance(ctx, dict):
            continue
        name = str(asset.get("name", "")).upper()
        if name:
            out[name] = (_finite(ctx.get("markPx")), _finite(ctx.get("prevDayPx")))
    return out


def kraken_rest_pair(symbol: str) -> str:
    """REST pair name: ``BTC/USD`` -> ``XBTUSD`` (Kraken REST still uses XBT)."""
    base, _, quote = symbol.partition("/")
    if base == "BTC":
        base = "XBT"
    return f"{base}{quote}"


# --- producer base -----------------------------------------------------------------


class _VenueFeed:
    venue: str = ""

    def __init__(
        self,
        symbols: Iterable[str],
        *,
        ws_transport: WsTransport | None = None,
        rest: RestFn | None = None,
        clock: Callable[[], float] = time.time,
        monotonic: Callable[[], float] = time.monotonic,
        backoff_base_s: float = DEFAULT_BACKOFF_BASE_S,
        backoff_cap_s: float = DEFAULT_BACKOFF_CAP_S,
        max_ws_failures: int = DEFAULT_MAX_WS_FAILURES,
        ws_retry_after_s: float = DEFAULT_WS_RETRY_AFTER_S,
        poll_interval_s: float = DEFAULT_POLL_INTERVAL_S,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        cleaned: list[str] = []
        for raw in symbols:
            symbol = normalize_pair(self.venue, raw)
            if symbol and symbol not in cleaned:
                cleaned.append(symbol)
        if len(cleaned) > MAX_SYMBOLS_PER_VENUE:
            raise ValueError(f"at most {MAX_SYMBOLS_PER_VENUE} symbols per venue")
        self.symbols: list[str] = cleaned
        self._ws: WsTransport = ws_transport or _default_ws_transport
        self._rest: RestFn = rest or _default_rest
        self._clock = clock
        self._monotonic = monotonic
        self._backoff_base_s = float(backoff_base_s)
        self._backoff_cap_s = float(backoff_cap_s)
        self._max_ws_failures = int(max_ws_failures)
        self._ws_retry_after_s = float(ws_retry_after_s)
        self._poll_interval_s = float(poll_interval_s)
        self._sleep = sleep

    def _now_ms(self) -> int:
        return int(self._clock() * 1000)

    def _ws_session(self) -> AsyncIterator[TickerEvent]:  # pragma: no cover - abstract
        raise NotImplementedError

    async def _poll_once(self) -> list[TickerUpdate]:  # pragma: no cover - abstract
        raise NotImplementedError

    async def run(self) -> AsyncIterator[TickerEvent]:
        """Yield ticker events forever: WebSocket first, polled fallback, retry."""
        if not self.symbols:
            return
        failures = 0
        backoff = self._backoff_base_s
        while True:
            yield VenueState(self.venue, STATE_RECONNECTING)
            got_data = False
            try:
                async for event in self._ws_session():
                    if isinstance(event, TickerUpdate) and not got_data:
                        got_data = True
                        yield VenueState(self.venue, STATE_LIVE)
                    yield event
                raise ConnectionError(f"{self.venue} socket closed")
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - every crash degrades and retries
                LOG.warning("%s ticker socket failed: %s", self.venue, exc)
            if got_data:
                failures = 0
                backoff = self._backoff_base_s
            else:
                failures += 1
            if failures >= self._max_ws_failures:
                yield VenueState(self.venue, STATE_POLLED)
                deadline = self._monotonic() + self._ws_retry_after_s
                poll_failed = False
                while self._monotonic() < deadline:
                    try:
                        updates = await self._poll_once()
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:  # noqa: BLE001
                        LOG.warning("%s polled fallback failed: %s", self.venue, exc)
                        poll_failed = True
                        yield VenueState(self.venue, STATE_DEGRADED)
                    else:
                        if poll_failed:
                            # A good poll after a failed one restores the label.
                            poll_failed = False
                            yield VenueState(self.venue, STATE_POLLED)
                        for update in updates:
                            yield update
                    await self._sleep(self._poll_interval_s)
                failures = 0
                continue
            yield VenueState(self.venue, STATE_DEGRADED)
            await self._sleep(backoff)
            backoff = min(backoff * 2.0, self._backoff_cap_s)


class BinanceTickerFeed(_VenueFeed):
    venue = VENUE_BINANCE

    def __init__(self, symbols: Iterable[str], *, window_s: float = 60.0, **kwargs: Any) -> None:
        super().__init__(symbols, **kwargs)
        self._window_s = float(window_s)

    async def _ws_session(self) -> AsyncIterator[TickerEvent]:
        if not self.symbols:
            return
        streams = "/".join(f"{s.lower()}@ticker/{s.lower()}@aggTrade" for s in self.symbols)
        windows = {s: TradeFlowWindow(self._window_s) for s in self.symbols}
        # Last 24h change per symbol, carried onto the aggTrade-driven updates.
        change_by_symbol: dict[str, float | None] = {}
        clock_ns = lambda: int(self._clock() * 1_000_000_000)  # noqa: E731
        async for raw in self._ws(BINANCE_WS_URL.format(streams=streams), []):
            frame = _loads(raw)
            if frame is None:
                continue
            payload = frame.get("data", frame)
            if not isinstance(payload, dict):
                continue
            symbol = str(payload.get("s", "")).upper()
            if symbol not in windows:
                continue
            event = payload.get("e")
            if event == "aggTrade":
                trade = _parse_agg_trade(payload, clock_ns)
                windows[symbol].add(trade)
                last: float | None = trade.price
            elif event in (None, "24hrTicker"):
                parsed = parse_binance_ticker_24h(payload)
                if parsed is None:
                    continue
                change_by_symbol[symbol] = parsed["change_pct"]
                last = parsed["last"]
            else:
                continue
            buy, sell = windows[symbol].totals(clock_ns())
            yield TickerUpdate(
                VENUE_BINANCE,
                symbol,
                last,
                change_by_symbol.get(symbol),
                buy_flow=buy,
                sell_flow=sell,
                ts_ms=self._now_ms(),
            )

    async def _poll_once(self) -> list[TickerUpdate]:
        rows = await self._rest(
            "GET",
            BINANCE_REST_URL,
            {"symbols": json.dumps(self.symbols, separators=(",", ":"))},
            None,
        )
        out: list[TickerUpdate] = []
        for row in rows if isinstance(rows, list) else []:
            if not isinstance(row, dict):
                continue
            parsed = parse_binance_ticker_24h(
                {
                    "e": "24hrTicker",
                    "s": row.get("symbol"),
                    "c": row.get("lastPrice"),
                    "P": row.get("priceChangePercent"),
                }
            )
            if parsed is None:
                continue
            out.append(
                TickerUpdate(
                    VENUE_BINANCE,
                    parsed["symbol"],
                    parsed["last"],
                    parsed["change_pct"],
                    state=STATE_POLLED,
                    ts_ms=self._now_ms(),
                )
            )
        return out


class KrakenTickerFeed(_VenueFeed):
    venue = VENUE_KRAKEN

    async def _ws_session(self) -> AsyncIterator[TickerEvent]:
        if not self.symbols:
            return
        subscribe = json.dumps(
            {
                "method": "subscribe",
                "params": {"channel": "ticker", "symbol": self.symbols, "event_trigger": "trades"},
            }
        )
        async for raw in self._ws(KRAKEN_WS_URL, [subscribe]):
            msg = _loads(raw)
            if msg is None:
                continue
            if msg.get("method") == "subscribe" and msg.get("success") is False:
                raise ConnectionError(str(msg.get("error", "subscribe rejected")))
            if msg.get("channel") != "ticker":
                continue
            for row in msg.get("data") or []:
                if not isinstance(row, dict):
                    continue
                update = parse_kraken_ticker_row(row, self._now_ms())
                if update is not None and update.symbol in self.symbols:
                    yield update

    async def _poll_once(self) -> list[TickerUpdate]:
        out: list[TickerUpdate] = []
        for symbol in self.symbols:
            body = await self._rest("GET", KRAKEN_REST_URL, {"pair": kraken_rest_pair(symbol)}, None)
            result = body.get("result") if isinstance(body, dict) else None
            if not isinstance(result, dict) or not result:
                continue
            row = next(iter(result.values()))
            if not isinstance(row, dict):
                continue
            last_field = row.get("c")
            last = _finite(last_field[0]) if isinstance(last_field, list) and last_field else None
            if last is None or last <= 0:
                continue
            # Kraken's REST ``o`` is today's opening price (UTC day), not a
            # rolling 24h open, so it cannot give a 24h change. The polled
            # value is a gap; the pushed ticker channel carries the real change.
            out.append(
                TickerUpdate(VENUE_KRAKEN, symbol, last, None, state=STATE_POLLED, ts_ms=self._now_ms())
            )
        return out


class HyperliquidTickerFeed(_VenueFeed):
    venue = VENUE_HYPERLIQUID

    async def _seed_ctxs(self) -> dict[str, tuple[float | None, float | None]]:
        data = await self._rest("POST", HYPERLIQUID_REST_URL, None, {"type": "metaAndAssetCtxs"})
        return parse_hyperliquid_ctxs(data)

    async def _ws_session(self) -> AsyncIterator[TickerEvent]:
        if not self.symbols:
            return
        prev_day: dict[str, float | None] = {}
        try:
            ctxs = await self._seed_ctxs()
            prev_day = {coin: prev for coin, (_mark, prev) in ctxs.items()}
        except Exception as exc:  # noqa: BLE001 - the change stays a gap without the seed
            LOG.warning("hyperliquid 24h seed failed: %s", exc)
        subscribe = json.dumps({"method": "subscribe", "subscription": {"type": "allMids"}})
        async for raw in self._ws(HYPERLIQUID_WS_URL, [subscribe]):
            msg = _loads(raw)
            if msg is None or msg.get("channel") != "allMids":
                continue
            data = msg.get("data")
            mids = data.get("mids") if isinstance(data, dict) else None
            if not isinstance(mids, dict):
                continue
            for symbol in self.symbols:
                if symbol not in mids:
                    continue
                last = _finite(mids[symbol])
                if last is None or last <= 0:
                    continue
                yield TickerUpdate(
                    VENUE_HYPERLIQUID,
                    symbol,
                    last,
                    hyperliquid_change_pct(last, prev_day.get(symbol)),
                    ts_ms=self._now_ms(),
                )

    async def _poll_once(self) -> list[TickerUpdate]:
        ctxs = await self._seed_ctxs()
        out: list[TickerUpdate] = []
        for symbol in self.symbols:
            if symbol not in ctxs:
                continue
            mark, prev = ctxs[symbol]
            if mark is None or mark <= 0:
                continue
            out.append(
                TickerUpdate(
                    VENUE_HYPERLIQUID,
                    symbol,
                    mark,
                    hyperliquid_change_pct(mark, prev),
                    state=STATE_POLLED,
                    ts_ms=self._now_ms(),
                )
            )
        return out


_CLASSES: dict[str, type[_VenueFeed]] = {
    VENUE_BINANCE: BinanceTickerFeed,
    VENUE_KRAKEN: KrakenTickerFeed,
    VENUE_HYPERLIQUID: HyperliquidTickerFeed,
}


def validate_pairs(pairs: Iterable[tuple[str, str]]) -> list[tuple[str, str]]:
    """Canonical ``(venue, symbol)`` pairs; raises ``ValueError`` on the first bad one."""
    out: list[tuple[str, str]] = []
    for venue, raw in pairs:
        if venue not in _CLASSES:
            raise ValueError(f"unknown venue {venue!r}")
        symbol = normalize_pair(venue, raw)
        if symbol is None:
            raise ValueError(f"invalid {venue} symbol {raw!r}")
        if (venue, symbol) not in out:
            out.append((venue, symbol))
    return out


def build_feeds(pairs: Iterable[tuple[str, str]], **kwargs: Any) -> list[_VenueFeed]:
    """Group validated ``(venue, symbol)`` pairs into one producer per venue."""
    grouped: dict[str, list[str]] = {}
    for venue, symbol in validate_pairs(pairs):
        grouped.setdefault(venue, []).append(symbol)
    return [_CLASSES[venue](symbols, **kwargs) for venue, symbols in grouped.items()]


__all__ = [
    "BinanceTickerFeed",
    "HyperliquidTickerFeed",
    "KrakenTickerFeed",
    "STATE_DEGRADED",
    "STATE_LIVE",
    "STATE_POLLED",
    "STATE_RECONNECTING",
    "TickerUpdate",
    "VENUES",
    "VenueState",
    "build_feeds",
    "normalize_pair",
    "parse_hyperliquid_ctxs",
    "parse_kraken_ticker_row",
    "validate_pairs",
]
