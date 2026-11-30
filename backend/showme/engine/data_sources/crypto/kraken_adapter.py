"""Kraken public ticker adapter (no key).

DATA PIPELINE:
    Source: https://api.kraken.com/0/public/Ticker?pair=<pair>
    Public and keyless. Kraken reports its own errors in the ``error`` list; a
    non-empty list is a failed call and is raised, never read as data.

Honesty: a field Kraken does not return is None, never zero. ``data_mode`` is
``live`` only for a ticker fetched in this call.
"""

from __future__ import annotations

import math
import re
from datetime import datetime, timezone
from typing import Any

import httpx

from showme.engine.core.base_data_source import BaseDataSource, DataKind, DataRequest, DataSourceError

BASE_URL = "https://api.kraken.com"
_PAIR_RE = re.compile(r"^[A-Za-z0-9]{2,12}$")
_TIMEOUT_S = 10.0


def validate_pair(pair: Any) -> str:
    text = str(pair or "").strip().upper()
    if not _PAIR_RE.match(text):
        raise ValueError("pair must be a Kraken pair such as XBTUSD (letters or digits, no separators).")
    return text


def _number(seq: Any, index: int) -> float | None:
    """Element ``index`` of a Kraken price array as a finite float, else None."""
    if not isinstance(seq, list) or len(seq) <= index:
        return None
    try:
        value = float(seq[index])
    except (TypeError, ValueError):
        return None
    return value if math.isfinite(value) else None


def normalize_ticker(result: Any, pair: str, fetched_at: str) -> dict[str, Any]:
    """Map one Kraken ticker entry to showMe's quote shape. ``a``/``b``/``c``/``v`` follow Kraken's docs."""
    body = result if isinstance(result, dict) else {}
    return {
        "source": "kraken",
        "pair": pair,
        "price": _number(body.get("c"), 0),
        "bid": _number(body.get("b"), 0),
        "ask": _number(body.get("a"), 0),
        "volume_24h": _number(body.get("v"), 1),
        "as_of": fetched_at,
        "data_mode": "live",
    }


class KrakenAdapter(BaseDataSource):
    name = "kraken"
    supported_kinds = (DataKind.QUOTE,)
    rate_limit_rps = 1.0
    requires_api_key = False

    def __init__(self, config: dict[str, Any] | None = None) -> None:
        super().__init__(config)
        self.base_url = (config or {}).get("base_url", BASE_URL)

    async def ticker(self, pair: str, *, client: httpx.AsyncClient | None = None) -> dict[str, Any]:
        try:
            wanted = validate_pair(pair)
        except ValueError as exc:
            raise DataSourceError(str(exc)) from exc
        owned = client is None
        http = client or httpx.AsyncClient(
            base_url=self.base_url, timeout=_TIMEOUT_S, headers={"User-Agent": "showMe-connectors/1.0"}
        )
        try:
            response = await http.get("/0/public/Ticker", params={"pair": wanted})
        except httpx.HTTPError as exc:
            raise DataSourceError(f"Kraken is unreachable: {type(exc).__name__}") from exc
        finally:
            if owned:
                await http.aclose()
        if response.status_code >= 400:
            raise DataSourceError(f"Kraken answered HTTP {response.status_code} for {wanted}.")
        try:
            payload = response.json()
        except ValueError as exc:
            raise DataSourceError("Kraken returned a body that is not JSON.") from exc
        errors = payload.get("error") if isinstance(payload, dict) else None
        if errors:
            raise DataSourceError(f"Kraken refused the request: {str(errors[0])[:200]}")
        result = payload.get("result") if isinstance(payload, dict) else None
        if not isinstance(result, dict) or not result:
            raise DataSourceError("Kraken returned no ticker for this pair.")
        # Kraken keys the answer by its own pair name (XBTUSD is returned as XXBTZUSD).
        entry_name, entry = next(iter(result.items()))
        fetched_at = datetime.now(timezone.utc).isoformat()
        out = normalize_ticker(entry, wanted, fetched_at)
        out["provider_pair"] = str(entry_name)
        return out

    async def fetch(self, request: DataRequest) -> Any:
        symbol = (request.symbols or [""])[0] if request.symbols else (request.extra or {}).get("pair", "")
        return await self.ticker(str(symbol))
