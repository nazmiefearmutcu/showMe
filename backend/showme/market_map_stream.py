"""Shared, public exchange ticker feed for MAP. No orders or account access."""
from __future__ import annotations

import asyncio
import contextlib
import json
import math
import time
from contextlib import asynccontextmanager
from typing import Any

import httpx

# Exact CoinGecko identities, never a guessed upper-cased symbol. Delisted or
# unavailable pairs simply stay on their original CoinGecko observation.
COIN_PAIRS = {
    "bitcoin": "BTCUSDT", "ethereum": "ETHUSDT", "binancecoin": "BNBUSDT",
    "ripple": "XRPUSDT", "solana": "SOLUSDT", "tron": "TRXUSDT",
    "dogecoin": "DOGEUSDT", "cardano": "ADAUSDT", "chainlink": "LINKUSDT",
    "avalanche-2": "AVAXUSDT", "sui": "SUIUSDT", "stellar": "XLMUSDT",
    "bitcoin-cash": "BCHUSDT", "litecoin": "LTCUSDT", "zcash": "ZECUSDT",
    "hedera-hashgraph": "HBARUSDT", "near": "NEARUSDT", "uniswap": "UNIUSDT",
    "polkadot": "DOTUSDT", "shiba-inu": "SHIBUSDT", "pepe": "PEPEUSDT",
    "aptos": "APTUSDT", "arbitrum": "ARBUSDT", "optimism": "OPUSDT",
    "injective-protocol": "INJUSDT", "render-token": "RENDERUSDT",
    "bittensor": "TAOUSDT", "ondo-finance": "ONDOUSDT", "aave": "AAVEUSDT",
    "cosmos": "ATOMUSDT", "algorand": "ALGOUSDT", "filecoin": "FILUSDT",
    "vechain": "VETUSDT", "internet-computer": "ICPUSDT",
    "ethereum-classic": "ETCUSDT", "quant-network": "QNTUSDT",
    "worldcoin-wld": "WLDUSDT", "layerzero": "ZROUSDT", "ethena": "ENAUSDT",
    "usd-coin": "USDCUSDT", "dai": "DAIUSDT", "first-digital-usd": "FDUSDUSDT",
    "true-usd": "TUSDUSDT", "pax-gold": "PAXGUSDT", "sky": "SKYUSDT",
    "morpho": "MORPHOUSDT", "pendle": "PENDLEUSDT", "sei-network": "SEIUSDT",
    "ether-fi": "ETHFIUSDT", "pump-fun": "PUMPUSDT", "hyperliquid": "HYPEUSDT",
}
PAIR_COINS = {pair: coin for coin, pair in COIN_PAIRS.items()}


def _number(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
        return number if math.isfinite(number) else None
    except (TypeError, ValueError, OverflowError):
        return None


def normalize_ticker(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    pair = raw.get("s", raw.get("symbol"))
    coin_id = PAIR_COINS.get(pair) if isinstance(pair, str) else None
    price = _number(raw.get("c", raw.get("lastPrice")))
    change = _number(raw.get("P", raw.get("priceChangePercent")))
    ts = _number(raw.get("E", raw.get("closeTime")))
    if not coin_id or price is None or price <= 0 or change is None or ts is None:
        return None
    # Exchange event/close time, never the time this server answered.
    if ts < 1_000_000_000_000 or ts > (time.time() + 60) * 1000:
        return None
    return {"id": coin_id, "pair": pair, "price": price, "change_pct": change,
            "ts": int(ts), "currency": "USDT", "period": "24h",
            "volume": _number(raw.get("v", raw.get("volume"))),
            "traded_value": _number(raw.get("q", raw.get("quoteVolume"))),
            "source": "binance"}


class MarketMapStream:
    """One upstream websocket and one bounded REST fallback per process.

    REST uses compact groups of <=20 valid pairs (weight2 per group). Startup
    discovery uses the smaller price list. Slow clients receive
    the newest full frame, rather than an unbounded backlog of stale frames.
    """

    def __init__(self) -> None:
        self.queues: set[asyncio.Queue] = set()
        self.tasks: list[asyncio.Task] = []
        self.latest: dict[str, dict[str, Any]] = {}
        self.last_ws = 0.0
        self.valid_pairs: list[str] | None = None

    @asynccontextmanager
    async def subscribe(self):
        queue: asyncio.Queue = asyncio.Queue(maxsize=1)
        self.queues.add(queue)
        if self.latest:
            queue.put_nowait(self.frame("poll"))
        if not self.tasks:
            self.tasks = [asyncio.create_task(self._websocket()), asyncio.create_task(self._poll())]
        try:
            yield queue
        finally:
            self.queues.discard(queue)
            if not self.queues:
                tasks, self.tasks = self.tasks, []
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)

    def frame(self, mode: str) -> dict[str, Any]:
        return {"type": "tickers", "mode": mode, "rows": list(self.latest.values())}

    def publish(self, payload: Any, mode: str) -> None:
        rows = payload if isinstance(payload, list) else []
        changed = False
        for raw in rows:
            row = normalize_ticker(raw)
            if row and row["ts"] >= self.latest.get(row["id"], {}).get("ts", 0):
                self.latest[row["id"]] = row
                changed = True
        if changed:
            self._broadcast(self.frame(mode))

    def _broadcast(self, frame: dict[str, Any]) -> None:
        for queue in tuple(self.queues):
            if queue.full():
                with contextlib.suppress(asyncio.QueueEmpty):
                    queue.get_nowait()
            queue.put_nowait(frame)

    async def _websocket(self) -> None:
        import websockets
        while True:
            try:
                async with websockets.connect(
                    "wss://data-stream.binance.vision/ws/!ticker@arr",
                    open_timeout=5, close_timeout=1, ping_interval=15, max_size=8_000_000,
                ) as socket:
                    while True:
                        raw = await asyncio.wait_for(socket.recv(), 8)
                        payload = json.loads(raw)
                        if isinstance(payload, list):
                            self.last_ws = time.monotonic()
                            self.publish(payload, "stream")
            except Exception:  # noqa: BLE001
                # REST continues while websocket access is blocked/unavailable.
                await asyncio.sleep(30)

    async def _poll(self) -> None:
        async with httpx.AsyncClient(timeout=6) as client:
            while True:
                if time.monotonic() - self.last_ws < 3:
                    await asyncio.sleep(2)
                    continue
                try:
                    endpoint = "https://data-api.binance.vision/api/v3/ticker/24hr"
                    if self.valid_pairs is None:
                        response = await client.get("https://data-api.binance.vision/api/v3/ticker/price")
                        response.raise_for_status()
                        payload = response.json()
                        self.valid_pairs = sorted({row["symbol"] for row in payload
                                                   if isinstance(row, dict) and row.get("symbol") in PAIR_COINS})
                    async def fetch_chunk(pairs):
                        symbols = json.dumps(pairs, separators=(",", ":"))
                        response = await client.get(endpoint, params={"symbols": symbols})
                        response.raise_for_status()
                        self.publish(response.json(), "poll")
                    await asyncio.gather(*(fetch_chunk(self.valid_pairs[index:index + 20])
                                           for index in range(0, len(self.valid_pairs), 20)))
                except Exception:  # noqa: BLE001 — retain last exchange observations
                    self._broadcast({"type": "status", "state": "reconnecting"})
                    await asyncio.sleep(4)
                await asyncio.sleep(2)
