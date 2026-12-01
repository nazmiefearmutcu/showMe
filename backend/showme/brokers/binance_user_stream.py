"""Binance spot user-data stream: execution reports pushed to the order hub.

Same pattern as the Alpaca ``trade_updates`` reader in ``alpaca.py``. It runs
only when the user has their own Binance key (``BINANCE_API_KEY`` and
``BINANCE_API_SECRET``); without one the status is ``not_configured`` and no
socket is opened. Nothing here is simulated: a fill is published only when
Binance sends an ``executionReport`` for it.

Flow: POST ``/api/v3/userDataStream`` returns a ``listenKey`` (the key header
only, no signature), the socket is ``wss://stream.binance.com:9443/ws/<key>``,
and the key is kept alive with PUT every 30 minutes.
"""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Any

LOG = logging.getLogger("showme.brokers.binance_user_stream")

BINANCE_REST_URL = "https://api.binance.com"
BINANCE_USER_WS_URL = "wss://stream.binance.com:9443/ws"
LISTEN_KEY_PATH = "/api/v3/userDataStream"
KEEPALIVE_SECONDS = 30 * 60
MAX_BACKOFF_SECONDS = 60.0

# Binance order status (``X`` on an executionReport) -> order-hub state.
# Statuses not listed (PENDING_CANCEL, REPLACED, ...) are not shown.
_EXEC_STATES: dict[str, str] = {
    "NEW": "accepted",
    "PARTIALLY_FILLED": "partially_filled",
    "FILLED": "filled",
    "CANCELED": "cancelled",
    "REJECTED": "rejected",
    "EXPIRED": "expired",
}
_FILL_STATES = frozenset({"partially_filled", "filled"})


def _num(value: Any) -> float | None:
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if out == out else None  # NaN -> None


def _event_time(ms: Any) -> str:
    value = _num(ms)
    if value is None or value <= 0:
        return ""
    try:
        return datetime.fromtimestamp(value / 1000.0, UTC).isoformat()
    except (OverflowError, OSError, ValueError):
        return ""


def parse_execution_report(message: Any) -> dict[str, Any] | None:
    """Order-event fields for one ``executionReport``, or None for other frames.

    ``avg_fill_price`` is the cumulative quote quantity over the cumulative base
    quantity (``Z / z``). ``last_fill_price`` is the price of the latest
    execution (``L``) and only for fill states. A missing value stays None.
    """
    if not isinstance(message, dict) or message.get("e") != "executionReport":
        return None
    status = str(message.get("X") or "").upper()
    state = _EXEC_STATES.get(status)
    if state is None:
        return None
    filled = _num(message.get("z")) or 0.0
    quote_filled = _num(message.get("Z"))
    avg_fill: float | None = None
    if state in _FILL_STATES and quote_filled is not None and filled > 0:
        avg_fill = quote_filled / filled
    last_fill = _num(message.get("L")) if state in _FILL_STATES else None
    return {
        "source": "binance",
        "state": state,
        "broker": "binance",
        "order_id": str(message.get("i") or ""),
        "symbol": str(message.get("s") or ""),
        "side": str(message.get("S") or ""),
        "quantity": _num(message.get("q")) or 0.0,
        "filled_quantity": filled,
        "avg_fill_price": avg_fill,
        "last_fill_price": last_fill,
        "status": status,
        "event_at": _event_time(message.get("E")),
    }


# (method, url, headers, params) -> decoded JSON object (or {} for empty bodies).
HttpCall = Callable[[str, str, dict[str, str], dict[str, str] | None], Awaitable[dict[str, Any]]]


class BinanceStreamError(RuntimeError):
    """The listenKey could not be obtained (network, auth or unexpected body)."""


async def _default_http(
    method: str, url: str, headers: dict[str, str], params: dict[str, str] | None
) -> dict[str, Any]:
    import httpx

    async with httpx.AsyncClient(timeout=10.0) as client:
        resp = await client.request(method, url, headers=headers, params=params)
        resp.raise_for_status()
        if not resp.content:
            return {}
        body = resp.json()
        return body if isinstance(body, dict) else {}


class BinanceUserDataStream:
    """Client for the user's own Binance spot user-data stream."""

    def __init__(
        self,
        *,
        api_key: str | None = None,
        secret: str | None = None,
        rest_url: str | None = None,
        ws_url: str | None = None,
        connect: Callable[..., Any] | None = None,
        http: HttpCall | None = None,
    ) -> None:
        self.api_key = api_key if api_key is not None else os.environ.get("BINANCE_API_KEY", "")
        self.secret = secret if secret is not None else os.environ.get("BINANCE_API_SECRET", "")
        self.rest_url = (rest_url or BINANCE_REST_URL).rstrip("/")
        self.ws_url = (ws_url or BINANCE_USER_WS_URL).rstrip("/")
        self._connect = connect
        self._http: HttpCall = http or _default_http

    @property
    def configured(self) -> bool:
        return bool(self.api_key and self.secret)

    def status(self) -> dict[str, Any]:
        if not self.configured:
            return {
                "state": "not_configured",
                "reason": "Set BINANCE_API_KEY and BINANCE_API_SECRET to receive Binance order updates.",
                "stream_url": self.ws_url,
            }
        return {"state": "configured", "reason": None, "stream_url": self.ws_url}

    def _headers(self) -> dict[str, str]:
        return {"X-MBX-APIKEY": self.api_key}

    async def create_listen_key(self) -> str:
        """Request a listenKey. Raises BinanceStreamError with the reason on failure."""
        try:
            body = await self._http("POST", f"{self.rest_url}{LISTEN_KEY_PATH}", self._headers(), None)
        except Exception as exc:  # noqa: BLE001 - surfaced as a stream error
            raise BinanceStreamError(f"listenKey request failed: {exc}") from exc
        key = body.get("listenKey") if isinstance(body, dict) else None
        if not isinstance(key, str) or not key:
            raise BinanceStreamError("listenKey missing from Binance response")
        return key

    async def keepalive(self, listen_key: str) -> None:
        await self._http("PUT", f"{self.rest_url}{LISTEN_KEY_PATH}", self._headers(), {"listenKey": listen_key})

    async def _keepalive_loop(self, listen_key: str) -> None:
        while True:
            await asyncio.sleep(KEEPALIVE_SECONDS)
            try:
                await self.keepalive(listen_key)
            except Exception as exc:  # noqa: BLE001 - next reconnect re-issues a key
                LOG.warning("binance listenKey keepalive failed: %s", exc)

    async def run(self, publish: Callable[..., Any], *, max_frames: int | None = None) -> None:
        """Read execution reports until cancelled (or ``max_frames`` frames, for tests).

        Reconnects with a capped backoff; each reconnect requests a new listenKey.
        """
        import json

        if not self.configured:
            return
        connect = self._connect
        if connect is None:
            try:
                import websockets

                connect = websockets.connect
            except ImportError:  # pragma: no cover - websockets is a declared dependency
                return
        delay = 1.0
        frames = 0
        while True:
            try:
                listen_key = await self.create_listen_key()
                async with connect(f"{self.ws_url}/{listen_key}") as ws:
                    delay = 1.0
                    keeper = asyncio.create_task(self._keepalive_loop(listen_key))
                    try:
                        async for raw in ws:
                            frames += 1
                            try:
                                message = json.loads(raw)
                            except (TypeError, ValueError):
                                message = None
                            fields = parse_execution_report(message)
                            if fields is not None:
                                publish(**fields)
                            if max_frames is not None and frames >= max_frames:
                                return
                    finally:
                        keeper.cancel()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001 - reconnect on any transport failure
                LOG.info("binance user stream reconnecting: %s", exc)
                if max_frames is not None:
                    return
                await asyncio.sleep(delay)
                delay = min(delay * 2, MAX_BACKOFF_SECONDS)
