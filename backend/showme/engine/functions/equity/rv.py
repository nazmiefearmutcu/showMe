"""RV — Relative Valuation vs peer set."""

from __future__ import annotations

import asyncio
import statistics
import time
from typing import Any
from urllib.parse import quote


from datetime import datetime, timedelta, timezone

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.awareness import AwarenessUnavailable, get_awareness_client
from showme.engine.functions.equity._common import finite, reference_profile
from showme.engine.functions.equity.sentiment_composite import compose_sentiment, headline_row
from showme.engine.services.sentiment import scoring_tier
from showme.engine.functions.news.sosc import _base_symbol, _headline, _social_match

# Seconds allowed for the sentiment inputs; a slow source yields an unavailable block.
SENTIMENT_TIMEOUT_S = 8.0
MOMENTUM_LOOKBACK_BARS = 21
# The sentiment inputs (Awareness headlines, ApeWisdom ranks, 60-day closes) change over
# hours, not per RV run, so a successful read is reused for this long. Keyed by the provider
# instance and symbol (the key holds the instance itself, so a new client never sees
# another client's cached values and an id() can never be reused by mistake).
SENTIMENT_CACHE_TTL_S = 900.0
_AWARENESS_CACHE: dict[tuple[int, str], tuple[float, Any, Any]] = {}
_MOMENTUM_CACHE: dict[tuple[int, str], tuple[float, float]] = {}


SENTIMENT_CACHE_MAX_ENTRIES = 256


def _remember(store: dict[Any, Any], key: Any, value: Any) -> None:
    """Store ``value`` (whose first element is its monotonic stamp), bounding the store.

    Expired entries go first, then the oldest, so a long-running process that sees many
    symbols keeps the cache at most ``SENTIMENT_CACHE_MAX_ENTRIES`` long.
    """
    if key not in store and len(store) >= SENTIMENT_CACHE_MAX_ENTRIES:
        now = time.monotonic()
        for stale in [k for k, v in store.items() if now - v[0] > SENTIMENT_CACHE_TTL_S]:
            store.pop(stale, None)
        while len(store) >= SENTIMENT_CACHE_MAX_ENTRIES:
            store.pop(next(iter(store)), None)
    store[key] = value


def _fresh(store: dict[Any, Any], key: Any) -> Any:
    """The cached value under ``key`` when it is younger than the TTL, else None."""
    hit = store.get(key)
    if hit is None:
        return None
    if time.monotonic() - hit[0] > SENTIMENT_CACHE_TTL_S:
        store.pop(key, None)
        return None
    return hit


_METHODOLOGY = (
    "RV compares the target against a peer set from an explicit user list, Finnhub peers, "
    "or a labelled sector-reference peer map (see peer_source). Multiples are live yfinance "
    "fields when available; rank is computed within returned peers."
)

# yfinance info fields that carry a multiple or size. A refdata result with none of
# these is a failed or empty call (the adapter swallows info errors), not live data.
_MULTIPLE_KEYS = (
    "trailingPE", "forwardPE", "priceToBook", "priceToSalesTrailing12Months",
    "enterpriseToEbitda", "returnOnEquity", "returnOnAssets", "debtToEquity", "dividendYield",
)

_FIELD_DICTIONARY = {
    "pe": "Trailing price/earnings multiple.",
    "fwd_pe": "Forward price/earnings multiple.",
    "ev_ebitda": "Enterprise value / EBITDA.",
    "roe": "Return on equity as a fraction (0.25 = 25%).",
    "roa": "Return on assets as a fraction (0.05 = 5%).",
    "debt_equity": "Total debt / equity as a ratio (yfinance debtToEquity percent divided by 100).",
    "div_yield": "Dividend yield as a decimal fraction (0.0032 = 0.32%).",
    "rank_pe": "Ascending PE rank within peer set.",
    "percentile_pe": "Peer percentile for PE, lower is cheaper.",
    "peer_source": "Where the peer set came from: user_input, finnhub, or reference_sector_map.",
    "peer_count": "Number of peers (target excluded) that returned multiples. Under three draws a warning.",
    "peer_median": "Median of each metric across the peers (target excluded); P/E uses positive values only.",
    "peer_median_pe": "Peer median trailing P/E.",
    "pe_vs_peer_pct": "Target P/E premium (+) or discount (-) to the peer median P/E, in percent.",
    "own_pe": "Target trailing P/E (the issuer's own multiple), None when yfinance returned none.",
    "fcf_yield": "Free cash flow (TTM, yfinance freeCashflow) divided by market cap, as a decimal fraction. Negative when free cash flow is negative.",
    "pe_ttm": "Table alias of pe: trailing P/E.",
    "ps_ttm": "Table alias of ps: price/sales (trailing 12 months).",
    "dividend_yield": "Table alias of div_yield: decimal fraction.",
    "data_mode": "live_yfinance when multiples came back; provider_unavailable otherwise.",
}

# Ratio names offered by the seed's ``ratios`` input, mapped to the row key each
# is computed under. Every row also carries the seed name as a table alias.
_RATIO_ROW_KEYS = {
    "pe_ttm": "pe",
    "ev_ebitda": "ev_ebitda",
    "ps_ttm": "ps",
    "pb": "pb",
    "dividend_yield": "div_yield",
    "fcf_yield": "fcf_yield",
}
# Internal metric keys that a ratios filter removes from the rows.
_RATIO_INTERNAL_KEYS = ("pe", "fwd_pe", "ev_ebitda", "ps", "pb", "roe", "roa", "debt_equity", "div_yield", "fcf_yield")


@FunctionRegistry.register
class RVFunction(BaseFunction):
    code = "RV"
    name = "Relative Valuation"
    asset_classes = (AssetClass.EQUITY,)
    category = "equity"

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        if instrument is None:
            raise ValueError
        target = instrument.symbol
        peers, peer_source = await self._resolve_peers(target, params)
        by_symbol = await self._refdata_rows([target] + peers, params) if self.deps.yfinance else {}

        metadata: dict[str, Any] = {"peers": peers, "peer_source": peer_source}
        ranked = [by_symbol[s] for s in [target] + peers if s in by_symbol]
        reason: str | None = None
        warnings: list[str] = []
        # ``ratios`` restricts the table (and the peer medians) to a subset.
        # Unknown names are reported, never silently guessed.
        selected, unknown_ratios = _selected_ratios(params.get("ratios"))
        if unknown_ratios:
            warnings.append(
                "Unknown ratio(s) ignored: " + ", ".join(unknown_ratios)
                + ". Valid names: " + ", ".join(_RATIO_ROW_KEYS) + "."
            )
        peer_count: int | None = None
        peer_median: dict[str, float] = {}
        peer_median_pe: float | None = None
        pe_vs_peer_pct: float | None = None
        implied_price: dict[str, Any] | None = None
        if target in by_symbol and len(ranked) > 1:
            status = "ok"
            rows = _rank_rows(ranked, target)
            sources = _sources(peer_source, live=True)
            peer_rows = [r for r in rows if not r.get("is_target")]
            peer_count = len(peer_rows)
            peer_median = _peer_medians(peer_rows)
            peer_median_pe = peer_median.get("pe")
            target_pe = finite(by_symbol[target].get("pe"))
            if target_pe is not None and target_pe > 0 and peer_median_pe:
                pe_vs_peer_pct = (target_pe / peer_median_pe - 1.0) * 100.0
            implied_price = _implied_price_block(
                by_symbol[target], peer_median, [r["symbol"] for r in peer_rows],
                selected=selected,
            )
            if peer_count < 3:
                warnings.append(
                    f"Only {peer_count} peer(s) returned multiples; the peer median is "
                    "unreliable with fewer than three peers."
                )
        else:
            status = "provider_unavailable"
            if not self.deps.yfinance:
                reason = "The yfinance refdata adapter is not configured, so no peer multiples can be fetched."
            elif target not in by_symbol:
                reason = f"yfinance refdata returned no multiples for {target}; peer multiples are not shown without the target."
            else:
                reason = "yfinance refdata returned the target only; no peer multiples were available for the median."
            rows = _rank_rows(ranked, target) if target in by_symbol else []
            if not rows:
                rows = [{
                    "symbol": target,
                    "marketCap": None,
                    "pe": None,
                    "fwd_pe": None,
                    "pb": None,
                    "ps": None,
                    "ev_ebitda": None,
                    "roe": None,
                    "roa": None,
                    "debt_equity": None,
                    "div_yield": None,
                    "status": "provider_unavailable",
                    "source_mode": "provider_unavailable",
                }]
            # Failure semantics: the status is a provider failure. Only yfinance
            # is listed, and only when the target's own live multiples came back;
            # with no target row no source produced values, so none is listed.
            sources = ["yfinance"] if target in by_symbol else []
            metadata.update({
                "fallback": True,
                "data_mode": "provider_unavailable",
                "provider_errors": [reason],
            })
        own_row = by_symbol.get(target) or {}
        data: dict[str, Any] = {
            "status": status,
            "rows": [_table_row(row, selected) for row in rows],
            "peers": peers,
            "peer_source": peer_source,
            # Peer statistics exclude the target. They are None (not zero or a
            # guess) when no peer set could be priced.
            "peer_count": peer_count,
            "peer_median": _restrict_medians(peer_median, selected) or None,
            "peer_median_pe": peer_median_pe,
            "pe_vs_peer_pct": pe_vs_peer_pct,
            # Implied target price at each peer-median multiple. None when no
            # peer set could be priced; a multiple without its inputs is listed
            # under skipped with the reason, never estimated.
            "implied_price": implied_price,
            "own_pe": finite(own_row.get("pe")),
            "data_mode": "live_yfinance" if status == "ok" else "provider_unavailable",
            "ratios": sorted(selected) if selected is not None else None,
            "methodology": _METHODOLOGY,
            "field_dictionary": dict(_FIELD_DICTIONARY),
        }
        if status == "ok":
            data["sentiment"] = await self._sentiment_block(instrument, by_symbol.get(target) or {})
            if data["sentiment"]["headline_count"] > 0 and "awareness:sentiment" not in sources:
                sources = sources + ["awareness:sentiment"]
        else:
            data["sentiment"] = None
        if reason is not None:
            data["reason"] = reason
            data["next_actions"] = [
                "Retry when the yfinance refdata provider recovers.",
                "Pass an explicit peer list to compare against a different peer set.",
            ]
        return FunctionResult(
            code=self.code, instrument=instrument,
            data=data,
            sources=sources,
            warnings=warnings,
            metadata=metadata,
        )

    async def _sentiment_block(self, instrument: Instrument, analyst: dict[str, Any]) -> dict[str, Any]:
        """Per-ticker sentiment composite. Every input is fetched, or named as missing.

        Awareness supplies the scored headlines and the ApeWisdom row; yfinance
        supplies the daily closes for momentum. The analyst consensus comes from
        the target's refdata row. A failing source is reported in ``sources``
        and its component is left out, never filled.
        """
        symbol = _base_symbol(instrument.symbol)
        as_of = datetime.now(timezone.utc).isoformat()
        notes: list[str] = []
        news_block: dict[str, Any] = {}
        social_change: float | None = None
        headlines: list[dict[str, Any]] = []
        try:
            client = get_awareness_client()
            cache_key = (client, symbol)
            hit = _fresh(_AWARENESS_CACHE, cache_key)
            if hit is not None:
                _, entity, social = hit
            else:
                entity, social = await asyncio.wait_for(asyncio.gather(
                    client.get(f"/sentiment/entity/{quote(symbol, safe='.-')}", {"window": "7d", "bucket": "1h"}),
                    client.get("/sentiment/social"),
                    return_exceptions=True,
                ), timeout=SENTIMENT_TIMEOUT_S)
                # Only a fully successful read is cached; a failure is retried on the next run.
                if not isinstance(entity, Exception) and not isinstance(social, Exception):
                    _remember(_AWARENESS_CACHE, cache_key, (time.monotonic(), entity, social))
            if isinstance(entity, Exception):
                notes.append(f"Awareness headlines unavailable: {entity}")
            else:
                body = entity.data if isinstance(entity.data, dict) else {}
                headlines = [
                    _tiered_headline(h) for h in (body.get("headlines") or []) if isinstance(h, dict)
                ][:25]
                # A count the provider did not return is not zero: fall back to the
                # headlines actually received, so a missing field does not read as
                # "No scored headlines in the window".
                count_raw = finite(body.get("count"))
                news_block = {
                    "headline_count": int(count_raw) if count_raw is not None else len(headlines),
                    "mean": body.get("mean"),
                    "weighted_mean": body.get("weighted_mean"),
                }
                as_of = entity.generated_at or as_of
            if isinstance(social, Exception):
                notes.append(f"ApeWisdom social buzz unavailable: {social}")
            else:
                match = _social_match(social.data, symbol)
                social_change = finite(match.get("mention_change_pct")) if match else None
        except AwarenessUnavailable as exc:
            notes.append(f"Awareness unavailable: {exc.reason}")
        except Exception as exc:  # pragma: no cover - defensive; surfaced as a note
            notes.append(f"Awareness sentiment failed: {type(exc).__name__}")

        return_21d_pct: float | None = None
        momentum_key = (self.deps.yfinance, symbol)
        momentum_hit = _fresh(_MOMENTUM_CACHE, momentum_key) if self.deps.yfinance is not None else None
        if momentum_hit is not None:
            return_21d_pct = momentum_hit[1]
        elif self.deps.yfinance is not None:
            try:
                from showme.engine.core.base_data_source import DataKind, DataRequest

                bars = await asyncio.wait_for(self.deps.yfinance.fetch(DataRequest(
                    kind=DataKind.OHLCV,
                    instrument=instrument,
                    start=datetime.now(timezone.utc) - timedelta(days=60),
                    interval="1d",
                )), timeout=SENTIMENT_TIMEOUT_S)
                closes = [finite(v) for v in bars["close"].tolist()] if bars is not None and not bars.empty else []
                closes = [c for c in closes if c is not None]
                if len(closes) > MOMENTUM_LOOKBACK_BARS and closes[-1 - MOMENTUM_LOOKBACK_BARS] > 0:
                    return_21d_pct = (closes[-1] / closes[-1 - MOMENTUM_LOOKBACK_BARS] - 1.0) * 100.0
                    _remember(_MOMENTUM_CACHE, momentum_key, (time.monotonic(), return_21d_pct))
                else:
                    notes.append("Fewer than 22 daily closes returned; momentum left out")
            except Exception as exc:
                notes.append(f"Price history unavailable: {type(exc).__name__}")
        else:
            notes.append("No price adapter configured; momentum left out")

        composite = compose_sentiment(
            news_mean=news_block.get("mean"),
            news_weighted_mean=news_block.get("weighted_mean"),
            headline_count=news_block.get("headline_count"),
            headlines=headlines,
            return_21d_pct=return_21d_pct,
            recommendation_mean=analyst.get("recommendation_mean"),
            analyst_count=analyst.get("analyst_count"),
            mention_change_pct=social_change,
            as_of=as_of,
        )
        composite["headlines"] = [headline_row(h) for h in headlines[:10]]
        composite["notes"] = notes
        composite["return_21d_pct"] = None if return_21d_pct is None else round(return_21d_pct, 2)
        composite["analyst_count"] = finite(analyst.get("analyst_count"))
        return composite

    async def _resolve_peers(self, target: str, params: dict[str, Any]) -> tuple[list[str], str]:
        raw_peers = params.get("peers")
        peers: list[str] = (
            [str(p).strip().upper() for p in raw_peers if str(p).strip()]
            if isinstance(raw_peers, (list, tuple, set)) else []
        )
        source = "user_input" if peers else ""
        if not peers and self.deps.finnhub:
            try:
                fetched = await asyncio.wait_for(
                    self.deps.finnhub.peers(target),
                    timeout=float(params.get("finnhub_timeout", 8)),
                )
            except Exception:
                fetched = None
            if isinstance(fetched, (list, tuple)):
                peers = [str(p).strip().upper() for p in fetched if str(p).strip()]
                source = "finnhub" if peers else ""
        peers = list(dict.fromkeys(p for p in peers if p != target))[:8]
        if not peers:
            ref = [p for p in reference_profile(target).get("peers", []) if p != target][:6]
            if ref:
                peers = ref
                source = "reference_sector_map"
        return peers, (source or "none")

    async def _refdata_rows(self, symbols: list[str], params: dict[str, Any]) -> dict[str, dict[str, Any]]:
        """Rows for the symbols whose refdata actually carries multiples.

        A failed or empty refdata call is dropped rather than turned into an
        all-None row labelled live.
        """
        from showme.engine.core.base_data_source import DataKind, DataRequest
        from showme.engine.core.instrument import Instrument as I

        tasks = [asyncio.wait_for(
            self.deps.yfinance.fetch(DataRequest(
                kind=DataKind.REFDATA,
                instrument=I(symbol=s, asset_class=AssetClass.EQUITY, exchange="NASDAQ"),
            )),
            timeout=float(params.get("yfinance_timeout", 8)),
        ) for s in symbols]
        results = await asyncio.gather(*tasks, return_exceptions=True)
        out: dict[str, dict[str, Any]] = {}
        for sym, r in zip(symbols, results):
            if isinstance(r, Exception) or r is None:
                continue
            raw = (r.extras or {}).get("raw", {}) if hasattr(r, "extras") else {}
            if not isinstance(raw, dict):
                raw = {}
            market_cap = r.market_cap or raw.get("marketCap")
            if finite(market_cap) is None and all(finite(raw.get(k)) is None for k in _MULTIPLE_KEYS):
                continue
            div_yield, div_yield_status = _dividend_yield(raw.get("dividendYield"), raw)
            de_pct = finite(raw.get("debtToEquity"))
            # FCF yield: yfinance freeCashflow (the same info payload DCF reads
            # through this adapter) over market cap. Missing input means None.
            free_cash_flow = finite(raw.get("freeCashflow"))
            mcap = finite(market_cap)
            fcf_yield = (
                free_cash_flow / mcap
                if free_cash_flow is not None and mcap is not None and mcap > 0
                else None
            )
            out[sym] = {
                "symbol": sym,
                "marketCap": market_cap,
                "pe": raw.get("trailingPE"),
                "fwd_pe": raw.get("forwardPE"),
                "pb": raw.get("priceToBook"),
                "ps": raw.get("priceToSalesTrailing12Months"),
                "ev_ebitda": raw.get("enterpriseToEbitda"),
                "roe": raw.get("returnOnEquity"),
                "roa": raw.get("returnOnAssets"),
                # yfinance debtToEquity is percent (84.286 = 0.84x); deliver a ratio.
                "debt_equity": None if de_pct is None else de_pct / 100.0,
                "div_yield": div_yield,
                "div_yield_status": div_yield_status,
                "fcf_yield": fcf_yield,
                # Inputs for the implied-price block (target side only).
                "price": _quote_price(raw),
                "currency": raw.get("currency"),
                "enterprise_value": finite(raw.get("enterpriseValue")),
                "shares_outstanding": finite(raw.get("sharesOutstanding")),
                # Consensus inputs for the sentiment composite.
                "recommendation_mean": finite(raw.get("recommendationMean")),
                "analyst_count": finite(raw.get("numberOfAnalystOpinions")),
                "source_mode": "live_yfinance",
            }
        return out


# Multiples that turn a peer median into a target share price. The P/E, P/S and
# P/B conversions scale the current price by the peer-to-target multiple ratio,
# which is exact when the per-share base is the same for both sides of the ratio.
# EV/EBITDA goes through enterprise value, net debt and share count instead.
_IMPLIED_MULTIPLES = (
    ("pe", "P/E"),
    ("ev_ebitda", "EV/EBITDA"),
    ("ps", "P/S"),
    ("pb", "P/B"),
)


def _quote_price(raw: dict[str, Any]) -> float | None:
    """The first positive quote field yfinance returned (current, regular, previous close)."""
    for key in ("currentPrice", "regularMarketPrice", "previousClose"):
        value = finite(raw.get(key))
        if value is not None and value > 0:
            return value
    return None


def _quote_currency(raw: Any) -> str | None:
    """The provider's quote currency code, normalised without changing its meaning.

    An all-caps or all-lower code is upper-cased ("try" -> "TRY"). A mixed-case code is
    kept as the provider wrote it: yfinance reports London prices in pence as "GBp", and
    upper-casing that to "GBP" would present a price 100 times too large as pounds.
    """
    if not isinstance(raw, str):
        return None
    code = raw.strip()
    if not code:
        return None
    return code.upper() if (code.isupper() or code.islower()) else code


def _implied_price_block(
    target: dict[str, Any],
    peer_median: dict[str, float],
    peer_symbols: list[str],
    *,
    selected: set[str] | None = None,
) -> dict[str, Any]:
    """Target share price implied by each peer-median multiple.

    A multiple is skipped (with its reason) when the target's own value or the
    peer median is missing or non-positive, or when an input is absent. The
    average, low and high cover only the implied prices that were computed.

    ``selected`` is the ``ratios`` filter (internal row keys, None = no filter):
    a multiple outside it is left out of the block entirely, because the user
    chose not to see it, which is not a failure to compute it.
    """
    price = finite(target.get("price"))
    currency = _quote_currency(target.get("currency"))
    items: list[dict[str, Any]] = []
    skipped: list[dict[str, str]] = []
    for key, label in _IMPLIED_MULTIPLES:
        if selected is not None and key not in selected:
            continue
        own = finite(target.get(key))
        peer = finite(peer_median.get(key))
        if price is None:
            skipped.append({"multiple": label, "reason": "target share price missing"})
            continue
        if own is None or own <= 0:
            skipped.append({"multiple": label, "reason": "target multiple is missing or non-positive"})
            continue
        if peer is None or peer <= 0:
            skipped.append({"multiple": label, "reason": "no positive peer median"})
            continue
        if key == "ev_ebitda":
            ev = finite(target.get("enterprise_value"))
            shares = finite(target.get("shares_outstanding"))
            mcap = finite(target.get("marketCap"))
            if ev is None or ev <= 0 or shares is None or shares <= 0 or mcap is None:
                skipped.append({"multiple": label, "reason": "enterprise value, market cap or share count missing"})
                continue
            ebitda = ev / own
            net_debt = ev - mcap
            implied = (peer * ebitda - net_debt) / shares
            inputs = {
                "ebitda": ebitda, "net_debt": net_debt, "shares_outstanding": shares,
                "target_multiple": own, "peer_median": peer,
            }
        else:
            implied = price * peer / own
            inputs = {"price": price, "target_multiple": own, "peer_median": peer}
        if implied <= 0:
            skipped.append({"multiple": label, "reason": "implied equity value is not positive"})
            continue
        items.append({
            "multiple": label,
            "key": key,
            "implied_price": round(implied, 4),
            "inputs": inputs,
        })
    values = [item["implied_price"] for item in items]
    average = round(sum(values) / len(values), 4) if values else None
    return {
        "price": price,
        # The quote currency of the target price; the pane must not assume USD.
        "currency": currency,
        "items": items,
        "skipped": skipped,
        "average": average,
        "low": min(values) if values else None,
        "high": max(values) if values else None,
        "upside_pct": round((average / price - 1.0) * 100.0, 2) if average is not None and price else None,
        "peer_set": list(peer_symbols),
        "method": (
            "implied price = price x peer median / target multiple for P/E, P/S and P/B; "
            "EV/EBITDA uses (peer median x EBITDA - net debt) / shares, with EBITDA = EV / target EV/EBITDA"
        ),
    }


def _tiered_headline(item: dict[str, Any]) -> dict[str, Any]:
    """Flatten one Awareness headline and name its scoring tier (None when unreported)."""
    flat = _headline(item)
    return {**flat, "scoring_tier": scoring_tier(flat.get("sentiment_model"))}


def _sources(peer_source: str, *, live: bool) -> list[str]:
    """Providers that contributed: the peer-set origin plus yfinance when rows are live."""
    out: list[str] = []
    if peer_source == "finnhub":
        out.append("finnhub")
    if live:
        out.append("yfinance")
    if peer_source == "reference_sector_map":
        out.append("reference_sector_map")
    return out


def _dividend_yield(value: Any, raw: dict[str, Any] | None = None) -> tuple[float | None, str]:
    """Dividend yield as a decimal fraction (0.0032 = 0.32%) plus its status.

    yfinance ``dividendYield`` is percent units in current releases (AAPL 0.32),
    but older releases shipped a decimal. The unit is settled only by evidence:

    * a zero yield is unit-free and resolved (0.0);
    * otherwise both readings (percent and decimal) are checked against
      ``dividendRate / price``. The closer reading wins only when it is within a
      factor of two of that implied yield;
    * with no rate or price, or when neither reading is consistent with it, the
      unit is unresolved and the yield is None. A magnitude guess is never used.

    Status is one of ``ok``, ``missing`` (absent or negative) or ``unit_unresolved``.
    """
    v = finite(value)
    if v is None or v < 0:
        return None, "missing"
    if v == 0:
        return 0.0, "ok"
    implied = _implied_yield_fraction(raw or {})
    if implied is None:
        return None, "unit_unresolved"
    as_percent, as_decimal = v / 100.0, v
    chosen = as_percent if abs(as_percent - implied) <= abs(as_decimal - implied) else as_decimal
    if not (0.5 * implied <= chosen <= 2.0 * implied):
        return None, "unit_unresolved"
    return chosen, "ok"


def _implied_yield_fraction(raw: dict[str, Any]) -> float | None:
    """``dividendRate / price`` as a fraction, or None when either is missing."""
    rate = finite(raw.get("dividendRate"))
    price = None
    for key in ("currentPrice", "regularMarketPrice", "previousClose"):
        price = finite(raw.get(key))
        if price is not None and price > 0:
            break
    if rate is None or rate <= 0 or price is None or price <= 0:
        return None
    return rate / price


def _rank_rows(rows: list[dict[str, Any]], target: str) -> list[dict[str, Any]]:
    # HNT-11 fix: a negative trailing P/E (loss-making company) means N/A,
    # not "cheapest" — it used to sort first and earn percentile 0. Only
    # positive finite PEs participate in the ranking; the raw value still
    # shows in the row.
    valid = sorted(
        [r for r in rows if (finite(r.get("pe")) or 0) > 0],
        key=lambda r: finite(r.get("pe")) or 0,
    )
    n = max(1, len(valid) - 1)
    ranks = {r["symbol"]: (idx + 1, idx / n if n else 0) for idx, r in enumerate(valid)}
    for row in rows:
        rank = ranks.get(row.get("symbol"))
        if rank:
            row["rank_pe"] = rank[0]
            row["percentile_pe"] = round(rank[1] * 100, 2)
        row["is_target"] = row.get("symbol") == target
    return rows


_PEER_MEDIAN_KEYS = (
    "pe", "fwd_pe", "pb", "ps", "ev_ebitda", "roe", "roa", "debt_equity", "div_yield", "fcf_yield", "marketCap",
)


def _selected_ratios(raw: Any) -> tuple[set[str] | None, list[str]]:
    """The internal row keys selected by ``ratios`` plus the unknown names.

    ``None`` means no filter (every ratio is shown). A list or a comma-separated
    string is accepted; an empty value is no filter.
    """
    if isinstance(raw, str):
        names = [part.strip() for part in raw.split(",")]
    elif isinstance(raw, (list, tuple, set)):
        names = [str(part).strip() for part in raw]
    else:
        return None, []
    names = [name for name in names if name]
    if not names:
        return None, []
    known = [name for name in names if name in _RATIO_ROW_KEYS]
    unknown = [name for name in names if name not in _RATIO_ROW_KEYS]
    if not known:
        return None, unknown
    return {_RATIO_ROW_KEYS[name] for name in known}, unknown


def _table_row(row: dict[str, Any], selected: set[str] | None) -> dict[str, Any]:
    """A row with the seed's table keys (pe_ttm, ps_ttm, dividend_yield, fcf_yield...).

    With a ratios filter only the selected ratios stay in the row; the symbol,
    rank and provenance fields always stay.
    """
    out = dict(row)
    for name, internal in _RATIO_ROW_KEYS.items():
        out[name] = row.get(internal)
    if selected is not None:
        for key in _RATIO_INTERNAL_KEYS:
            if key not in selected:
                out.pop(key, None)
        for name, internal in _RATIO_ROW_KEYS.items():
            if internal not in selected:
                out.pop(name, None)
    return out


def _restrict_medians(medians: dict[str, float], selected: set[str] | None) -> dict[str, float]:
    """Peer medians limited to the selected ratios. ``pe`` always stays (the P/E premium uses it)."""
    if selected is None:
        return dict(medians)
    keep = selected | {"pe"}
    return {key: value for key, value in medians.items() if key in keep}


def _peer_medians(peer_rows: list[dict[str, Any]]) -> dict[str, float]:
    """Median per metric across the peer rows (target excluded).

    Only finite values take part. P/E uses positive values only, matching the
    ranking: a negative P/E means loss-making, not cheap. A metric no peer
    supplies gets no key rather than a zero.
    """
    out: dict[str, float] = {}
    for key in _PEER_MEDIAN_KEYS:
        values = [finite(r.get(key)) for r in peer_rows]
        usable = [v for v in values if v is not None and (v > 0 if key == "pe" else True)]
        if usable:
            out[key] = float(statistics.median(usable))
    return out
