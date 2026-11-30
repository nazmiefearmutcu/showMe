"""Coinbase Exchange public ticker adapter (no key).

DATA PIPELINE:
    Source: https://api.exchange.coinbase.com/products/{product_id}/ticker
    Public and keyless. The product id (for example BTC-USD) is validated before
    any request is made. A missing field is None, never zero.

Honesty: ``data_mode`` is ``live`` only for a ticker that was fetched in this call.
A failed call raises ``DataSourceError`` and never returns a stale or guessed price.
"""

from __future__ import annotations

import math
import re
from datetime import datetime, timezone
from typing import Any

import httpx

from showme.engine.core.base_data_source import BaseDataSource, DataKind, DataRequest, DataSourceError

BASE_URL = "https://api.exchange.coinbase.com"
_PRODUCT_RE = re.compile(r"^[A-Z0-9]{2,10}-[A-Z0-9]{2,10}$")
_TIMEOUT_S = 10.0


def validate_product_id(product_id: Any) -> str:
    """An exact Coinbase product id such as BTC-USD. Anything else is refused, not guessed."""
    text = str(product_id or "").strip().upper()
    if not _PRODUCT_RE.match(text):
        raise ValueError("product_id must look like BTC-USD (two to ten letters or digits, a dash, then the quote).")
    return text


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _iso(value: Any) -> str | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.isoformat()


def normalize_ticker(payload: Any, product_id: str, fetched_at: str) -> dict[str, Any]:
    """Map a Coinbase ticker payload to showMe's quote shape. Missing fields stay None."""
    body = payload if isinstance(payload, dict) else {}
    return {
        "source": "coinbase",
        "product_id": product_id,
        "price": _number(body.get("price")),
        "bid": _number(body.get("bid")),
        "ask": _number(body.get("ask")),
        "volume_24h": _number(body.get("volume")),
        "last_trade_at": _iso(body.get("time")),
        "as_of": fetched_at,
        "data_mode": "live",
    }


class CoinbaseAdapter(BaseDataSource):
    name = "coinbase"
    supported_kinds = (DataKind.QUOTE,)
    rate_limit_rps = 2.0
    requires_api_key = False

    def __init__(self, config: dict[str, Any] | None = None) -> None:
        super().__init__(config)
        self.base_url = (config or {}).get("base_url", BASE_URL)

    async def ticker(self, product_id: str, *, client: httpx.AsyncClient | None = None) -> dict[str, Any]:
        """One public ticker. Raises ``DataSourceError`` when the provider is unreachable or refuses."""
        try:
            product = validate_product_id(product_id)
        except ValueError as exc:
            raise DataSourceError(str(exc)) from exc
        owned = client is None
        http = client or httpx.AsyncClient(
            base_url=self.base_url, timeout=_TIMEOUT_S, headers={"User-Agent": "showMe-connectors/1.0"}
        )
        try:
            response = await http.get(f"/products/{product}/ticker")
        except httpx.HTTPError as exc:
            raise DataSourceError(f"Coinbase is unreachable: {type(exc).__name__}") from exc
        finally:
            if owned:
                await http.aclose()
        if response.status_code >= 400:
            raise DataSourceError(f"Coinbase answered HTTP {response.status_code} for {product}.")
        try:
            payload = response.json()
        except ValueError as exc:
            raise DataSourceError("Coinbase returned a body that is not JSON.") from exc
        fetched_at = datetime.now(timezone.utc).isoformat()
        return normalize_ticker(payload, product, fetched_at)

    async def fetch(self, request: DataRequest) -> Any:
        symbol = (request.symbols or [""])[0] if request.symbols else (request.extra or {}).get("product_id", "")
        return await self.ticker(str(symbol))
