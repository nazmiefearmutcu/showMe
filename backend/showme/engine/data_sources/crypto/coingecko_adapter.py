"""CoinGecko adapter — public crypto market data, anahtarsız (30/min).

DATA PIPELINE:
    Source: https://api.coingecko.com/api/v3
    Free: 30 calls/min. Pro: COINGECKO_API_KEY ile 500/min.
"""

from __future__ import annotations

import asyncio
import math
import os
from showme.secret_store import resolve_env
import re
import time
from collections import OrderedDict
from typing import Any
from urllib.parse import quote as _urlquote

import httpx
import pandas as pd

from showme.engine.core.base_data_source import (
    BaseDataSource, DataKind, DataRequest, DataSourceError
)


# Common Binance-style → CoinGecko id map.
_ID_MAP = {
    "BTC":  "bitcoin",   "BTCUSDT": "bitcoin",
    "ETH":  "ethereum",  "ETHUSDT": "ethereum",
    "BNB":  "binancecoin", "BNBUSDT": "binancecoin",
    "SOL":  "solana",    "SOLUSDT": "solana",
    "ADA":  "cardano",   "ADAUSDT": "cardano",
    "XRP":  "ripple",    "XRPUSDT": "ripple",
    "DOGE": "dogecoin",  "DOGEUSDT": "dogecoin",
    "MATIC":"polygon-pos","MATICUSDT":"polygon-pos",
    "DOT":  "polkadot",  "DOTUSDT": "polkadot",
    "AVAX": "avalanche-2","AVAXUSDT":"avalanche-2",
    "LINK": "chainlink", "LINKUSDT":"chainlink",
    "TRX":  "tron",      "TRXUSDT": "tron",
    "TON":  "the-open-network", "TONUSDT":"the-open-network",
    "SHIB": "shiba-inu", "SHIBUSDT":"shiba-inu",
    "LTC":  "litecoin",  "LTCUSDT": "litecoin",
    "BCH":  "bitcoin-cash","BCHUSDT":"bitcoin-cash",
    "UNI":  "uniswap",   "UNIUSDT": "uniswap",
    "ATOM": "cosmos",    "ATOMUSDT":"cosmos",
}


# Exact IDs only: never construct a Yahoo symbol from an arbitrary crypto
# ticker (in particular figure-heloc is not the FIGR equity).
_HISTORY_USD_SYMBOLS = {
    "bitcoin": "BTC-USD", "ethereum": "ETH-USD", "binancecoin": "BNB-USD",
    "solana": "SOL-USD", "cardano": "ADA-USD", "ripple": "XRP-USD",
    "dogecoin": "DOGE-USD", "polkadot": "DOT-USD", "avalanche-2": "AVAX-USD",
    "chainlink": "LINK-USD", "tron": "TRX-USD", "shiba-inu": "SHIB-USD",
    "litecoin": "LTC-USD", "bitcoin-cash": "BCH-USD", "uniswap": "UNI-USD",
    "cosmos": "ATOM-USD",
}


def validate_history_request(coin_id: Any, days: Any = 30) -> tuple[str, int | str]:
    """Validate an exact provider ID; this path never resolves a ticker."""
    if not isinstance(coin_id, str) or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,127}", coin_id):
        raise ValueError("coin_id must be an exact lowercase CoinGecko ID (for example figure-heloc).")
    if isinstance(days, bool) or not isinstance(days, (int, str)) or str(days) not in {"1", "7", "30", "90", "365", "1825", "max"}:
        raise ValueError("days must be one of 1, 7, 30, 90, 365, 1825 or max.")
    return coin_id, "max" if days == "max" else int(days)


class CoinGeckoAdapter(BaseDataSource):
    name = "coingecko"
    supported_kinds = (DataKind.QUOTE, DataKind.OHLCV, DataKind.REFDATA)
    rate_limit_rps = 0.5
    requires_api_key = False

    def __init__(self, config: dict[str, Any] | None = None) -> None:
        super().__init__(config)
        self.api_key = resolve_env("COINGECKO_API_KEY")
        # Pro keys are only valid on the pro host; sending them to the free
        # endpoint leaves the 30/min anonymous quota in place while the
        # adapter assumes the 500/min paid budget.
        default_base = (
            "https://pro-api.coingecko.com/api/v3" if self.api_key
            else "https://api.coingecko.com/api/v3"
        )
        self.base_url = (config or {}).get("base_url", default_base)
        if self.api_key:
            self.rate_limit_rps = 8.0
        self._client: httpx.AsyncClient | None = None
        self._markets_cache: tuple[float, list[dict[str, Any]]] | None = None
        self._markets_lock = asyncio.Lock()
        self._history_cache: OrderedDict[tuple[str, int | str], tuple[float, list[list[Any]]]] = OrderedDict()
        self._history_lock = asyncio.Lock()
        self._long_history_cache: OrderedDict[tuple[str, int | str], tuple[float, dict[str, Any]]] = OrderedDict()
        self._long_history_lock = asyncio.Lock()

    async def _client_(self) -> httpx.AsyncClient:
        if self._client is None:
            headers = {"Accept": "application/json"}
            if self.api_key:
                headers["x-cg-pro-api-key"] = self.api_key
            self._client = httpx.AsyncClient(
                base_url=self.base_url, timeout=15, headers=headers,
            )
        return self._client

    async def markets(self, limit: int = 100, timeout: float = 4.0) -> list[dict[str, Any]]:
        """One keyless markets batch, cached for 60s with serialized refresh.

        A short failure cache also prevents concurrent panes from repeatedly
        hitting an unavailable public endpoint. Observation times are retained
        from CoinGecko's ``last_updated`` rather than replaced by fetch time.
        """
        limit = max(1, min(int(limit), 100))
        # Honor short screen budgets too. Raising a 50ms request timeout to
        # 100ms lets the caller cancel us before the failure cache is written.
        request_timeout = max(0.001, min(float(timeout), 6.0))
        async with self._markets_lock:
            cached = self._markets_cache
            if cached is not None:
                at, rows = cached
                ttl = 60.0 if rows else 10.0
                if time.monotonic() - at < ttl:
                    return [dict(row) for row in rows[:limit]]
            try:
                client = await self._client_()
                response = await asyncio.wait_for(
                    client.get("/coins/markets", params={
                        "vs_currency": "usd", "order": "market_cap_desc",
                        "per_page": 100, "page": 1, "sparkline": "false",
                        "price_change_percentage": "24h",
                    }, timeout=request_timeout),
                    timeout=request_timeout,
                )
                response.raise_for_status()
                payload = response.json()
                rows = [dict(row) for row in payload if isinstance(row, dict)] if isinstance(payload, list) else []
            except Exception:  # noqa: BLE001 — caller retains a volume fallback
                rows = []
            self._markets_cache = (time.monotonic(), rows)
            return [dict(row) for row in rows[:limit]]

    async def price_history_by_id(self, coin_id: str, days: int | str = 30,
                                  timeout: float = 4.0) -> list[list[Any]]:
        """Return genuine USD price observations by exact ID, with bounded work.

        The lock provides singleflight and limits history HTTP concurrency to
        one per adapter. Queueing counts against the caller's deadline. Cache
        entries are isolated by ID/range and capped at 64; failures live 10s,
        successful observations 60s. This endpoint supplies prices, not OHLC.
        """
        coin_id, days = validate_history_request(coin_id, days)
        request_timeout = float(timeout)
        if not math.isfinite(request_timeout) or request_timeout <= 0:
            raise ValueError("timeout must be finite and positive.")
        request_timeout = min(request_timeout, 6.0)
        key = (coin_id, days)

        def cached_rows() -> list[list[Any]] | None:
            cached = self._history_cache.get(key)
            if cached is not None:
                at, rows = cached
                if time.monotonic() - at < (60.0 if len(rows) >= 2 else 10.0):
                    self._history_cache.move_to_end(key)
                    return [list(row) for row in rows]
                del self._history_cache[key]
            return None

        cached = cached_rows()
        if cached is not None:
            return cached
        deadline = asyncio.get_running_loop().time() + request_timeout
        try:
            await asyncio.wait_for(self._history_lock.acquire(), request_timeout)
        except TimeoutError:
            # A canceled waiter must not poison an active refresh's cache.
            return []
        try:
            cached = cached_rows()
            if cached is not None:
                return cached

            async def fetch_prices() -> list[list[Any]]:
                client = await self._client_()
                response = await client.get(
                    f"/coins/{_urlquote(coin_id, safe='')}/market_chart",
                    params={"vs_currency": "usd", "days": days},
                    timeout=max(0.001, deadline - asyncio.get_running_loop().time()),
                )
                response.raise_for_status()
                payload = response.json()
                prices = payload.get("prices") if isinstance(payload, dict) else None
                return [list(row[:2]) for row in prices
                        if isinstance(row, (list, tuple)) and len(row) >= 2] if isinstance(prices, list) else []

            try:
                rows = await asyncio.wait_for(fetch_prices(), max(0.001, deadline - asyncio.get_running_loop().time()))
            except Exception:  # noqa: BLE001 — explicit unavailable result upstream
                rows = []
            self._history_cache[key] = (time.monotonic(), rows)
            self._history_cache.move_to_end(key)
            while len(self._history_cache) > 64:
                self._history_cache.popitem(last=False)
            return [list(row) for row in rows]
        finally:
            self._history_lock.release()

    async def _yahoo_usd_history(self, symbol: str, days: int | str,
                                 timeout: float) -> list[list[Any]]:
        """Genuine daily USD closes and the latest timestamped provider quote.

        Yahoo's range=max can silently coarsen interval=1d to monthly; explicit
        period1=0 retains the available daily history instead. Use a separate
        client so a CoinGecko credential can never be forwarded to Yahoo.
        """
        end = int(time.time())
        params = {"period1": 0 if days == "max" else end - int(days) * 86400,
                  "period2": end, "interval": "1d", "includePrePost": "false"}
        async with httpx.AsyncClient(timeout=timeout, headers={
            "User-Agent": "Mozilla/5.0 showMe-chart/1.0", "Accept": "application/json",
        }) as client:
            response = await client.get(
                f"https://query1.finance.yahoo.com/v8/finance/chart/{_urlquote(symbol, safe='')}",
                params=params,
            )
            response.raise_for_status()
            payload = response.json()
        results = payload.get("chart", {}).get("result") if isinstance(payload, dict) else None
        result = results[0] if isinstance(results, list) and results else {}
        if not isinstance(result, dict):
            return []
        meta = result.get("meta") or {}
        if (meta.get("symbol") != symbol or meta.get("currency") != "USD" or
                meta.get("instrumentType") != "CRYPTOCURRENCY"):
            return []
        timestamps = result.get("timestamp") or []
        quotes = result.get("indicators", {}).get("quote") or []
        closes = quotes[0].get("close", []) if quotes and isinstance(quotes[0], dict) else []
        if not isinstance(timestamps, list) or not isinstance(closes, list):
            return []
        rows = [[stamp * 1000, close] for stamp, close in zip(timestamps, closes)
                if isinstance(stamp, (int, float)) and not isinstance(stamp, bool)]
        stamp, price = meta.get("regularMarketTime"), meta.get("regularMarketPrice")
        if (isinstance(stamp, (int, float)) and not isinstance(stamp, bool) and
                math.isfinite(stamp) and 0 < stamp <= end + 60 and
                isinstance(price, (int, float)) and not isinstance(price, bool) and
                math.isfinite(price) and price > 0):
            rows.append([stamp * 1000, price])
        return rows

    async def price_history_details_by_id(self, coin_id: str, days: int | str = 30,
                                         timeout: float = 6.0) -> dict[str, Any]:
        """History with truthful source/coverage, including usable 5Y and Max.

        Public CoinGecko history is limited to 365 days. Established assets
        have a curated USD historical source; other exact IDs retain only
        the real available CoinGecko observations with an explicit limit.
        """
        coin_id, days = validate_history_request(coin_id, days)
        timeout = float(timeout)
        if not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("timeout must be finite and positive.")
        timeout = min(timeout, 6.0)
        source_url = f"https://www.coingecko.com/en/coins/{_urlquote(coin_id, safe='')}"

        def details(prices: list[list[Any]], *, source: str = "coingecko",
                    url: str = source_url, note: str | None = None) -> dict[str, Any]:
            return {"prices": [list(row) for row in prices], "source": source,
                    "source_url": url, "coverage_note": note}

        if days not in (1825, "max"):
            return details(await self.price_history_by_id(coin_id, days, timeout))

        key = (coin_id, days)

        def stale_unavailable(data: dict[str, Any]) -> dict[str, Any]:
            return {**details([], source=data["source"], url=data["source_url"],
                              note="The long-history source is temporarily unavailable; the last received range remains displayed."),
                    "reason": "Yahoo Finance long history is temporarily unavailable. Keeping the last received range while automatic retries reconnect."}

        def cached_details() -> dict[str, Any] | None:
            cached = self._long_history_cache.get(key)
            if cached:
                at, data = cached
                failed_at = data.get("_refresh_failed_at")
                if failed_at is not None and time.monotonic() - failed_at < 10.0:
                    self._long_history_cache.move_to_end(key)
                    return stale_unavailable(data)
                if time.monotonic() - at < (60.0 if len(data["prices"]) >= 2 else 10.0):
                    self._long_history_cache.move_to_end(key)
                    return {**data, "prices": [list(row) for row in data["prices"]]}
                # Keep expired successful history until a replacement lands.
                # A failed update must not downgrade years of data to CG365.
            return None

        cached = cached_details()
        if cached is not None:
            return cached
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        try:
            await asyncio.wait_for(self._long_history_lock.acquire(), timeout)
        except TimeoutError:
            previous = self._long_history_cache.get(key)
            if previous and previous[1].get("source") == "yahoo_chart" and len(previous[1].get("prices", [])) >= 2:
                return stale_unavailable(previous[1])
            return details([])
        try:
            cached = cached_details()
            if cached is not None:
                return cached
            previous = self._long_history_cache.get(key)
            previous_yahoo = (previous is not None and previous[1].get("source") == "yahoo_chart"
                              and len(previous[1].get("prices", [])) >= 2)
            result = details([])
            # Paid CoinGecko can serve the exact requested long range.
            if self.api_key and not previous_yahoo:
                prices = await self.price_history_by_id(
                    coin_id, days, max(0.001, (deadline - loop.time()) * 0.55))
                result = details(prices)
            symbol = _HISTORY_USD_SYMBOLS.get(coin_id)
            if len(result["prices"]) < 2 and symbol and deadline > loop.time():
                try:
                    prices = await asyncio.wait_for(self._yahoo_usd_history(
                        symbol, days, max(0.001, (deadline - loop.time()) * 0.7)),
                        max(0.001, (deadline - loop.time()) * 0.75))
                except Exception:  # noqa: BLE001 — remaining budget permits exact-ID fallback
                    prices = []
                if len(prices) >= 2:
                    result = details(prices, source="yahoo_chart",
                                     url=f"https://finance.yahoo.com/quote/{symbol}/history/",
                                     note="Daily USD closes and latest reported quote. Max means all history available from this source.")
            if len(result["prices"]) < 2 and previous_yahoo:
                previous_at, previous_data = previous
                self._long_history_cache[key] = (
                    previous_at, {**previous_data, "_refresh_failed_at": time.monotonic()})
                self._long_history_cache.move_to_end(key)
                return stale_unavailable(previous_data)
            if len(result["prices"]) < 2 and deadline > loop.time():
                prices = await self.price_history_by_id(coin_id, 365, max(0.001, deadline - loop.time()))
                result = details(prices, note="Limited coverage: public CoinGecko provides up to 365 days, or since this asset's first observation. Longer history is unavailable for this exact asset.")
            self._long_history_cache[key] = (time.monotonic(), result)
            self._long_history_cache.move_to_end(key)
            while len(self._long_history_cache) > 32:
                self._long_history_cache.popitem(last=False)
            return {**result, "prices": [list(row) for row in result["prices"]]}
        finally:
            self._long_history_lock.release()

    @classmethod
    def _to_id(cls, symbol: str) -> str:
        # Pre-clean Yahoo-style separators ("BTC-USD", "BTC/USDT") so the
        # curated map and the bare-base fallback both see the Binance-style
        # form; an unstripped dash would fabricate ids like "btc-usd".
        s = str(symbol or "").upper().replace("-", "").replace("/", "")
        if s in _ID_MAP:
            return _ID_MAP[s]
        return _ID_MAP.get(cls._base_symbol(s), s.lower())

    @staticmethod
    def _is_mapped(symbol: str) -> bool:
        """True when ``symbol`` has a curated ``_ID_MAP`` entry. Curated ids are
        trusted even if CoinGecko's canonical symbol differs (e.g.
        MATIC→polygon-pos now reports symbol "POL")."""
        return symbol.upper() in _ID_MAP

    @staticmethod
    def _base_symbol(symbol: str) -> str:
        """Strip a trailing quote-currency suffix (and any ``-`` / ``/``
        separator) so "GASUSDT", "BTC-USD" and "BTC/USD" all reduce to the bare
        base symbol. Used to compare a Binance-style ticker against CoinGecko's
        canonical coin symbol when guarding against an id-fallback mismatch."""
        s = symbol.upper()
        for quote in ("USDT", "USDC", "USD", "FDUSD", "TUSD", "BUSD", "EUR", "TRY"):
            for sep in ("-", "/", ""):
                suffix = f"{sep}{quote}"
                if s.endswith(suffix) and len(s) > len(suffix):
                    return s[: -len(suffix)]
        return s

    async def quote(self, symbol: str, vs: str = "usd") -> dict[str, Any]:
        client = await self._client_()
        cg_id = self._to_id(symbol)
        if self._is_mapped(symbol):
            r = await client.get("/simple/price", params={
                "ids": cg_id, "vs_currencies": vs,
                "include_24hr_change": "true", "include_24hr_vol": "true",
                "include_market_cap": "true",
            })
            r.raise_for_status()
            return (r.json() or {}).get(cg_id, {})
        # Unmapped symbols resolve through the id-fallback, which can land
        # on a DIFFERENT asset (e.g. "GAS" → id "gas" = neogas). /simple/price
        # never echoes the coin's canonical symbol, so route unmapped quotes
        # through /coins/{id} and apply the same mismatch guard as REFDATA —
        # refuse to present another asset's price under the requested ticker.
        r = await client.get(f"/coins/{cg_id}", params={
            "localization": "false", "tickers": "false",
            "community_data": "false", "developer_data": "false",
        })
        r.raise_for_status()
        payload = self._guard_refdata_symbol(symbol, r.json())
        if isinstance(payload, dict) and payload.get("status") == "provider_unavailable":
            raise DataSourceError(
                str(payload.get("reason") or f"CoinGecko symbol mismatch for {symbol}")
            )
        market = (payload.get("market_data") or {}) if isinstance(payload, dict) else {}
        return {
            vs: (market.get("current_price") or {}).get(vs),
            f"{vs}_24h_vol": (market.get("total_volume") or {}).get(vs),
            f"{vs}_24h_change": (
                (market.get("price_change_percentage_24h_in_currency") or {}).get(vs)
                or market.get("price_change_percentage_24h")
            ),
            f"{vs}_market_cap": (market.get("market_cap") or {}).get(vs),
        }

    async def ohlc(self, symbol: str, vs: str = "usd",
                   days: int = 30) -> pd.DataFrame:
        """OHLCV ticks. CoinGecko provides 4-hour candles for 30-90d range."""
        client = await self._client_()
        cg_id = self._to_id(symbol)
        r = await client.get(f"/coins/{cg_id}/ohlc",
                              params={"vs_currency": vs, "days": days})
        r.raise_for_status()
        rows = r.json() or []
        if not rows:
            return pd.DataFrame()
        df = pd.DataFrame(rows, columns=["ts", "open", "high", "low", "close"])
        df["ts"] = pd.to_datetime(df["ts"], unit="ms")
        return df.set_index("ts")

    async def market_chart(self, symbol: str, vs: str = "usd",
                            days: int | str = 30) -> pd.DataFrame:
        """Price + market_cap + total_volume time series (better resolution)."""
        client = await self._client_()
        cg_id = self._to_id(symbol)
        r = await client.get(f"/coins/{cg_id}/market_chart",
                              params={"vs_currency": vs, "days": days})
        r.raise_for_status()
        data = r.json() or {}
        prices = data.get("prices") or []
        caps = data.get("market_caps") or []
        vols = data.get("total_volumes") or []
        if not prices:
            return pd.DataFrame()
        df = pd.DataFrame({
            "ts": [pd.Timestamp(p[0], unit="ms") for p in prices],
            "price": [p[1] for p in prices],
            "market_cap": [c[1] if i < len(caps) else None for i, c in enumerate(caps)],
            "volume": [v[1] if i < len(vols) else None for i, v in enumerate(vols)],
        })
        return df.set_index("ts")

    async def fetch(self, request: DataRequest) -> Any:
        sym = (request.instrument.symbol if request.instrument else None) or (
            request.symbols[0] if request.symbols else None
        )
        if not sym:
            raise DataSourceError("CoinGecko needs symbol")
        if request.kind == DataKind.QUOTE:
            data = await self.quote(sym)
            from showme.engine.core.quote import Quote, utcnow
            return Quote(
                symbol=sym, timestamp=utcnow(),
                last=data.get("usd"),
                volume_24h=data.get("usd_24h_vol"),
                source=self.name,
            )
        if request.kind == DataKind.OHLCV:
            return await self.ohlc(sym, days=int((request.extra or {}).get("days", 30)))
        if request.kind == DataKind.REFDATA:
            client = await self._client_()
            r = await client.get(f"/coins/{self._to_id(sym)}",
                                   params={"localization": "false", "tickers": "false",
                                           "community_data": "false", "developer_data": "false"})
            r.raise_for_status()
            payload = r.json()
            return self._guard_refdata_symbol(sym, payload)
        raise DataSourceError(f"unsupported kind {request.kind}")

    def _guard_refdata_symbol(self, symbol: str, payload: Any) -> Any:
        """Reject an id-fallback mismatch.

        Unmapped symbols use ``symbol.lower()`` as the CoinGecko id, which can
        resolve to a *different* asset (e.g. "GAS" → CoinGecko "gas" whose
        canonical symbol is "neogas"). Presenting that coin under the requested
        ticker would show the WRONG asset's profile. When the symbol was not
        curated in ``_ID_MAP`` and the returned coin's ``symbol`` does not match
        the requested base symbol, return an honest no-profile result instead.
        Curated (``_ID_MAP``) ids are trusted even if symbols differ."""
        if not isinstance(payload, dict):
            return payload
        if self._is_mapped(symbol):
            return payload
        returned = str(payload.get("symbol") or "").upper()
        requested = self._base_symbol(symbol)
        if returned and returned != requested:
            return {
                "symbol": requested,
                "status": "provider_unavailable",
                "reason": (
                    f"CoinGecko id '{self._to_id(symbol)}' resolved to a different "
                    f"asset (symbol '{returned}', not '{requested}'); refusing to "
                    "present mismatched profile data."
                ),
            }
        return payload
