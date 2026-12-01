"""Fast quote snapshots for WATCH and quote streams.

This module deliberately avoids ShowMe function execution. WATCH needs a small,
reliable last-price service; routing it through DES couples it to slower
company-description paths and leaves equities blank when DES does not expose
quote fields.

Per PERF-05 P1: a small process-local TTL cache (5 s for crypto, 15 s for
equities) is shared by every concurrent caller of ``/api/quote/{symbol}`` so
N panes asking for the same symbol fan out to one upstream provider call
instead of N. Use :func:`quote_cache_get` / :func:`quote_cache_set` from the
HTTP layer to participate in the cache.
"""
from __future__ import annotations

import asyncio
import csv
import os
import threading
import time
from datetime import datetime, timezone
from io import StringIO
from typing import Any

import requests

from showme.crypto_aliases import (
    is_crypto_symbol as _is_crypto_symbol,
    resolve_crypto_symbol_alias,
    split_crypto_symbol,
)
COINGECKO_IDS = {
    "BTC": "bitcoin",
    "ETH": "ethereum",
    "BNB": "binancecoin",
    "SOL": "solana",
    "ADA": "cardano",
    "XRP": "ripple",
    "DOGE": "dogecoin",
    "MATIC": "polygon-pos",
    "DOT": "polkadot",
    "AVAX": "avalanche-2",
    "LINK": "chainlink",
    "TRX": "tron",
    "LTC": "litecoin",
    "BCH": "bitcoin-cash",
    "UNI": "uniswap",
    "ATOM": "cosmos",
    "FLOCK": "flock-2",
}


class QuoteFetchError(RuntimeError):
    """Raised when every quote provider fails for a symbol."""


# ── PERF-05 P1: small process-local TTL cache ───────────────────────────────
_QUOTE_CACHE_TTL_CRYPTO_S = 5.0
_QUOTE_CACHE_TTL_EQUITY_S = 15.0
_QUOTE_CACHE_MAX_ENTRIES = 1024
# (set_at_monotonic, expires_at_monotonic, payload) — S07 added set_at so the
# route can derive freshness without a second clock source.
_quote_cache: dict[str, tuple[float, float, dict[str, Any]]] = {}
_quote_cache_lock = threading.Lock()


def _cache_ttl_for(symbol: str) -> float:
    return _QUOTE_CACHE_TTL_CRYPTO_S if _is_crypto_symbol(symbol) else _QUOTE_CACHE_TTL_EQUITY_S


def quote_cache_get(symbol: str) -> dict[str, Any] | None:
    """Return a cached snapshot for ``symbol`` if still within TTL, else ``None``."""
    entry = quote_cache_get_entry(symbol)
    return entry[2] if entry is not None else None


def quote_cache_get_entry(
    symbol: str,
) -> tuple[float, float, dict[str, Any]] | None:
    """S07 — return the full ``(set_at, expires_at, payload)`` cache entry.

    Used by ``/api/quote/{symbol}`` to compute ``freshness_ms`` without a
    second source of truth. Returns ``None`` if absent or expired.
    """
    key = (symbol or "").strip().upper()
    if not key:
        return None
    now = time.monotonic()
    with _quote_cache_lock:
        entry = _quote_cache.get(key)
        if entry is None:
            return None
        set_at, expires_at, payload = entry
        if expires_at < now:
            _quote_cache.pop(key, None)
            return None
        return set_at, expires_at, payload


def quote_cache_set(symbol: str, payload: dict[str, Any]) -> None:
    """Store ``payload`` keyed on ``symbol`` with the per-asset-class TTL."""
    key = (symbol or "").strip().upper()
    if not key:
        return
    now = time.monotonic()
    expires_at = now + _cache_ttl_for(key)
    with _quote_cache_lock:
        if len(_quote_cache) >= _QUOTE_CACHE_MAX_ENTRIES:
            # Drop the oldest entry to keep the cache bounded; cheaper than
            # a full LRU and good enough at this size.
            oldest_key = min(_quote_cache, key=lambda k: _quote_cache[k][0])
            _quote_cache.pop(oldest_key, None)
        _quote_cache[key] = (now, expires_at, payload)


def quote_cache_freshness_ms(symbol: str) -> float | None:
    """S07 — milliseconds since ``quote_cache_set`` stored ``symbol``.

    Returns ``None`` if the entry is missing/expired. The route augments the
    cached payload with this value so the UI can show how old a snapshot is
    without re-fetching.
    """
    entry = quote_cache_get_entry(symbol)
    if entry is None:
        return None
    set_at, _expires_at, _payload = entry
    return max(0.0, (time.monotonic() - set_at) * 1000.0)


def quote_cache_clear() -> None:
    """Drop every cached snapshot. Used by tests + the /api/health reset."""
    with _quote_cache_lock:
        _quote_cache.clear()


async def fetch_quote_snapshot(symbol: str) -> dict[str, Any]:
    """Return a normalized last-price snapshot for crypto or equities."""
    target = clean_symbol(symbol)
    if not target:
        raise QuoteFetchError("empty symbol")
    if os.environ.get("SHOWME_LIVE_QUOTES") == "0":
        raise QuoteFetchError("live quotes disabled by SHOWME_LIVE_QUOTES=0")
    if is_crypto_symbol(target):
        return await asyncio.to_thread(fetch_crypto_quote_sync, target)
    return await asyncio.to_thread(fetch_equity_quote_sync, target)


def fallback_quote_snapshot(symbol: str, reason: str | None = None) -> dict[str, Any]:
    target = clean_symbol(symbol) or "AAPL"
    crypto = is_crypto_symbol(target)
    last = 78000.0 if crypto else 100.0
    previous = last * 0.99
    base, quote = split_crypto_symbol(target) if crypto else (target, "USD")
    return normalized_snapshot(
        symbol=target,
        asset_class="CRYPTO" if crypto else "EQUITY",
        last=last,
        previous_close=previous,
        change_pct=percent_change(last, previous),
        volume=1250000.0 if crypto else 1000000.0,
        bid=last * 0.999,
        ask=last * 1.001,
        source="showme_quote_template",
        provider_symbol=f"{base}{quote}" if crypto else target,
        currency=quote if crypto else "USD",
        raw={"provider_error": reason} if reason else {},
    )


# Desk shorthand → front-month futures. Without this a bare "XAU" resolved to
# an unrelated Yahoo ticker (a ~$4 trust) and DES showed its junk fundamentals
# instead of gold (owner 2026-09-16: "her şey bomboş"). The Welcome tiles
# already document the desk convention (GC=F gold, CL=F WTI).
_DESK_COMMODITY_ALIASES: dict[str, str] = {
    "XAU": "GC=F",
    "GOLD": "GC=F",
    "XAG": "SI=F",
    "SILVER": "SI=F",
    "XPT": "PL=F",
    "PALLADIUM": "PA=F",
    "XPD": "PA=F",
    "WTI": "CL=F",
    "BRENT": "BZ=F",
}


# Major currency codes used to recognize six-letter FX pairs typed in desk
# shorthand (TRYUSD, EURUSD, ...). Yahoo lists them with a "=X" suffix; a
# bare "TRYUSD" used to fail every provider ("quote err" in the watchlist,
# owner 2026-09-16).
_FX_CURRENCIES = frozenset(
    {
        "USD", "EUR", "GBP", "JPY", "CHF", "CAD", "AUD", "NZD", "SEK", "NOK",
        "DKK", "PLN", "CZK", "HUF", "TRY", "RUB", "CNY", "CNH", "HKD", "SGD",
        "INR", "KRW", "MXN", "BRL", "ARS", "ZAR", "ILS", "SAR", "AED", "QAR",
    }
)


# Borsa Istanbul aliases: the desk types colloquial codes (THY) while the
# provider needs the full BIST ticker (THYAO.IS). Only well-known names are
# mapped so nothing US-listed can be shadowed (owner 2026-09-16: "THY yazdım
# bir sik göstermiyor" - it resolved to an unrelated Yahoo ticker).
_BIST_ALIASES: dict[str, str] = {
    "THY": "THYAO.IS",
    "THYAO": "THYAO.IS",
    "PGSUS": "PGSUS.IS",
    "GARAN": "GARAN.IS",
    "AKBNK": "AKBNK.IS",
    "YKBNK": "YKBNK.IS",
    "ISCTR": "ISCTR.IS",
    "VAKBN": "VAKBN.IS",
    "HALKB": "HALKB.IS",
    "EREGL": "EREGL.IS",
    "ASELS": "ASELS.IS",
    "KCHOL": "KCHOL.IS",
    "SAHOL": "SAHOL.IS",
    "SISE": "SISE.IS",
    "TUPRS": "TUPRS.IS",
    "BIMAS": "BIMAS.IS",
    "FROTO": "FROTO.IS",
    "TOASO": "TOASO.IS",
    "TCELL": "TCELL.IS",
    "PETKM": "PETKM.IS",
    "ENKAI": "ENKAI.IS",
    "KOZAL": "KOZAL.IS",
    "KOZAA": "KOZAA.IS",
    "SASA": "SASA.IS",
    "HEKTS": "HEKTS.IS",
    "ODAS": "ODAS.IS",
    "EKGYO": "EKGYO.IS",
    "TTKOM": "TTKOM.IS",
    "ARCLK": "ARCLK.IS",
    "AEFES": "AEFES.IS",
}


def _fx_pair_alias(value: str) -> str | None:
    if len(value) == 6 and value.isalpha() and value[:3] in _FX_CURRENCIES and value[3:] in _FX_CURRENCIES:
        return f"{value}=X"
    return None


def clean_symbol(symbol: str) -> str:
    raw = resolve_crypto_symbol_alias(symbol, allow_network=False) or str(symbol or "").strip().upper()
    commodity = _DESK_COMMODITY_ALIASES.get(raw)
    if commodity:
        return commodity
    bist = _BIST_ALIASES.get(raw)
    if bist:
        return bist
    return _fx_pair_alias(raw) or raw


def is_crypto_symbol(symbol: str) -> bool:
    return _is_crypto_symbol(clean_symbol(symbol))


def fetch_crypto_quote_sync(symbol: str) -> dict[str, Any]:
    attempts: list[str] = []
    for provider in (
        _fetch_binance_quote,
        _fetch_binance_futures_quote,
        _fetch_cryptocompare_quote,
        _fetch_coingecko_quote,
    ):
        try:
            snapshot = provider(symbol)
            if snapshot.get("last") is not None:
                return snapshot
        except Exception as exc:  # noqa: BLE001
            attempts.append(f"{provider.__name__}: {str(exc) or type(exc).__name__}")
    raise QuoteFetchError("; ".join(attempts) or f"no crypto quote for {symbol}")


# Yahoo v7 quote endpoint session (crumb-gated but keyless): the v8 chart
# endpoint the primary leg uses carries no bid/ask, so equity rows showed
# empty BID/ASK everywhere (home watchlist + WATCH pane, owner 2026-09-16).
_YF_SESSION: requests.Session | None = None
_YF_CRUMB: str | None = None
_YF_CRUMB_AT = 0.0
_YF_FAILED_AT = 0.0
# Browser UA matters here: Yahoo answers the crumb dance with 429 for
# scripted UAs (probed 2026-09-16), the same reason the EQS refdata batch
# uses a Chrome UA.
_YF_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
)


def _yahoo_v7_session() -> tuple[requests.Session | None, str | None]:
    """One shared session + crumb (30 min TTL) for Yahoo's v7 quote API.

    A failed dance sets a 60 s cooldown so a throttled window cannot turn
    every quote call into a three-request burst.
    """
    global _YF_SESSION, _YF_CRUMB, _YF_CRUMB_AT, _YF_FAILED_AT
    now = time.time()
    if _YF_SESSION is not None and _YF_CRUMB and (now - _YF_CRUMB_AT) < 1800:
        return _YF_SESSION, _YF_CRUMB
    if _YF_FAILED_AT and (now - _YF_FAILED_AT) < 60:
        return None, None
    session = requests.Session()
    headers = {"User-Agent": _YF_UA, "Accept": "application/json,text/plain,*/*"}
    try:
        try:
            # Sets the anonymous consent cookie; a 404 here is normal.
            session.get("https://fc.yahoo.com/", headers=headers, timeout=5)
        except Exception:  # noqa: BLE001
            pass
        crumb = session.get(
            "https://query1.finance.yahoo.com/v1/test/getcrumb",
            headers=headers,
            timeout=5,
        ).text.strip()
    except Exception:  # noqa: BLE001 - enrichment is best-effort
        _YF_FAILED_AT = now
        return None, None
    if not crumb:
        _YF_FAILED_AT = now
        return None, None
    _YF_SESSION, _YF_CRUMB, _YF_CRUMB_AT = session, crumb, now
    return session, crumb


# v7 quote fields that complete a chart quote: bid/ask plus the session open,
# day high/low and the short name. Field names are the v7 quote response keys.
_YF_V7_FIELDS = "bid,ask,regularMarketOpen,regularMarketDayHigh,regularMarketDayLow,shortName"


def _fetch_yahoo_v7_bbo(symbol: str) -> dict[str, Any]:
    """Live bid/ask, session open/high/low and short name for one Yahoo symbol.

    Only fields the provider actually returned are present in the result; a
    missing field is never filled with zero. ``{}`` on any failure.
    """
    session, crumb = _yahoo_v7_session()
    if session is None or crumb is None:
        return {}
    provider_symbol = yahoo_symbol(symbol)
    try:
        response = session.get(
            "https://query1.finance.yahoo.com/v7/finance/quote",
            params={"symbols": provider_symbol, "crumb": crumb, "fields": _YF_V7_FIELDS},
            headers={"User-Agent": _YF_UA, "Accept": "application/json,text/plain,*/*"},
            timeout=4,
        )
        response.raise_for_status()
        payload = response.json() or {}
        result = ((payload.get("quoteResponse") or {}).get("result") or [None])[0] or {}
    except Exception:  # noqa: BLE001
        return {}
    out: dict[str, Any] = {}
    for key, field in (
        ("bid", "bid"),
        ("ask", "ask"),
        ("open", "regularMarketOpen"),
        ("high", "regularMarketDayHigh"),
        ("low", "regularMarketDayLow"),
    ):
        value = market_price(result.get(field))
        if value is not None:
            out[key] = value
    name = result.get("shortName")
    if isinstance(name, str) and name.strip():
        out["name"] = name.strip()
    return out


_YF_COMPLETING_KEYS = ("bid", "ask", "open", "high", "low", "name")


def fetch_equity_quote_sync(symbol: str) -> dict[str, Any]:
    attempts: list[str] = []
    for provider in (_fetch_yahoo_chart_quote, _fetch_stooq_quote, _fetch_yfinance_quote):
        try:
            snapshot = provider(symbol)
            if snapshot.get("last") is not None:
                if any(snapshot.get(k) is None for k in _YF_COMPLETING_KEYS):
                    bbo = _fetch_yahoo_v7_bbo(symbol)
                    for key, value in bbo.items():
                        if snapshot.get(key) is None:
                            snapshot[key] = value
                return snapshot
        except Exception as exc:  # noqa: BLE001
            attempts.append(f"{provider.__name__}: {str(exc) or type(exc).__name__}")
    raise QuoteFetchError("; ".join(attempts) or f"no equity quote for {symbol}")


def _fetch_binance_quote(symbol: str) -> dict[str, Any]:
    response = requests.get(
        "https://api.binance.com/api/v3/ticker/24hr",
        params={"symbol": clean_symbol(symbol)},
        headers={"User-Agent": "showMe/1.0"},
        timeout=2.5,
    )
    response.raise_for_status()
    payload = response.json() or {}
    last = number(payload.get("lastPrice"))
    prev = number(payload.get("openPrice"))
    return normalized_snapshot(
        symbol=symbol,
        asset_class="CRYPTO",
        last=last,
        previous_close=prev,
        change_pct=number(payload.get("priceChangePercent")),
        volume=number(payload.get("volume")),
        bid=number(payload.get("bidPrice")),
        ask=number(payload.get("askPrice")),
        # Binance's openPrice is the open of the rolling 24h window, not a session
        # open, so it is not offered as the Open column (the column stays a gap).
        open_price=None,
        high=number(payload.get("highPrice")),
        low=number(payload.get("lowPrice")),
        source="binance",
        provider_symbol=str(payload.get("symbol") or symbol).upper(),
        currency=split_crypto_symbol(symbol)[1],
        raw={
            "quote_volume": number(payload.get("quoteVolume")),
        },
    )


def _fetch_binance_futures_quote(symbol: str) -> dict[str, Any]:
    response = requests.get(
        "https://fapi.binance.com/fapi/v1/ticker/24hr",
        params={"symbol": clean_symbol(symbol)},
        headers={"User-Agent": "showMe/1.0"},
        timeout=2.5,
    )
    response.raise_for_status()
    payload = response.json() or {}
    last = number(payload.get("lastPrice"))
    prev = number(payload.get("openPrice"))
    return normalized_snapshot(
        symbol=symbol,
        asset_class="CRYPTO",
        last=last,
        previous_close=prev,
        change_pct=number(payload.get("priceChangePercent")),
        volume=number(payload.get("volume")),
        bid=None,
        ask=None,
        source="binance_futures",
        provider_symbol=str(payload.get("symbol") or symbol).upper(),
        currency=split_crypto_symbol(symbol)[1],
        raw={
            "high": number(payload.get("highPrice")),
            "low": number(payload.get("lowPrice")),
            "quote_volume": number(payload.get("quoteVolume")),
            "venue": "usdm_futures",
        },
    )


def _fetch_cryptocompare_quote(
    symbol: str,
    *,
    allow_currency_remap: bool = False,
) -> dict[str, Any]:
    """Fetch a CryptoCompare quote.

    Per FUNC-01 P0: do NOT silently remap a USDT quote to USD — they are
    different markets and USDT depegs. CryptoCompare exposes USDT pairs
    directly via ``tsym=USDT`` for major bases. If it returns no result
    for the asked tsym we raise so the orchestrator rotates to the next
    provider instead of secretly serving USD pricing under a USDT label.

    ``allow_currency_remap`` is an explicit opt-in for legacy callers that
    deliberately want the old USDT→USD swap (none today).
    """
    base, quote = split_crypto_symbol(symbol)
    quote_cc = "USD" if (allow_currency_remap and quote == "USDT") else quote
    response = requests.get(
        "https://min-api.cryptocompare.com/data/pricemultifull",
        params={"fsyms": base, "tsyms": quote_cc},
        headers={"User-Agent": "showMe/1.0"},
        timeout=2.5,
    )
    response.raise_for_status()
    payload = response.json() or {}
    raw = (((payload.get("RAW") or {}).get(base) or {}).get(quote_cc) or {})
    if not raw:
        if quote == "USDT" and not allow_currency_remap:
            raise QuoteFetchError(
                "CryptoCompare has no USDT pair for this base"
            )
        raise QuoteFetchError(f"CryptoCompare returned no RAW quote for {symbol}")
    last = number(raw.get("PRICE"))
    prev = number(raw.get("OPEN24HOUR"))
    return normalized_snapshot(
        symbol=symbol,
        asset_class="CRYPTO",
        last=last,
        previous_close=prev,
        change_pct=percent_change(last, prev),
        volume=number(raw.get("VOLUME24HOUR")),
        bid=None,
        ask=None,
        source="cryptocompare",
        provider_symbol=f"{base}{quote_cc}",
        currency=quote_cc,
        raw={
            "high": number(raw.get("HIGH24HOUR")),
            "low": number(raw.get("LOW24HOUR")),
            "market_cap": number(raw.get("MKTCAP")),
        },
    )


def _fetch_coingecko_quote(symbol: str) -> dict[str, Any]:
    base, quote = split_crypto_symbol(symbol)
    coin_id = COINGECKO_IDS.get(base, base.lower())
    vs = "usd" if quote == "USDT" else quote.lower()
    response = requests.get(
        "https://api.coingecko.com/api/v3/simple/price",
        params={
            "ids": coin_id,
            "vs_currencies": vs,
            "include_24hr_change": "true",
            "include_24hr_vol": "true",
            "include_market_cap": "true",
        },
        headers={"User-Agent": "showMe/1.0", "Accept": "application/json"},
        timeout=2.5,
    )
    response.raise_for_status()
    payload = (response.json() or {}).get(coin_id) or {}
    last = number(payload.get(vs))
    return normalized_snapshot(
        symbol=symbol,
        asset_class="CRYPTO",
        last=last,
        previous_close=None,
        change_pct=number(payload.get(f"{vs}_24h_change")),
        volume=number(payload.get(f"{vs}_24h_vol")),
        bid=None,
        ask=None,
        source="coingecko",
        provider_symbol=coin_id,
        currency=vs.upper(),
        raw={"market_cap": number(payload.get(f"{vs}_market_cap"))},
    )


def _exchange_session_date(epoch_seconds: float, gmtoffset: float) -> Any:
    """Calendar date of an epoch in the exchange's local time (gmtoffset in seconds)."""
    return datetime.fromtimestamp(epoch_seconds + gmtoffset, tz=timezone.utc).date()


def _prior_session_close(
    meta: dict[str, Any],
    timestamps: list[float | None],
    closes: list[float | None],
) -> float | None:
    """Close of the most recent daily bar before the session of the current price.

    Uses the bar timestamps against ``currentTradingPeriod.regular.start`` when
    Yahoo publishes it, so today's bar (or a still-forming one) is never taken as
    the baseline. Without that boundary the session is the calendar date (exchange
    local) of the price's own ``regularMarketTime``, and the baseline is the last
    non-null close from an earlier date. A null close for today is skipped, so the
    baseline is never pushed back to a bar two sessions earlier. When neither the
    boundary nor the price time is published the prior session cannot be
    established, so None is returned rather than a guessed bar.
    """
    if len(timestamps) != len(closes):
        return None
    trading = meta.get("currentTradingPeriod") or {}
    regular = trading.get("regular") if isinstance(trading, dict) else None
    regular_start = number(regular.get("start")) if isinstance(regular, dict) else None
    if regular_start is not None:
        prior = [
            close
            for ts, close in zip(timestamps, closes)
            if ts is not None and close is not None and ts < regular_start
        ]
        if prior:
            return prior[-1]
    market_time = number(meta.get("regularMarketTime"))
    gmtoffset = number(meta.get("gmtoffset"))
    if market_time is None or gmtoffset is None:
        return None
    price_session = _exchange_session_date(market_time, gmtoffset)
    prior = [
        close
        for ts, close in zip(timestamps, closes)
        if ts is not None and close is not None
        and _exchange_session_date(ts, gmtoffset) < price_session
    ]
    return prior[-1] if prior else None


def _chart_session_open(
    meta: dict[str, Any],
    result: dict[str, Any],
    timestamps: list[float | None],
) -> float | None:
    """Regular-session open of the current price's session.

    The v8 chart meta carries ``regularMarketOpen`` only on some responses (a
    recorded 1d response in ``tests/fixtures/yahoo`` does not). When it is absent
    the open is the daily bar's ``open`` for the current session, identified by
    the bar timestamp at or after ``currentTradingPeriod.regular.start``. A bar
    from an earlier session is never used, and None is returned when the session
    bar cannot be identified, so the value is never guessed or zero-filled.
    """
    direct = number(meta.get("regularMarketOpen"))
    if direct is not None:
        return direct
    trading = meta.get("currentTradingPeriod") or {}
    regular = trading.get("regular") if isinstance(trading, dict) else None
    regular_start = number(regular.get("start")) if isinstance(regular, dict) else None
    if regular_start is None:
        return None
    quote = (((result.get("indicators") or {}).get("quote") or [None])[0]) or {}
    opens = [number(v) for v in quote.get("open") or []]
    if len(opens) != len(timestamps):
        return None
    current = [
        open_value
        for ts, open_value in zip(timestamps, opens)
        if ts is not None and ts >= regular_start and open_value is not None
    ]
    return current[0] if current else None


def _fetch_yahoo_chart_quote(symbol: str) -> dict[str, Any]:
    provider_symbol = yahoo_symbol(symbol)
    response = requests.get(
        f"https://query1.finance.yahoo.com/v8/finance/chart/{provider_symbol}",
        params={"range": "5d", "interval": "1d", "includePrePost": "false"},
        headers={"User-Agent": "showMe/1.0", "Accept": "application/json"},
        timeout=2.5,
    )
    response.raise_for_status()
    payload = response.json() or {}
    result = (((payload.get("chart") or {}).get("result") or [None])[0]) or {}
    meta = result.get("meta") or {}
    quote = (((result.get("indicators") or {}).get("quote") or [None])[0]) or {}
    closes = [number(v) for v in quote.get("close") or []]
    volumes = [number(v) for v in quote.get("volume") or []]
    timestamps = [number(v) for v in result.get("timestamp") or []]
    last_close = last_non_null(closes)
    last = number(meta.get("regularMarketPrice")) or last_close
    # MAP#1: the request is range=5d, so meta.chartPreviousClose is the close before the
    # 5-day window, not the prior session. The prior-session close is the last daily bar
    # before the current session (see _prior_session_close); it is never read from
    # chartPreviousClose, and is None when it cannot be established.
    prev = _prior_session_close(meta, timestamps, closes)
    # CSRC#1: records whether the baseline is the established prior session. When it is not,
    # the previousClose fallback below may be a multi-session baseline (documented as the close
    # before the 5-day window); a caller that labels a 1D change must check this flag.
    prior_session_established = prev is not None
    if prev is None:
        # Only when the bars cannot establish the session, the provider's explicit
        # previousClose (a prior-session field) is used. chartPreviousClose is never used:
        # on range=5d it is the close before the window.
        prev = number(meta.get("previousClose"))
    volume = number(meta.get("regularMarketVolume")) or last_non_null(volumes)
    snapshot = normalized_snapshot(
        symbol=symbol,
        asset_class="EQUITY",
        last=last,
        previous_close=prev,
        change_pct=percent_change(last, prev),
        volume=volume,
        bid=number(meta.get("bid")),
        ask=number(meta.get("ask")),
        open_price=_chart_session_open(meta, result, timestamps),
        high=number(meta.get("regularMarketDayHigh")),
        low=number(meta.get("regularMarketDayLow")),
        name=_clean_name(meta.get("shortName")),
        source="yahoo_chart",
        provider_symbol=provider_symbol,
        currency=meta.get("currency"),
        raw={
            "exchange": meta.get("exchangeName") or meta.get("fullExchangeName"),
            "regular_market_time": meta.get("regularMarketTime"),
            "timezone": meta.get("timezone"),
            "prior_session_established": prior_session_established,
        },
    )
    # ASOF-3: as_of is the provider's observation time of the last price. It is never the
    # retrieval clock (fetched_at); it stays None when the provider published no time.
    observed = number(meta.get("regularMarketTime"))
    snapshot["as_of"] = (
        datetime.fromtimestamp(observed, timezone.utc).isoformat()
        if observed is not None and observed > 0
        else None
    )
    return snapshot


def _fetch_stooq_quote(symbol: str) -> dict[str, Any]:
    provider_symbol = stooq_symbol(symbol)
    response = requests.get(
        "https://stooq.com/q/l/",
        params={"s": provider_symbol, "f": "sd2t2ohlcv", "h": "", "e": "csv"},
        headers={"User-Agent": "showMe/1.0"},
        timeout=2.5,
    )
    response.raise_for_status()
    rows = list(csv.DictReader(StringIO(response.text)))
    if not rows:
        raise QuoteFetchError(f"Stooq returned no row for {symbol}")
    row = rows[0]
    last = number(row.get("Close"))
    return normalized_snapshot(
        symbol=symbol,
        asset_class="EQUITY",
        last=last,
        previous_close=None,
        change_pct=None,
        volume=number(row.get("Volume")),
        bid=None,
        ask=None,
        source="stooq",
        provider_symbol=provider_symbol,
        currency=None,
        raw={"date": row.get("Date"), "time": row.get("Time")},
    )


def _fetch_yfinance_quote(symbol: str) -> dict[str, Any]:
    import yfinance as yf

    provider_symbol = yahoo_symbol(symbol)
    ticker = yf.Ticker(provider_symbol)
    info = getattr(ticker, "fast_info", {}) or {}
    get = info.get if hasattr(info, "get") else lambda _k, _default=None: None
    last = number(get("last_price"))
    prev = number(get("previous_close"))
    return normalized_snapshot(
        symbol=symbol,
        asset_class="EQUITY",
        last=last,
        previous_close=prev,
        change_pct=percent_change(last, prev),
        volume=number(get("last_volume")),
        bid=number(get("bid")),
        ask=number(get("ask")),
        open_price=number(get("open")),
        high=number(get("day_high")),
        low=number(get("day_low")),
        source="yfinance_fast_info",
        provider_symbol=provider_symbol,
        currency=get("currency"),
        raw={},
    )


def yahoo_symbol(symbol: str) -> str:
    return clean_symbol(symbol).replace("/", "-")


def stooq_symbol(symbol: str) -> str:
    value = clean_symbol(symbol).replace("/", ".").lower()
    if "." not in value:
        return f"{value}.us"
    return value


def normalized_snapshot(
    *,
    symbol: str,
    asset_class: str,
    last: float | None,
    previous_close: float | None,
    change_pct: float | None,
    volume: float | None,
    bid: float | None,
    ask: float | None,
    source: str,
    provider_symbol: str,
    currency: Any,
    raw: dict[str, Any],
    open_price: float | None = None,
    high: float | None = None,
    low: float | None = None,
    name: str | None = None,
) -> dict[str, Any]:
    if last is None:
        raise QuoteFetchError(f"{source} returned no last price for {symbol}")
    if change_pct is None:
        change_pct = percent_change(last, previous_close)
    fetched_at = datetime.now(timezone.utc).isoformat()
    return {
        "symbol": clean_symbol(symbol),
        "asset_class": asset_class,
        "last": last,
        "price": last,
        "previous_close": previous_close,
        "previousClose": previous_close,
        "change_pct": change_pct,
        "regularMarketChangePercent": change_pct,
        "volume": volume,
        "bid": market_price(bid),
        "ask": market_price(ask),
        "open": market_price(open_price),
        "high": market_price(high),
        "low": market_price(low),
        "name": name,
        "source": source,
        "provider_symbol": provider_symbol,
        "currency": currency,
        "fetched_at": fetched_at,
        "raw": raw,
    }


def _clean_name(value: Any) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def market_price(value: Any) -> float | None:
    """A quoted price (bid, ask, open, high, low): a positive number, else None.

    Providers report 0 for a bid, ask or day range that does not exist (outside
    a session, or on an index). That zero is a placeholder, not a price, so it is
    a gap here and never shown as market data.
    """
    out = number(value)
    return out if out is not None and out > 0 else None


def number(value: Any) -> float | None:
    if value in (None, "", "N/A"):
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if out == out else None


def last_non_null(values: list[float | None]) -> float | None:
    for value in reversed(values):
        if value is not None:
            return value
    return None


def previous_non_null(values: list[float | None]) -> float | None:
    seen_last = False
    for value in reversed(values):
        if value is None:
            continue
        if not seen_last:
            seen_last = True
            continue
        return value
    return None


def percent_change(last: float | None, previous: float | None) -> float | None:
    if last is None or previous in (None, 0):
        return None
    return (last / previous - 1.0) * 100.0


__all__ = [
    "QuoteFetchError",
    "clean_symbol",
    "fallback_quote_snapshot",
    "fetch_quote_snapshot",
    "is_crypto_symbol",
    "quote_cache_clear",
    "quote_cache_freshness_ms",
    "quote_cache_get",
    "quote_cache_get_entry",
    "quote_cache_set",
    "split_crypto_symbol",
]
