"""Normalized, additive MAP views; the no-view MAP/SECT APIs stay compatible.

Country tiles are equal-area ETF return proxies. Security capitalization is
provider data with its original currency, never a price-movement substitute.
All provider work is batched/cached and bounded by a screen deadline.
"""

from __future__ import annotations

import asyncio
import math
import time
from datetime import datetime, timezone
from typing import Any

from showme.engine.core.base_function import FunctionDeps, FunctionResult
from showme.engine.data_sources.crypto.coingecko_adapter import CoinGeckoAdapter
from showme.engine.functions.screen import icx
from showme.quotes import fetch_quote_snapshot

_COUNTRY_NAMES = {
    "US": "United States", "CA": "Canada", "MX": "Mexico", "BR": "Brazil",
    "AR": "Argentina", "CL": "Chile", "CO": "Colombia", "PE": "Peru",
    "GB": "United Kingdom", "DE": "Germany", "FR": "France", "IT": "Italy",
    "ES": "Spain", "NL": "Netherlands", "BE": "Belgium", "AT": "Austria",
    "CH": "Switzerland", "SE": "Sweden", "NO": "Norway", "DK": "Denmark",
    "FI": "Finland", "IE": "Ireland", "PL": "Poland", "GR": "Greece",
    "TR": "Türkiye", "ZA": "South Africa", "SA": "Saudi Arabia", "QA": "Qatar",
    "AE": "United Arab Emirates", "IL": "Israel", "IN": "India", "CN": "China",
    "HK": "Hong Kong", "KR": "South Korea", "TW": "Taiwan", "JP": "Japan",
    "ID": "Indonesia", "TH": "Thailand", "PH": "Philippines", "SG": "Singapore",
    "MY": "Malaysia", "AU": "Australia", "NZ": "New Zealand", "EG": "Egypt",
    "EU": "Euro area", "CRYPTO": "Crypto",
}
_DEFAULT_INDEX = {"US": "SPX", "DE": "DAX", "FR": "CAC", "GB": "FTSE", "TR": "BIST", "EU": "STOXX"}
_INDEX_MARKET = {**{code: market for market, code in _DEFAULT_INDEX.items()}, "NDX": "US", "DJIA": "US"}
_INDEX_SYMBOL = {
    "SPX": "^GSPC", "NDX": "^NDX", "DJIA": "^DJI", "DAX": "^GDAXI",
    "CAC": "^FCHI", "FTSE": "^FTSE", "BIST": "XU100.IS", "STOXX": "^STOXX50E",
}
_INDEX_COUNTRY = {
    "^GSPC": "US", "^DJI": "US", "^IXIC": "US", "^RUT": "US",
    "^GSPTSE": "CA", "^BVSP": "BR", "^MXX": "MX", "^FTSE": "GB",
    "^GDAXI": "DE", "^FCHI": "FR", "^STOXX50E": "EU", "^IBEX": "ES",
    "^AEX": "NL", "^SSMI": "CH", "FTSEMIB.MI": "IT", "^OMX": "SE",
    "WIG20.WA": "PL", "^BFX": "BE", "OBX.OL": "NO", "^N225": "JP",
    "^HSI": "HK", "^KS11": "KR", "^TWII": "TW", "^BSESN": "IN",
    "^NSEI": "IN", "^AXJO": "AU", "000001.SS": "CN", "399001.SZ": "CN",
    "^STI": "SG", "^KLSE": "MY", "^JKSE": "ID", "^SET": "TH",
    "PSEI.PS": "PH", "^NZ50": "NZ", "XU100.IS": "TR", "^TA125.TA": "IL",
    "^J203.JO": "ZA", "^CASE30": "EG", "^NDX": "US",
}
_VIEWS = {"world", "equities", "crypto", "sectors", "indices", "history"}
_QUOTE_CACHE: dict[tuple[int, tuple[str, ...]], tuple[float, Any, dict[str, Any]]] = {}
_PUBLIC_COINGECKO: CoinGeckoAdapter | None = None


def _number(value: Any, *, positive: bool = False, nonnegative: bool = False) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    if not math.isfinite(number) or (positive and number <= 0) or (nonnegative and number < 0):
        return None
    return number


def _bounded(value: Any, default: float, minimum: float, maximum: float) -> float:
    number = _number(value)
    return max(minimum, min(number if number is not None else default, maximum))


def _truthy(value: Any) -> bool:
    return value is True or str(value or "").lower().strip() in {"1", "true", "yes", "on"}


def _as_of(value: Any) -> str | None:
    if isinstance(value, datetime):
        return value.isoformat()
    number = _number(value, positive=True)
    if number is not None:
        try:
            return datetime.fromtimestamp(number / 1000 if number > 1e12 else number, timezone.utc).isoformat()
        except (ValueError, OverflowError, OSError):
            return None
    return str(value).strip() if isinstance(value, str) and value.strip() else None


def _row(symbol: str, name: str, country: str, period: str = "1D", **extra: Any) -> dict[str, Any]:
    return {
        "id": symbol, "symbol": symbol, "name": name, "country": country,
        "last": None, "change_pct": None, "change_pct_period": period,
        "quote_type": "unavailable", "market_cap": None, "market_cap_currency": None,
        "currency": None, "volume": None, "dollar_volume": None, "as_of": None,
        "source": "showme_reference", **extra,
    }


def _normalize_quote(raw: dict[str, Any], *, source: str = "yfinance") -> dict[str, Any]:
    def first(*keys: str) -> Any:
        return next((raw[key] for key in keys if raw.get(key) is not None), None)

    if raw.get("source") == "showme_quote_template" or raw.get("quote_type") == "model":
        return {}
    last = _number(first("regularMarketPrice", "last", "price"), positive=True)
    prev = _number(first("regularMarketPreviousClose", "previous_close", "previousClose", "prev_close"), positive=True)
    change = _number(first("regularMarketChangePercent", "change_pct")) if last is not None else None
    if last is not None and prev is not None:
        change = _number((last / prev - 1) * 100)
    cap = _number(first("marketCap", "market_cap"), positive=True)
    currency = first("currency", "quote_currency")
    currency = str(currency) if currency else None
    # London equities can quote prices in pence while Yahoo reports marketCap
    # in pounds. Preserve price/turnover units; only the absent cap-currency
    # fallback uses the major currency. An explicit provider cap currency wins.
    cap_currency = first("marketCapCurrency", "market_cap_currency") or {"GBp": "GBP", "GBX": "GBP"}.get(currency, currency)
    volume = _number(first("regularMarketVolume", "volume"), nonnegative=True)
    turnover = _number(first("dollar_volume"), nonnegative=True)
    if turnover is None and last is not None and volume is not None:
        turnover = _number(last * volume, nonnegative=True)
    return {
        "last": last, "change_pct": change, "market_cap": cap,
        "market_cap_currency": str(cap_currency) if cap_currency and cap is not None else None,
        "currency": currency, "volume": volume, "dollar_volume": turnover,
        "dollar_volume_currency": currency,
        "as_of": _as_of(first("regularMarketTime", "as_of", "quote_time", "timestamp")),
        "source": str(raw.get("source") or source),
        "quote_type": "live" if last is not None else "unavailable",
    }


async def _collect_quotes(symbols: list[str], provider: Any, budget: float, timeout: float) -> dict[str, dict[str, Any]]:
    """Use the adapter batch directly so marketCap/currency are not stripped.

    Snapshot fallback only fills unavailable prices and retains any genuine cap
    already returned by the batch. Cancellation drains every fan-out task.
    """
    if not symbols:
        return {}
    key = (id(provider), tuple(symbols))
    cached = _QUOTE_CACHE.get(key)
    if cached and cached[1] is provider and time.monotonic() - cached[0] < (30 if cached[2] else 5):
        return {symbol: dict(row) for symbol, row in cached[2].items()}
    deadline = asyncio.get_running_loop().time() + budget
    out: dict[str, dict[str, Any]] = {}
    batch = getattr(provider, "fetch_refdata_batch", None)
    if callable(batch):
        try:
            batch_budget = min(timeout, budget * 0.6)
            payload = await asyncio.wait_for(batch(symbols, timeout=batch_budget), timeout=batch_budget)
            for symbol, raw in payload.items() if isinstance(payload, dict) else ():
                if isinstance(raw, dict) and str(symbol).upper() in symbols:
                    out[str(symbol).upper()] = _normalize_quote(raw)
        except Exception:  # noqa: BLE001 — bounded keyless fallback below
            pass
    missing = [symbol for symbol in symbols if out.get(symbol, {}).get("last") is None]
    semaphore = asyncio.Semaphore(8)

    async def one(symbol: str) -> tuple[str, dict[str, Any]]:
        try:
            async with semaphore:
                remaining = deadline - asyncio.get_running_loop().time()
                if remaining <= 0:
                    return symbol, {}
                raw = await asyncio.wait_for(fetch_quote_snapshot(symbol), min(timeout, remaining))
            return symbol, _normalize_quote(raw, source="showme_quotes") if isinstance(raw, dict) else {}
        except Exception:  # noqa: BLE001 — unavailable rows retain identity
            return symbol, {}

    tasks = [asyncio.create_task(one(symbol)) for symbol in missing]
    try:
        if tasks:
            done, _ = await asyncio.wait(tasks, timeout=max(0, deadline - asyncio.get_running_loop().time()))
            for task in done:
                symbol, quote = task.result()
                if quote:
                    old = out.get(symbol, {})
                    # Keyless snapshots have no capitalization. Do not erase
                    # batch fundamentals with their missing values.
                    out[symbol] = {**old, **{k: v for k, v in quote.items() if v is not None}}
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
    if len(_QUOTE_CACHE) >= 32:
        _QUOTE_CACHE.pop(next(iter(_QUOTE_CACHE)))
    _QUOTE_CACHE[key] = (time.monotonic(), provider, out)
    return out


def _markets(etfs: dict[str, str]) -> list[dict[str, Any]]:
    return [
        {"code": code, "name": _COUNTRY_NAMES.get(code, code),
         **({"etf": etf} if etf else {}),
         **({"index": _DEFAULT_INDEX[code]} if code in _DEFAULT_INDEX else {}),
         "has_equities": code in _DEFAULT_INDEX}
        for code, etf in {**etfs, "EU": None, "CRYPTO": None}.items()
    ]


def _observation_range(rows: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Describe quoted rows' actual observations, never envelope fetch time."""
    observations: list[datetime] = []
    for row in rows:
        if row.get("last") is None and row.get("change_pct") is None:
            continue
        raw = row.get("as_of")
        if not isinstance(raw, str):
            continue
        try:
            observed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
            if observed.tzinfo is None or observed.utcoffset() is None:
                continue
            observations.append(observed.astimezone(timezone.utc))
        except (ValueError, OverflowError):
            continue
    if not observations:
        return None
    return {"oldest": min(observations).isoformat(), "newest": max(observations).isoformat(),
            "observed_rows": len(observations)}


def _payload(view: str, market: str, period: str, rows: list[dict[str, Any]], markets: list[dict[str, Any]],
             *, live: bool, expected: int | None = None, complete: bool = True,
             size_metric: str = "equal", warnings: list[str] | None = None, **extra: Any) -> FunctionResult:
    quoted = sum(row.get("last") is not None or row.get("change_pct") is not None for row in rows)
    capitalized = sum(row.get("market_cap") is not None for row in rows)
    warnings = list(warnings or [])
    missing_quotes = [row["symbol"] for row in rows if row.get("last") is None and row.get("change_pct") is None]
    if live and missing_quotes:
        warnings.append(f"{len(missing_quotes)} of {len(rows)} market-map rows have no usable quote: {', '.join(missing_quotes[:10])}.")
    status = "model" if not live else "provider_unavailable" if not quoted else "ok" if complete and quoted == len(rows) else "partial"
    # Public Yahoo/CG snapshots do not promise exchange realtime. A partial
    # roster/quote set is degraded coverage, not a complete provider outage.
    data_mode = "modeled" if not live else "delayed_reference" if quoted else "provider_unavailable"
    observations = _observation_range(rows) if live else None
    as_of = observations["newest"] if observations else None
    data = {
        "status": status, "view": view, "market": market, "period": period,
        "change_pct_period": "mixed" if view == "world" else "24h" if view == "crypto" else period,
        "rows": rows, "markets": markets,
        "coverage": {"listed": len(rows), "expected": expected if expected is not None else len(rows),
                     "quoted": quoted, "capitalized": capitalized, "complete": complete},
        "size_metric": size_metric, "warnings": warnings, **extra,
        "data_mode": data_mode, "as_of": as_of,
        "indices": [{"code": code, "market": country, "name": code, "symbol": _INDEX_SYMBOL[code]}
                    for code, country in _INDEX_MARKET.items()],
    }
    if not live:
        data.setdefault("reason", "Reference roster only; model mode carries no prices, returns or capitalization.")
    elif not quoted:
        data.setdefault("reason", "No usable provider quotes were available within the market-map deadline.")
    return FunctionResult(code="MAP", instrument=None, data=data,
                          sources=sorted({row["source"] for row in rows}) or ["showme_reference"],
                          warnings=warnings, metadata={"degraded": status in {"partial", "provider_unavailable"},
                                                       "data_mode": data_mode, "as_of": as_of,
                                                       "observation_range": observations,
                                                       "provider_errors": [f"Quotes unavailable: {', '.join(missing_quotes)}"] if live and missing_quotes else []})


async def _crypto(deps: FunctionDeps, budget: float, live: bool) -> tuple[list[dict[str, Any]], str, list[str]]:
    if not live:
        return [], "equal", []
    global _PUBLIC_COINGECKO
    provider = deps.coingecko
    if not callable(getattr(provider, "markets", None)):
        if _PUBLIC_COINGECKO is None:
            _PUBLIC_COINGECKO = CoinGeckoAdapter()
        provider = _PUBLIC_COINGECKO
    deadline = asyncio.get_running_loop().time() + budget
    try:
        # The adapter owns the HTTP timeout and must catch it/write its
        # negative cache before the enclosing screen guard can cancel it.
        # Keep cleanup slack even for the minimum 100ms screen budget, plus
        # a separate quarter of the budget for the Binance fallback.
        outer_timeout = min(4.25, budget * 0.75)
        timeout = outer_timeout - min(0.25, outer_timeout / 3)
        raw_rows = await asyncio.wait_for(provider.markets(limit=100, timeout=timeout), outer_timeout)
    except Exception:  # noqa: BLE001 — use volume-only exchange fallback
        raw_rows = []
    rows: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in raw_rows if isinstance(raw_rows, list) else []:
        if not isinstance(raw, dict) or not raw.get("id") or not raw.get("symbol"):
            continue
        coin_id = str(raw["id"])
        if coin_id in seen:
            continue
        seen.add(coin_id)
        last = _number(raw.get("current_price"), positive=True)
        cap = _number(raw.get("market_cap"), positive=True)
        turnover = _number(raw.get("total_volume"), nonnegative=True)
        rows.append(_row(str(raw["symbol"]).upper(), str(raw.get("name") or raw["symbol"]), "CRYPTO", "24h",
                         id=coin_id, last=last,
                         change_pct=_number(raw.get("price_change_percentage_24h")) if last is not None else None,
                         market_cap=cap, market_cap_currency="USD" if cap is not None else None,
                         currency="USD", dollar_volume=turnover, dollar_volume_currency="USD",
                         source="coingecko", as_of=_as_of(raw.get("last_updated")),
                         quote_type="live" if last is not None else "unavailable"))
    if any(row["last"] is not None for row in rows):
        warnings = ["Top 100 CoinGecko coins by reported USD market capitalization, including stablecoins; rolling 24h returns."]
        if not any(row["market_cap"] is not None for row in rows):
            warnings.append("CoinGecko capitalization is missing; equal area is available.")
        return rows, "market_cap" if any(row["market_cap"] is not None for row in rows) else "equal", warnings
    try:
        from showme.engine.functions.screen._funcs import _binance_top_crypto_rows

        remaining = max(0.01, deadline - asyncio.get_running_loop().time())
        fallback = await asyncio.wait_for(_binance_top_crypto_rows(limit=100), remaining)
    except Exception:  # noqa: BLE001
        fallback = []
    rows = []
    for raw in fallback:
        if not isinstance(raw, dict) or not raw.get("symbol"):
            continue
        quote = _normalize_quote(raw, source="binance")
        quote.update(market_cap=None, market_cap_currency=None, currency="USDT", dollar_volume_currency="USDT")
        rows.append(_row(str(raw["symbol"]), str(raw.get("name") or raw["symbol"]), "CRYPTO", "24h", **quote))
    return rows, "dollar_volume", ["CoinGecko unavailable. Binance USDT pairs are sized by rolling 24h quote volume; no market caps are supplied."]


def _crypto_peer(rows: list[dict[str, Any]], metric: str, live: bool) -> dict[str, Any]:
    peer = _row("CRYPTO", "Crypto basket", "CRYPTO", "24h", id="CRYPTO", drilldown="CRYPTO")
    weighted = [row for row in rows if row["market_cap"] is not None and row["change_pct"] is not None]
    if metric == "market_cap" and weighted:
        # Normalize first so very large finite caps cannot overflow the sum.
        largest = max(row["market_cap"] for row in weighted)
        total = sum(row["market_cap"] / largest for row in weighted)
        change = sum((row["market_cap"] / largest / total) * row["change_pct"] for row in weighted)
        peer.update(change_pct=_number(change), quote_type="live", source="coingecko",
                    proxy=f"Cap-weighted top-{len(weighted)} coin basket, rolling 24h",
                    basket_coverage={"listed": len(rows), "weighted": len(weighted)},
                    basket_scope="CoinGecko top 100 by reported capitalization, including stablecoins",
                    basket_constituents=[{"id": row["id"], "market_cap": row["market_cap"]} for row in weighted],
                    as_of=min((row["as_of"] for row in weighted if row["as_of"]), default=None))
    elif rows:
        bitcoin = next((row for row in rows if row["symbol"] in {"BTC", "BTCUSDT", "BTC-USD"}), None)
        if bitcoin:
            peer.update(change_pct=bitcoin["change_pct"], quote_type=bitcoin["quote_type"],
                        source=bitcoin["source"], as_of=bitcoin["as_of"],
                        name="Crypto (Bitcoin proxy)", proxy="Bitcoin USDT rolling 24h return proxy")
    if not live:
        peer["quote_type"] = "model"
    return peer


def _security_sectors() -> dict[str, str]:
    # Lazy import avoids registration cycles through the screen function bundle.
    from showme.engine.functions.screen._funcs import _load_security_master

    sectors = {symbol: sector for sector, members in icx._SECTOR_CONSTITUENTS.items() for symbol, _, _ in members}
    for row in _load_security_master():
        if row.get("sector"):
            label = str(row["sector"])
            sectors[str(row.get("symbol") or "").upper()] = icx._MASTER_SECTOR_LABELS.get(label, label)
    return sectors


async def execute_market_map(deps: FunctionDeps, etfs: dict[str, str], **params: Any) -> FunctionResult:
    view = str(params.get("view") or "world").lower().strip()
    if view == "history":
        from showme.engine.functions.screen.market_map_history import execute_crypto_history

        return await execute_crypto_history(deps, **params)
    market = str(params.get("market") or ("WORLD" if view in {"world", "indices"} else "CRYPTO" if view == "crypto" else "US")).upper().strip()
    requested = str(params.get("period") or "1D").upper().strip()
    live = _truthy(params.get("live_screen")) if "live_screen" in params else _truthy(params.get("live", True))
    budget = _bounded(params.get("screen_timeout"), 9.0, 0.1, 12.0)
    timeout = _bounded(params.get("quote_timeout"), 3.0, 0.05, 6.0)
    markets = _markets(etfs)
    warnings: list[str] = []
    if view not in _VIEWS:
        return _payload(view, market, "1D", [], markets, live=live, complete=False,
                        status="input_required", reason=f"Unknown MAP view {view!r}. Choose {', '.join(sorted(_VIEWS))}.")

    if view == "crypto":
        rows, metric, warnings = await _crypto(deps, budget, live)
        if requested not in {"1D", "24H"}:
            warnings.append(f"Requested {requested}; crypto delivers rolling 24h returns.")
        return _payload(view, "CRYPTO", "24h", rows, markets, live=live, size_metric=metric,
                        expected=100, complete=len(rows) >= 100 and metric == "market_cap", warnings=warnings,
                        coverage_scope="Top 100 provider coins/pairs, not the full cryptocurrency universe",
                        requested_period=requested)

    if view == "sectors":
        from showme.engine.functions.screen.sect import SECTFunction, _SECTOR_ETFS

        if market != "US":
            return _payload(view, market, requested, [], markets, live=live, complete=False,
                            reason=f"Sector ETF proxies are available for US only; no {market} sector roster is bundled.")
        delivered = requested if requested in {"1D", "MTD", "QTD", "YTD"} else "1D"
        if delivered != requested:
            warnings.append(f"Requested {requested}; sector ETF view delivers {delivered}.")
        try:
            result = await asyncio.wait_for(SECTFunction(deps).execute(live=live, period=delivered,
                                               quote_timeout=min(timeout, budget * 0.4),
                                               history_timeout=min(timeout, budget * 0.4)), budget)
            sector_rows = result.data.get("rows", [])
            warnings.extend(result.warnings)
        except Exception:  # noqa: BLE001 — preserve every sector
            sector_rows = []
            warnings.append("Sector provider exceeded the screen deadline or was unavailable.")
        by_etf = {row.get("etf"): row for row in sector_rows}
        rows = []
        for sector, etf in _SECTOR_ETFS.items():
            raw = by_etf.get(etf, {})
            last = _number(raw.get("last"), positive=True)
            rows.append(_row(etf, sector, "US", delivered, sector=sector, etf=etf,
                             last=last, change_pct=_number(raw.get("change_pct")) if last is not None else None,
                             quote_type="model" if not live else "live" if last is not None else "unavailable",
                             source=str(raw.get("source") or "yfinance") if last is not None else "showme_sector_reference",
                             as_of=_as_of(raw.get("as_of")) if last is not None else None,
                             currency="USD" if last is not None else None))
        return _payload(view, market, delivered, rows, markets, live=live, warnings=warnings, requested_period=requested)

    if requested != "1D":
        warnings.append(f"Requested {requested}; {view} delivers previous-session 1D returns" + (" and crypto rolling 24h." if view == "world" else "."))

    if view == "equities":
        raw_index = params.get("index") or _DEFAULT_INDEX.get(market)
        index = icx._canonical_index(str(raw_index)) if raw_index else None
        if index is None or _INDEX_MARKET.get(index) != market:
            return _payload(view, market, "1D", [], markets, live=live, complete=False, warnings=warnings,
                            reason=f"No bundled equity roster for {market}" + (f" / {raw_index}." if raw_index else "."))
        members = icx._index_members(index)
        sectors = _security_sectors()
        quotes = await _collect_quotes([symbol for symbol, _ in members], deps.yfinance, budget, timeout) if live else {}
        rows = [_row(symbol, name, market, sector=sectors.get(symbol, "Other"),
                     **{"quote_type": "model" if not live else "unavailable", **quotes.get(symbol, {})})
                for symbol, name in members]
        expected = icx._INDEX_OFFICIAL_COUNT.get(index)
        complete = expected is not None and len(rows) >= expected
        if not complete:
            warnings.append(f"Curated partial roster: {len(rows)} of {expected or 'unknown'} {index} constituents are bundled.")
        currencies = sorted({row["market_cap_currency"] for row in rows if row["market_cap_currency"]})
        if len(currencies) > 1:
            warnings.append("Mixed capitalization currencies; market caps must not be aggregated across currencies.")
        if any(row["market_cap"] is not None and not row["market_cap_currency"] for row in rows):
            warnings.append("Some reported market caps have no currency; exclude them from aggregate sizing.")
        return _payload(view, market, "1D", rows, markets, live=live, expected=expected, complete=complete,
                        size_metric="market_cap" if any(row["market_cap"] is not None for row in rows) else "equal",
                        warnings=warnings, index=index, requested_period=requested)

    if view == "indices":
        from showme.engine.functions.screen._funcs import _WORLD_INDEX_META

        definitions = dict(_WORLD_INDEX_META)
        if params.get("index"):
            code = icx._canonical_index(str(params["index"]))
            symbol = _INDEX_SYMBOL.get(code or "")
            definitions = {symbol: {"name": str(code)}} if symbol else {}
        if market != "WORLD":
            definitions = {symbol: meta for symbol, meta in definitions.items() if _INDEX_COUNTRY.get(symbol) == market}
        quotes = await _collect_quotes(list(definitions), deps.yfinance, budget, timeout) if live else {}
        rows = [_row(symbol, str(meta["name"]), _INDEX_COUNTRY.get(symbol, ""),
                     **{"quote_type": "model" if not live else "unavailable", **quotes.get(symbol, {})})
                for symbol, meta in definitions.items()]
        # An index level has no market capitalization even if a quote provider
        # happens to return a field named marketCap.
        for row in rows:
            row.update(market_cap=None, market_cap_currency=None)
        return _payload(view, market, "1D", rows, markets, live=live, warnings=warnings,
                        complete=bool(rows), requested_period=requested)

    # World: fetch independent ETF and crypto providers concurrently. Each
    # branch owns its tasks and drains cancellation before returning.
    if live:
        tasks = [asyncio.create_task(_collect_quotes(list(etfs.values()), deps.yfinance, budget, timeout)),
                 asyncio.create_task(_crypto(deps, budget, live))]
        try:
            quotes, (coins, metric, crypto_warnings) = await asyncio.gather(*tasks)
            warnings.extend(crypto_warnings)
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
    else:
        quotes, coins, metric = {}, [], "equal"
    rows = []
    for country, etf in etfs.items():
        quote = dict(quotes.get(etf, {}))
        quote.update(market_cap=None, market_cap_currency=None)
        rows.append(_row(etf, _COUNTRY_NAMES.get(country, country), country, id=country,
                         etf=etf, drilldown=country, proxy="Country ETF previous-session return",
                         **{"quote_type": "model" if not live else "unavailable", **quote}))
    rows.append(_crypto_peer(coins, metric, live))
    warnings.append("Country ETF proxies have equal area. Crypto is a cap-weighted top-coin return basket proxy (or a labeled Bitcoin fallback), using rolling 24h returns.")
    return _payload(view, "WORLD", "1D", rows, markets, live=live, warnings=warnings,
                    requested_period=requested, change_pct_period="mixed")
