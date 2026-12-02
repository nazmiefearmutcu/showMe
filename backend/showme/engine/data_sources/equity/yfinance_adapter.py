"""yfinance adapter — kapsamlı equity/ETF/index/fx/commodity data source.

DATA PIPELINE:
    Source: yfinance (Yahoo Finance via requests)
    Cache:  in-memory adapter cache (60s)
    Fallback: stooq → polygon → finnhub
    Latency budget: <800ms warm, <3s cold

Yahoo public endpoints throttle aggressively. We keep an internal token
bucket and a circuit breaker.
"""

from __future__ import annotations

import asyncio
import csv
import io
import re
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx
import pandas as pd

from showme.engine.core.base_data_source import (
    BaseDataSource, DataKind, DataRequest, DataSourceError, RateLimitError
)
from showme.engine.core.instrument import Instrument
from showme.engine.core.quote import Quote, utcnow
from showme.engine.core.refdata import ReferenceData
from showme.engine.reference.exchange_registry import EXCHANGES
from showme.engine.utils.throttle import TokenBucket, CircuitBreaker


_INTERVAL_MAP: dict[str, str] = {
    "1m": "1m", "2m": "2m", "5m": "5m", "15m": "15m", "30m": "30m",
    "1h": "60m", "60m": "60m", "90m": "90m",
    "1d": "1d", "1d_unadj": "1d", "1w": "1wk", "1wk": "1wk",
    "1mo": "1mo", "3mo": "3mo",
    "4h": "60m",        # Yahoo lacks native 4h — caller resamples
    "1y": "1mo",
}


def _to_float(value: Any) -> float | None:
    try:
        if value in (None, "", "N/D"):
            return None
        return float(value)
    except Exception:
        return None


def _dividends_on_bars(index: pd.DatetimeIndex, events: Any) -> pd.Series:
    """Place chart dividend events on the bar that carries their date.

    An event goes to the first bar whose UTC date is on or after the event
    date (a dividend on a non-trading day settles on the next session). An
    event after the last bar falls outside the frame and is dropped. Bars with
    no event hold 0.0; the chart was requested with events=div, so a missing
    events block really means no dividend in the window.
    """
    out = pd.Series(0.0, index=index, dtype=float)
    if len(index) == 0 or not isinstance(events, dict):
        return out
    dividends = events.get("dividends")
    if not isinstance(dividends, dict):
        return out
    bar_dates = index.normalize()
    for raw in dividends.values():
        if not isinstance(raw, dict):
            continue
        amount = _to_float(raw.get("amount"))
        stamp = _to_float(raw.get("date"))
        if amount is None or stamp is None or amount <= 0:
            continue
        event_date = pd.Timestamp(int(stamp), unit="s", tz="UTC").normalize()
        pos = int(bar_dates.searchsorted(event_date, side="left"))
        if pos < len(index):
            out.iloc[pos] += amount
    return out


_STOOQ_QUOTE_TZ = "America/New_York"


def _stooq_quote_time(date_text: Any, time_text: Any) -> datetime | None:
    """Exchange time of a Stooq quote row (Date/Time columns) as UTC.

    Stooq's US listings are stamped in US Eastern. A row without a usable date
    or time returns None so the caller can refuse it instead of stamping fetch
    time on a price that may be a prior session's close (ASOF-4).
    """
    day = str(date_text or "").strip()
    clock = str(time_text or "").strip()
    if not day or not clock or "N/D" in (day, clock):
        return None
    try:
        from zoneinfo import ZoneInfo
        for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M"):
            try:
                local = datetime.strptime(f"{day} {clock}", fmt)
            except ValueError:
                continue
            return local.replace(tzinfo=ZoneInfo(_STOOQ_QUOTE_TZ)).astimezone(timezone.utc)
        return None
    except Exception:
        return None


def _chart_market_time(value: Any) -> datetime | None:
    """Epoch seconds from a chart ``meta.regularMarketTime`` as a UTC datetime."""
    ts = _to_float(value)
    if ts is None or ts <= 0:
        return None
    try:
        return datetime.fromtimestamp(ts, tz=timezone.utc)
    except (OverflowError, OSError, ValueError):
        return None

def _splits_on_bars(index: pd.DatetimeIndex, events: Any) -> pd.Series:
    """Place chart split events as a per-bar ratio (4:1 -> 4.0, 1:10 -> 0.1).

    Same bar rule as the dividends. Bars with no split hold 0.0, matching the
    ``splits`` column the yfinance ticker path returns. The source already
    split-adjusts closes and dividends; TRA reads the ratio only to count
    split events and name unadjusted moves (TRA#2).
    """
    out = pd.Series(0.0, index=index, dtype=float)
    if len(index) == 0 or not isinstance(events, dict):
        return out
    splits = events.get("splits")
    if not isinstance(splits, dict):
        return out
    bar_dates = index.normalize()
    for raw in splits.values():
        if not isinstance(raw, dict):
            continue
        numerator = _to_float(raw.get("numerator"))
        denominator = _to_float(raw.get("denominator"))
        if (numerator is None or denominator is None) and isinstance(raw.get("splitRatio"), str):
            parts = raw["splitRatio"].split(":")
            if len(parts) == 2:
                numerator, denominator = _to_float(parts[0]), _to_float(parts[1])
        stamp = _to_float(raw.get("date"))
        if numerator is None or denominator is None or stamp is None:
            continue
        if numerator <= 0 or denominator <= 0:
            continue
        event_date = pd.Timestamp(int(stamp), unit="s", tz="UTC").normalize()
        pos = int(bar_dates.searchsorted(event_date, side="left"))
        if pos < len(index):
            ratio = numerator / denominator
            out.iloc[pos] = ratio if out.iloc[pos] == 0.0 else out.iloc[pos] * ratio
    return out


def _as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _json_scalar(value: Any) -> Any:
    if value is None:
        return None
    try:
        if pd.isna(value):
            return None
    except Exception:
        pass
    if isinstance(value, pd.Timestamp):
        return _as_utc(value.to_pydatetime()).isoformat()
    if isinstance(value, datetime):
        return _as_utc(value).isoformat()
    if hasattr(value, "item"):
        try:
            return value.item()
        except Exception:
            pass
    return value


_YAHOO_CLASS_SHARE = re.compile(r"\.([A-Z])$")
_YAHOO_EXCHANGE_SUFFIXES = frozenset(
    exchange.yfinance_suffix for exchange in EXCHANGES.values() if exchange.yfinance_suffix
)


def _yahoo_batch_symbol(symbol: str) -> str:
    """Translate class-share dots (``BRK.B``) to Yahoo's dash form.

    Registered exchange suffixes keep their dot, including one-letter .L,
    .T and .V. A single trailing letter outside that registry is a class
    suffix (BRK.B/BF.B), which Yahoo's quote endpoint spells with a dash.
    """
    clean = str(symbol or "").strip().upper()
    suffix = clean[clean.rfind("."):] if "." in clean else ""
    if suffix in _YAHOO_EXCHANGE_SUFFIXES:
        return clean
    return _YAHOO_CLASS_SHARE.sub(r"-\1", clean)


def _frame_records(frame: Any, *, limit: int | None = None) -> list[dict[str, Any]]:
    if not isinstance(frame, pd.DataFrame) or frame.empty:
        return []
    df = frame.copy()
    if limit is not None:
        df = df.head(limit)
    df = df.reset_index()
    records: list[dict[str, Any]] = []
    for raw in df.to_dict(orient="records"):
        records.append({str(k): _json_scalar(v) for k, v in raw.items()})
    return records


class YFinanceAdapter(BaseDataSource):
    """yfinance is a read-only, anonymous-friendly Yahoo wrapper.

    We import yfinance lazily inside calls so a deployment that never uses
    equity (e.g. crypto-only) doesn't pay the dependency cost at boot.
    """
    name = "yfinance"
    supported_kinds = (
        DataKind.QUOTE, DataKind.OHLCV, DataKind.REFDATA,
        DataKind.FUNDAMENTALS, DataKind.EVENTS, DataKind.HOLDINGS,
        DataKind.OPTIONS_CHAIN, DataKind.NEWS,
    )
    rate_limit_rps = 2.0
    requires_api_key = False

    def __init__(self, config: dict[str, Any] | None = None) -> None:
        super().__init__(config)
        self._bucket = TokenBucket(rate=2.0, capacity=5)
        # Public Yahoo endpoints intermittently reject individual requests under
        # broad audits. Do not let a few transient misses lock every equity and
        # chart function; per-call fallbacks and timeouts handle those cases.
        self._breaker = CircuitBreaker(threshold=50, cooldown=5)
        self._info_cache: dict[str, tuple[datetime, ReferenceData]] = {}
        self._chart_client: httpx.AsyncClient | None = None
        # Batch quote transport (see ``fetch_refdata_batch``): one cookie/crumb
        # session shared by the chunks, serialized by ``_batch_lock``.
        self._batch_client: httpx.AsyncClient | None = None
        self._batch_crumb: str = ""
        self._batch_crumb_at: float = 0.0
        self._batch_lock = asyncio.Lock()

    async def fetch(self, request: DataRequest) -> Any:
        if self._breaker.open:
            raise RateLimitError(f"{self.name} circuit open")
        # Callers that run their own bounded concurrent fan-out (e.g. the
        # WEI world-index screen) may opt out of the shared token bucket
        # with ``bypass_rate_limit`` — the bucket wait used to sit inside
        # the caller's per-request latency budget, so symbols queued past
        # the first few timed out before their turn. Concurrency is capped
        # caller-side instead.
        if not request.extra.get("bypass_rate_limit"):
            await self._bucket.acquire()
        try:
            timeout = float(request.extra.get("timeout", self.config.get("timeout_seconds", 8)))
            if request.kind == DataKind.QUOTE:
                return await asyncio.wait_for(self._fetch_quote(request), timeout=timeout)
            if request.kind == DataKind.OHLCV:
                return await asyncio.wait_for(self._fetch_ohlcv(request), timeout=timeout)
            if request.kind == DataKind.REFDATA:
                return await asyncio.wait_for(self._fetch_refdata(request), timeout=timeout)
            if request.kind == DataKind.FUNDAMENTALS:
                return await asyncio.wait_for(self._fetch_fundamentals(request), timeout=timeout)
            if request.kind == DataKind.EVENTS:
                return await asyncio.wait_for(self._fetch_events(request), timeout=timeout)
            if request.kind == DataKind.HOLDINGS:
                return await asyncio.wait_for(self._fetch_holdings(request), timeout=timeout)
            if request.kind == DataKind.OPTIONS_CHAIN:
                return await asyncio.wait_for(self._fetch_options(request), timeout=timeout)
            if request.kind == DataKind.NEWS:
                return await asyncio.wait_for(self._fetch_news(request), timeout=timeout)
            raise DataSourceError(f"unsupported kind {request.kind}")
        except Exception:
            self._breaker.record_failure()
            raise
        else:
            self._breaker.record_success()

    # ── Internals ──
    @staticmethod
    def _yf_symbol(instrument: Instrument | None, fallback: str | None = None) -> str:
        if instrument is None:
            return fallback or ""
        sym = instrument.symbol
        # FX → "EURUSD=X"
        if instrument.asset_class.value == "FX" and "=" not in sym:
            return f"{sym}=X"
        # Yahoo uses dash-separated spot pairs for common crypto quotes.
        if instrument.asset_class.value == "CRYPTO":
            clean = sym.upper().replace("/", "").replace("-", "")
            for quote in ("USDT", "USDC", "USD"):
                if clean.endswith(quote) and len(clean) > len(quote):
                    base = clean[: -len(quote)]
                    yf_quote = "USD" if quote in {"USDT", "USDC"} else quote
                    return f"{base}-{yf_quote}"
        return sym

    def _ticker(self, symbol: str) -> Any:
        import yfinance as yf
        return yf.Ticker(symbol)

    async def _chart_client_(self) -> httpx.AsyncClient:
        if self._chart_client is None:
            self._chart_client = httpx.AsyncClient(
                base_url=str(self.config.get("base_url", "https://query1.finance.yahoo.com")),
                timeout=float(self.config.get("timeout_seconds", 6)),
                headers={"User-Agent": "showMe-yahoo-chart/1.0"},
            )
        return self._chart_client

    async def _fetch_news(self, req: DataRequest) -> list[dict[str, Any]]:
        sym = self._yf_symbol(req.instrument, req.symbols[0] if req.symbols else None)
        if not sym:
            raise DataSourceError("no symbol")
        ticker = await asyncio.to_thread(self._ticker, sym)
        raw_items = await asyncio.to_thread(lambda: getattr(ticker, "news", []) or [])
        out: list[dict[str, Any]] = []
        for item in raw_items[: req.limit or 25]:
            content = item.get("content") if isinstance(item, dict) else None
            if not isinstance(content, dict):
                content = item if isinstance(item, dict) else {}
            provider = content.get("provider") if isinstance(content.get("provider"), dict) else {}
            canonical = content.get("canonicalUrl") if isinstance(content.get("canonicalUrl"), dict) else {}
            click = content.get("clickThroughUrl") if isinstance(content.get("clickThroughUrl"), dict) else {}
            out.append({
                "title": content.get("title") or "",
                "summary": content.get("summary") or content.get("description") or "",
                "published_at": content.get("pubDate") or content.get("displayTime"),
                "url": canonical.get("url") or click.get("url"),
                "source": provider.get("displayName") or "Yahoo Finance",
                "provider": "yfinance",
            })
        return out

    async def _fetch_quote(self, req: DataRequest) -> Quote:
        sym = self._yf_symbol(req.instrument, req.symbols[0] if req.symbols else None)
        if not sym:
            raise DataSourceError("no symbol in request")
        if req.instrument and req.instrument.asset_class.value in {"EQUITY", "ETF", "REIT"}:
            raced_quote = await self._race_equity_quotes(sym, req.instrument.symbol)
            if raced_quote is not None:
                return raced_quote
        try:
            return await self._fetch_chart_quote(sym)
        except Exception as exc:
            # fast_info has no exchange timestamp (yfinance 1.3.0), so it cannot
            # yield an honest "as of" for the last price. Refuse instead of
            # stamping fetch time (ASOF-4).
            raise DataSourceError(
                f"yfinance chart quote unavailable for {sym}; fast_info has no exchange time"
            ) from exc

    async def _fetch_chart_quote(self, sym: str) -> Quote:
        try:
            client = await self._chart_client_()
            response = await client.get(f"/v8/finance/chart/{sym}", params={"range": "1d", "interval": "1m"})
            response.raise_for_status()
            result = (((response.json() or {}).get("chart") or {}).get("result") or [None])[0] or {}
            meta = result.get("meta") or {}
            # ``previousClose`` is the prior session's close and is never the
            # current last. The quote is stamped with the exchange's own market
            # time, never the fetch time, so a stale price cannot pass as live
            # (merged ASOF-4 + FXFC: a price without market time is refused,
            # because consumers other than FXFC read Quote.timestamp directly).
            last = _to_float(meta.get("regularMarketPrice"))
            market_time = _chart_market_time(meta.get("regularMarketTime"))
            if last is None or market_time is None:
                raise DataSourceError(f"yfinance chart for {sym} has no timed regularMarketPrice")
            return Quote(
                symbol=sym,
                timestamp=market_time,
                timestamp_source="upstream_market_time",
                last=last,
                volume_24h=meta.get("regularMarketVolume"),
                open_24h=meta.get("regularMarketOpen"),
                high_24h=meta.get("regularMarketDayHigh"),
                low_24h=meta.get("regularMarketDayLow"),
                close_prev=meta.get("previousClose"),
                source=self.name,
            )
        except Exception:
            raise

    async def _race_equity_quotes(self, yahoo_symbol: str, raw_symbol: str) -> Quote | None:
        tasks = {
            asyncio.create_task(self._fetch_chart_quote(yahoo_symbol)),
            asyncio.create_task(self._fetch_stooq_quote(raw_symbol)),
        }
        pending = set(tasks)
        deadline = asyncio.get_running_loop().time() + 3.0
        try:
            while pending:
                timeout = max(0.0, deadline - asyncio.get_running_loop().time())
                if timeout <= 0:
                    break
                done, pending = await asyncio.wait(
                    pending,
                    timeout=timeout,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if not done:
                    break
                for task in done:
                    try:
                        quote = task.result()
                    except Exception:
                        continue
                    if quote is not None:
                        return quote
            return None
        finally:
            for task in pending:
                task.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)

    async def _fetch_stooq_quote(self, symbol: str) -> Quote | None:
        stooq_symbol = self._stooq_symbol(symbol)
        if not stooq_symbol:
            return None
        try:
            async with httpx.AsyncClient(
                base_url="https://stooq.com",
                timeout=min(float(self.config.get("timeout_seconds", 6)), 3.0),
                follow_redirects=True,
                headers={"User-Agent": "showMe-stooq-quote/1.0"},
            ) as client:
                response = await client.get(
                    "/q/l/",
                    params={"s": stooq_symbol, "f": "sd2t2ohlcv", "h": "", "e": "csv"},
                )
                response.raise_for_status()
            rows = list(csv.DictReader(io.StringIO(response.text)))
            if not rows:
                return None
            row = rows[0]
            close = _to_float(row.get("Close"))
            if close is None:
                return None
            market_time = _stooq_quote_time(row.get("Date"), row.get("Time"))
            if market_time is None:
                return None
            return Quote(
                symbol=symbol.upper(),
                timestamp=market_time,
                timestamp_source="upstream_market_time",
                last=close,
                open_24h=_to_float(row.get("Open")),
                high_24h=_to_float(row.get("High")),
                low_24h=_to_float(row.get("Low")),
                volume_24h=_to_float(row.get("Volume")),
                source="stooq_quote",
            )
        except Exception:
            return None

    @staticmethod
    def _stooq_symbol(symbol: str) -> str:
        """Map a raw ticker to Stooq's quote form: US equities need a
        ``.us`` suffix and class shares use a dash (``BRK.B`` / ``BRK-B``
        → ``brk-b.us``), never a dot."""
        clean = str(symbol or "").strip().lower()
        if not clean:
            return ""
        clean = re.sub(r"[.\-]([a-z])$", r"-\1", clean)
        if "." not in clean:
            return f"{clean}.us"
        return clean

    async def _fetch_ohlcv(self, req: DataRequest) -> pd.DataFrame:
        sym = self._yf_symbol(req.instrument, req.symbols[0] if req.symbols else None)
        if not sym:
            raise DataSourceError("no symbol")
        interval = _INTERVAL_MAP.get(req.interval or "1d", "1d")
        period = req.extra.get("period")
        start = req.start
        end = req.end or datetime.now(tz=timezone.utc)
        if start is None and not period:
            # default last 6 months
            period = "6mo"
        try:
            df = await self._fetch_chart_ohlcv(sym, interval, start, end, period)
            if not df.empty:
                if (req.interval or "").lower() == "4h":
                    df = df.resample("4H").agg({
                        "open": "first", "high": "max", "low": "min",
                        "close": "last", "volume": "sum",
                    }).dropna()
                if req.limit:
                    df = df.tail(req.limit)
                return df
        except Exception:
            pass
        ticker = await asyncio.to_thread(self._ticker, sym)
        if period:
            df = await asyncio.to_thread(
                ticker.history, period=period, interval=interval,
                auto_adjust=False, actions=True,
            )
        else:
            df = await asyncio.to_thread(
                ticker.history, start=start, end=end, interval=interval,
                auto_adjust=False, actions=True,
            )
        df = df.rename(columns={
            "Open": "open", "High": "high", "Low": "low",
            "Close": "close", "Volume": "volume",
            "Dividends": "dividends", "Stock Splits": "splits",
        })
        # 4h resample if requested
        if (req.interval or "").lower() == "4h":
            df = df.resample("4H").agg({
                "open": "first", "high": "max", "low": "min",
                "close": "last", "volume": "sum",
            }).dropna()
        if req.limit:
            df = df.tail(req.limit)
        return df

    async def _fetch_chart_ohlcv(
        self,
        sym: str,
        interval: str,
        start: datetime | None,
        end: datetime | None,
        period: str | None,
    ) -> pd.DataFrame:
        client = await self._chart_client_()
        params: dict[str, Any] = {
            "interval": interval,
            "includePrePost": "false",
            "events": "div,splits",
        }
        if period:
            params["range"] = period
        else:
            if start is None:
                start = datetime.now(tz=timezone.utc) - timedelta(days=180)
            if end is None:
                end = datetime.now(tz=timezone.utc)
            params["period1"] = int(_as_utc(start).timestamp())
            params["period2"] = int(_as_utc(end).timestamp())
        response = await client.get(f"/v8/finance/chart/{sym}", params=params)
        response.raise_for_status()
        result = (((response.json() or {}).get("chart") or {}).get("result") or [None])[0]
        if not isinstance(result, dict):
            return pd.DataFrame()
        timestamps = result.get("timestamp") or []
        quote = (((result.get("indicators") or {}).get("quote") or [None])[0]) or {}
        if not timestamps or not isinstance(quote, dict):
            return pd.DataFrame()
        idx = pd.to_datetime(timestamps, unit="s", utc=True)
        frame = pd.DataFrame(
            {
                "open": quote.get("open") or [],
                "high": quote.get("high") or [],
                "low": quote.get("low") or [],
                "close": quote.get("close") or [],
                "volume": quote.get("volume") or [],
            },
            index=idx,
        )
        frame = frame.dropna(subset=["close"])
        # The request asked for events=div,splits. The chart answers with a
        # ``events.dividends`` map (unix ts -> {amount, date}); keep it as a
        # dividends column so callers do not read a missing series as zero.
        frame["dividends"] = _dividends_on_bars(frame.index, result.get("events"))
        # Split events are kept as a per-bar ratio, like the ticker path's
        # "splits" column; closes are already split-adjusted by the source (TRA#2).
        frame["splits"] = _splits_on_bars(frame.index, result.get("events"))
        return frame

    async def _fetch_refdata(self, req: DataRequest) -> ReferenceData:
        sym = self._yf_symbol(req.instrument, req.symbols[0] if req.symbols else None)
        cached = self._info_cache.get(sym)
        include_recommendations = bool(req.extra.get("include_recommendations"))
        if cached and not include_recommendations and (utcnow() - cached[0]) < timedelta(hours=12):
            return cached[1]
        ticker = await asyncio.to_thread(self._ticker, sym)
        try:
            info = await asyncio.wait_for(
                asyncio.to_thread(lambda: getattr(ticker, "info", {}) or {}),
                timeout=float(req.extra.get("info_timeout", 8)),
            )
        except Exception as exc:
            info = {}
            info_error = str(exc)
        else:
            info_error = ""
        raw = {k: v for k, v in info.items() if k not in {"longBusinessSummary"}}
        if info_error:
            raw["info_error"] = info_error
        if include_recommendations:
            try:
                recs = await asyncio.wait_for(
                    asyncio.to_thread(lambda: getattr(ticker, "recommendations_summary", pd.DataFrame())),
                    timeout=float(req.extra.get("recommendations_timeout", 8)),
                )
                if not isinstance(recs, pd.DataFrame) or recs.empty:
                    recs = await asyncio.wait_for(
                        asyncio.to_thread(lambda: getattr(ticker, "recommendations", pd.DataFrame())),
                        timeout=float(req.extra.get("recommendations_timeout", 8)),
                    )
                raw["recommendations_summary"] = _frame_records(recs)
            except Exception as exc:
                raw["recommendations_error"] = str(exc)
            try:
                actions = await asyncio.wait_for(
                    asyncio.to_thread(lambda: getattr(ticker, "upgrades_downgrades", pd.DataFrame())),
                    timeout=float(req.extra.get("actions_timeout", 8)),
                )
                if isinstance(actions, pd.DataFrame) and not actions.empty:
                    actions = actions.sort_index(ascending=False)
                raw["upgrades_downgrades"] = _frame_records(actions, limit=80)
            except Exception as exc:
                raw["upgrades_downgrades_error"] = str(exc)
        rd = ReferenceData(
            symbol=sym,
            name=info.get("shortName") or info.get("longName"),
            asset_class=req.instrument.asset_class.value if req.instrument else None,
            exchange=info.get("exchange"),
            currency=info.get("currency"),
            country=info.get("country"),
            sector=info.get("sector"),
            industry=info.get("industry"),
            market_cap=info.get("marketCap"),
            shares_outstanding=info.get("sharesOutstanding"),
            shares_float=info.get("floatShares"),
            employees=info.get("fullTimeEmployees"),
            website=info.get("website"),
            description=info.get("longBusinessSummary"),
            ceo=info.get("companyOfficers", [{}])[0].get("name") if info.get("companyOfficers") else None,
            headquarters=", ".join(filter(None, [info.get("city"), info.get("state"), info.get("country")])),
            isin=info.get("isin"),
            source=self.name,
            fetched_at=utcnow(),
            extras={"raw": raw},
        )
        # An empty profile is a failed fetch (yfinance swallows its HTTP errors); caching it
        # would keep the outage on screen for 12 hours after the network is back.
        if not include_recommendations and info:
            self._info_cache[sym] = (utcnow(), rd)
        return rd

    # ── Batched fundamentals (v7 quote) ──
    async def fetch_refdata_batch(
        self,
        symbols: list[str] | tuple[str, ...],
        *,
        chunk_size: int = 250,
        timeout: float | None = None,
    ) -> dict[str, dict[str, Any]]:
        """Batched Yahoo fundamentals for many symbols in a few calls.

        Yahoo's public ``/v7/finance/quote`` endpoint returns marketCap,
        trailingPE, priceToBook, dividendYield, last price and day change for
        up to a few hundred symbols per call. It needs the short anonymous
        cookie+crumb handshake yfinance itself performs. The response is keyed
        by the REQUESTED symbol (class-share dots are translated to Yahoo's
        dash form and mapped back). Any hard failure returns ``{}`` so callers
        keep their per-symbol fallback instead of seeing fabricated rows.
        """
        clean = [str(s).strip().upper() for s in symbols or () if str(s).strip()]
        if not clean:
            return {}
        request_timeout = float(
            timeout if timeout is not None else self.config.get("timeout_seconds", 8)
        )
        size = max(1, int(chunk_size))
        async with self._batch_lock:
            try:
                client = await self._batch_client_()
                crumb = await self._yahoo_crumb(client)
                if not crumb:
                    return {}
                out: dict[str, dict[str, Any]] = {}
                for start in range(0, len(clean), size):
                    chunk = clean[start:start + size]
                    payload = await self._yahoo_quote_chunk(
                        client, chunk, crumb, request_timeout
                    )
                    if payload:
                        out.update(payload)
                return out
            except Exception:  # noqa: BLE001 — callers fall back per symbol
                return {}

    async def _batch_client_(self) -> httpx.AsyncClient:
        if self._batch_client is None:
            self._batch_client = httpx.AsyncClient(
                base_url="https://query1.finance.yahoo.com",
                timeout=float(self.config.get("timeout_seconds", 8)),
                follow_redirects=True,
                headers={
                    "User-Agent": (
                        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                        "AppleWebKit/537.36 (KHTML, like Gecko) "
                        "Chrome/126.0 Safari/537.36"
                    ),
                    "Accept": "application/json,text/plain,*/*",
                },
            )
        return self._batch_client

    async def _yahoo_crumb(self, client: httpx.AsyncClient, *, force: bool = False) -> str:
        now = utcnow().timestamp()
        if not force and self._batch_crumb and (now - self._batch_crumb_at) < 1800:
            return self._batch_crumb
        try:
            try:
                # Sets the anonymous session cookie; the endpoint itself often
                # 404s, which is fine.
                await client.get("https://fc.yahoo.com/", timeout=6.0)
            except Exception:  # noqa: BLE001
                pass
            response = await client.get("/v1/test/getcrumb", timeout=8.0)
            response.raise_for_status()
            crumb = (response.text or "").strip()
        except Exception:  # noqa: BLE001
            crumb = ""
        self._batch_crumb = crumb
        self._batch_crumb_at = now
        return crumb

    async def _yahoo_quote_chunk(
        self,
        client: httpx.AsyncClient,
        chunk: list[str],
        crumb: str,
        timeout: float,
    ) -> dict[str, dict[str, Any]] | None:
        """One ``/v7/finance/quote`` call; ``None`` on a soft failure."""
        yahoo_to_requested = {_yahoo_batch_symbol(symbol): symbol for symbol in chunk}
        params = {"symbols": ",".join(yahoo_to_requested), "crumb": crumb}
        try:
            response = await client.get("/v7/finance/quote", params=params, timeout=timeout)
            if response.status_code in (401, 403):
                # Stale crumb — refresh once and retry the same chunk.
                fresh = await self._yahoo_crumb(client, force=True)
                if fresh:
                    response = await client.get(
                        "/v7/finance/quote",
                        params={**params, "crumb": fresh},
                        timeout=timeout,
                    )
            response.raise_for_status()
            results = (
                ((response.json() or {}).get("quoteResponse") or {}).get("result") or []
            )
        except Exception:  # noqa: BLE001 — a dead chunk must not kill the rest
            return None
        out: dict[str, dict[str, Any]] = {}
        for raw in results:
            if not isinstance(raw, dict):
                continue
            symbol = str(raw.get("symbol") or "").strip().upper()
            if not symbol:
                continue
            out[yahoo_to_requested.get(symbol, symbol)] = raw
        return out

    async def _fetch_fundamentals(self, req: DataRequest) -> dict[str, pd.DataFrame]:
        sym = self._yf_symbol(req.instrument, req.symbols[0] if req.symbols else None)
        ticker = await asyncio.to_thread(self._ticker, sym)
        period = req.extra.get("period", "annual")
        if period == "quarterly":
            inc = await asyncio.to_thread(getattr, ticker, "quarterly_income_stmt", pd.DataFrame())
            bs  = await asyncio.to_thread(getattr, ticker, "quarterly_balance_sheet", pd.DataFrame())
            cf  = await asyncio.to_thread(getattr, ticker, "quarterly_cashflow", pd.DataFrame())
        else:
            inc = await asyncio.to_thread(getattr, ticker, "income_stmt", pd.DataFrame())
            bs  = await asyncio.to_thread(getattr, ticker, "balance_sheet", pd.DataFrame())
            cf  = await asyncio.to_thread(getattr, ticker, "cashflow", pd.DataFrame())
        return {"income": inc, "balance": bs, "cashflow": cf}

    async def _fetch_events(self, req: DataRequest) -> dict[str, Any]:
        sym = self._yf_symbol(req.instrument, req.symbols[0] if req.symbols else None)
        ticker = await asyncio.to_thread(self._ticker, sym)
        return {
            "calendar": await asyncio.to_thread(getattr, ticker, "calendar", None),
            "earnings_dates": await asyncio.to_thread(getattr, ticker, "earnings_dates", pd.DataFrame()),
            "actions": await asyncio.to_thread(getattr, ticker, "actions", pd.DataFrame()),
            "dividends": await asyncio.to_thread(getattr, ticker, "dividends", pd.Series(dtype=float)),
            "splits": await asyncio.to_thread(getattr, ticker, "splits", pd.Series(dtype=float)),
        }

    async def _fetch_holdings(self, req: DataRequest) -> dict[str, Any]:
        sym = self._yf_symbol(req.instrument, req.symbols[0] if req.symbols else None)
        ticker = await asyncio.to_thread(self._ticker, sym)
        return {
            "major": await asyncio.to_thread(getattr, ticker, "major_holders", pd.DataFrame()),
            "institutional": await asyncio.to_thread(getattr, ticker, "institutional_holders", pd.DataFrame()),
            "mutualfund": await asyncio.to_thread(getattr, ticker, "mutualfund_holders", pd.DataFrame()),
            "insider_transactions": await asyncio.to_thread(getattr, ticker, "insider_transactions", pd.DataFrame()),
        }

    async def _fetch_options(self, req: DataRequest) -> dict[str, Any]:
        sym = self._yf_symbol(req.instrument, req.symbols[0] if req.symbols else None)
        ticker = await asyncio.to_thread(self._ticker, sym)
        expiries = await asyncio.to_thread(getattr, ticker, "options", ()) or ()
        target_expiry = req.extra.get("expiry")
        if target_expiry and target_expiry in expiries:
            chain = await asyncio.to_thread(ticker.option_chain, target_expiry)
            return {
                "expiry": target_expiry,
                "calls": chain.calls,
                "puts": chain.puts,
                "expiries": list(expiries),
            }
        return {"expiries": list(expiries), "calls": pd.DataFrame(), "puts": pd.DataFrame()}
