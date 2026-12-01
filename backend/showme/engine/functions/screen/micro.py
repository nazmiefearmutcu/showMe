"""MICRO — Market microstructure (L2 depth, spread, microprice, imbalance).

Pulls a real L2 order-book snapshot from the keyless Binance spot REST depth
endpoint (``GET /api/v3/depth?symbol={SYMBOL}&limit={depth_levels}``) and derives:

  - Bid/ask top-of-book and the depth ladder (per-side levels + cumulative size)
  - Quoted spread + spread_bps
  - Microprice (size-weighted mid that better tracks the next trade)
  - Top-of-book queue imbalance in [-1, 1]
  - Cumulative-depth buckets and a Kyle's-lambda price-impact proxy

Only crypto (Binance) exposes a real L2 depth feed in our adapter set. Every
other asset class is surfaced as ``explicit_unavailable`` (empty ladder + a
next_action pointing to the QUOTE/GP pane) rather than rendering a synthetic
ladder, exactly as the manifest's
``micro_explicit_unavailable_when_no_depth_provider`` test pins.
"""

from __future__ import annotations

import asyncio
import math
from datetime import datetime, timezone
from typing import Any

import httpx
import numpy as np

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.quantlab import microstructure

_SPOT_DEPTH_URL = "https://api.binance.com/api/v3/depth"
_SPOT_KLINES_URL = "https://api.binance.com/api/v3/klines"
_SPOT_AGG_TRADES_URL = "https://api.binance.com/api/v3/aggTrades"
_TRADES_DEFAULT_LIMIT = 500
_TRADES_MAX_LIMIT = 1000

_FIELD_DICTIONARY: dict[str, str] = {
    "as_of": "UTC time the depth request was sent. Binance depth has no server timestamp, so the snapshot was taken no earlier than this. Null when no depth request was sent.",
    "symbol": "Canonical symbol with an L2 depth feed (Binance spot).",
    "bids[].price": "Bid level price (quote ccy), best first.",
    "bids[].size": "Bid level resting size (base ccy).",
    "asks[].price": "Ask level price (quote ccy), best first.",
    "asks[].size": "Ask level resting size (base ccy).",
    "spread_bps": "(best_ask - best_bid) / mid * 10000.",
    "microprice": "Size-weighted mid: (bid*ask_size + ask*bid_size)/(bid_size+ask_size).",
    "imbalance": "Top-of-book size imbalance (bid_size - ask_size)/(bid_size + ask_size) in [-1, 1].",
    "data_mode": "live_exchange | provider_unavailable | explicit_unavailable.",
    "rows[].side": "bid | ask for the ladder row.",
    "rows[].cum_size": "Cumulative size from best to this level.",
    "rows[].notional": "price * size for this level.",
    "kyle_lambda_proxy": "Kyle's lambda: OLS slope of 1-interval log return on signed dollar taker flow (log-return per USD; estimated from klines, not tick data). Larger magnitude = more price impact per USD.",
    "kyle_lambda_intercept": "OLS intercept of the same regression (average log return per interval at zero net flow).",
    "kyle_lambda_r2": "R-squared of the Kyle regression; low values mean flow explains little of the return.",
    "walk": "Pre-trade slippage walk over the fetched snapshot (crypto only). Present only when walk_size is requested. Null when not requested.",
    "walk.side": "buy walks the asks; sell walks the bids.",
    "walk.size": "Order size in base units the walk fills.",
    "walk.avg_fill": "Average fill price over the levels consumed; null when no depth.",
    "walk.slippage_bps": "Average fill against the touch: sign * (avg_fill - touch) / touch * 10000, positive = worse fill.",
    "walk.levels_used": "Price levels consumed by the walk.",
    "walk.filled": "Base units filled from displayed depth.",
    "walk.unfilled": "Base units the displayed depth could not fill; status exceeds_displayed_depth when above zero.",
    "walk.depth_total": "Total displayed size on the walked side (levels fetched per side).",
    "walk.curve": "Size-to-depth curve: for each displayed level, the cumulative size and the slippage a fill of that size would carry.",
    "kyle_lambda_bps_per_1m_usd": "Price impact in bps per $1M of net taker flow = lambda * 1,000,000 * 10,000.",
}

_NEXT_ACTIONS = [
    {"id": "save_screen", "label": "Save screen"},
    {"id": "export_csv", "label": "Export CSV"},
    {"id": "open_in_gp", "label": "Open in GP"},
]


@FunctionRegistry.register
class MICROFunction(BaseFunction):
    code = "MICRO"
    name = "Market Microstructure"
    asset_classes = (AssetClass.CRYPTO, AssetClass.EQUITY)
    category = "screen"
    description = "Live L2 order-book depth, spread, microprice, imbalance and Kyle's lambda proxy."

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        if instrument is None:
            return FunctionResult(
                code=self.code,
                instrument=None,
                data=_unavailable_microstructure(
                    "",
                    data_mode="explicit_unavailable",
                    status="empty",
                    reason="instrument required",
                    next_action="Select a crypto symbol with an L2 depth feed such as BTCUSDT.",
                ),
                sources=["binance"],
                warnings=["instrument required"],
            )

        sym = instrument.symbol.upper()

        # Only crypto (Binance) exposes a real L2 depth feed in our adapter set.
        # Anything else is explicit_unavailable — never a synthetic ladder.
        if instrument.asset_class != AssetClass.CRYPTO:
            is_trades = str(params.get("mode") or "").strip().lower() == "trades"
            # Equities have no free L2 feed, but the live quote carries a real
            # top-of-book bid/ask. Serve it as an honest L1 card (no sizes, no
            # synthetic levels); a failed or template quote keeps the explicit
            # unavailable state below.
            if instrument.asset_class == AssetClass.EQUITY and not is_trades:
                l1 = await _equity_l1_result(self.code, instrument, sym)
                if l1 is not None:
                    return l1
            reason = (
                "No free public trade feed is wired for this asset class; the tape is Binance spot only."
                if is_trades
                else "No L2 depth provider is configured for this asset class."
            )
            warning = (
                "Time and sales is only available for crypto (Binance spot) in the local provider set."
                if is_trades
                else "L2 order-book depth is only available for crypto (Binance) in the local provider set."
            )
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data=_unavailable_microstructure(
                    sym,
                    data_mode="explicit_unavailable",
                    status="empty",
                    reason=reason,
                    next_action="Open this symbol in the QUOTE/GP pane for top-of-book pricing, "
                    "or pick a Binance spot pair (e.g. BTCUSDT) for full L2 microstructure.",
                ),
                sources=["binance"],
                warnings=[warning],
            )

        # Time & sales mode: the same handler serves the recent-trades tape so
        # the pane needs no new function code. Cheap single REST call (aggTrades).
        if str(params.get("mode") or "").strip().lower() == "trades":
            return await _recent_trades_result(
                self.code,
                instrument,
                sym,
                limit=_normalize_trades_limit(params.get("trade_limit")),
                timeout=float(params.get("timeout", 8) or 8),
            )

        depth_limit = _normalize_depth_limit(
            params.get("depth_levels") or params.get("depth_limit") or params.get("limit") or 20
        )
        interval = str(params.get("interval") or "1m")
        kline_limit = max(50, min(int(params.get("kline_limit", 200) or 200), 1000))
        timeout = float(params.get("timeout", 8) or 8)

        # Binance depth carries no server timestamp: the snapshot is taken at or
        # after the moment the request is sent, so that send time is the honest
        # as_of (never the response-parse time, which lags by the network RTT).
        request_started = datetime.now(timezone.utc)
        try:
            async with httpx.AsyncClient(
                timeout=timeout, headers={"User-Agent": "showMe/1.0 (research; contact@example.com)"}
            ) as client:
                depth, klines = await asyncio.gather(
                    client.get(_SPOT_DEPTH_URL, params={"symbol": sym, "limit": depth_limit}),
                    client.get(
                        _SPOT_KLINES_URL,
                        params={"symbol": sym, "interval": interval, "limit": kline_limit},
                    ),
                    return_exceptions=True,
                )
        except Exception as exc:  # pragma: no cover - defensive
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data=_unavailable_microstructure(
                    sym,
                    data_mode="provider_unavailable",
                    status="provider_unavailable",
                    reason=f"binance depth request failed: {str(exc) or type(exc).__name__}",
                    next_action="Retry with a liquid Binance spot pair such as BTCUSDT.",
                    as_of=request_started.isoformat(),
                ),
                sources=["binance"],
                warnings=[f"binance depth request failed: {str(exc) or type(exc).__name__}"],
            )

        if isinstance(depth, Exception) or getattr(depth, "status_code", None) != 200:
            reason = str(depth) if isinstance(depth, Exception) else f"binance depth status {depth.status_code}"
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data=_unavailable_microstructure(
                    sym,
                    data_mode="provider_unavailable",
                    status="provider_unavailable",
                    reason=reason,
                    next_action="Retry with a Binance spot pair or lower the depth limit.",
                    as_of=request_started.isoformat(),
                ),
                sources=["binance"],
                warnings=[reason],
            )

        d = depth.json()
        raw_bids = [(float(p), float(q)) for p, q in (d.get("bids") or [])]
        raw_asks = [(float(p), float(q)) for p, q in (d.get("asks") or [])]
        if not raw_bids or not raw_asks:
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data=_unavailable_microstructure(
                    sym,
                    data_mode="provider_unavailable",
                    status="provider_unavailable",
                    reason="empty order book from Binance",
                    next_action="Retry with a liquid Binance spot symbol.",
                    as_of=request_started.isoformat(),
                ),
                sources=["binance"],
                warnings=["empty order book from Binance"],
            )

        # Binance returns bids best->worst (desc price) and asks best->worst (asc price).
        as_of = request_started.isoformat()
        best_bid_p, best_bid_q = raw_bids[0]
        best_ask_p, best_ask_q = raw_asks[0]
        mid = (best_bid_p + best_ask_p) / 2
        spread = best_ask_p - best_bid_p
        spread_bps = (spread / mid) * 10_000 if mid else 0.0

        # Microprice: size-weighted mid (weights cross — bid weighted by ask size).
        size_sum = best_bid_q + best_ask_q
        microprice = (
            (best_bid_p * best_ask_q + best_ask_p * best_bid_q) / size_sum if size_sum else mid
        )
        imbalance = (best_bid_q - best_ask_q) / max(size_sum, 1e-12)

        # Structured per-side ladders for the chart/card contract.
        bid_levels = [{"price": p, "size": q} for p, q in raw_bids[:depth_limit]]
        ask_levels = [{"price": p, "size": q} for p, q in raw_asks[:depth_limit]]

        # Flat table rows (table_schema: side/price/size/cum_size/notional).
        rows: list[dict[str, Any]] = []
        cum = 0.0
        for lvl in bid_levels:
            cum += lvl["size"]
            rows.append(
                {
                    "side": "bid",
                    "price": lvl["price"],
                    "size": lvl["size"],
                    "cum_size": cum,
                    "notional": lvl["price"] * lvl["size"],
                }
            )
        cum = 0.0
        for lvl in ask_levels:
            cum += lvl["size"]
            rows.append(
                {
                    "side": "ask",
                    "price": lvl["price"],
                    "size": lvl["size"],
                    "cum_size": cum,
                    "notional": lvl["price"] * lvl["size"],
                }
            )

        # Cumulative-depth buckets (richer surface for the depth panel).
        depth_levels = [n for n in [5, 10, 20, 50, 100] if n <= depth_limit]
        if depth_limit not in depth_levels:
            depth_levels.append(depth_limit)
        depth_table = []
        for n in depth_levels:
            bid_q = sum(q for _, q in raw_bids[:n])
            ask_q = sum(q for _, q in raw_asks[:n])
            bid_notional = sum(p * q for p, q in raw_bids[:n])
            ask_notional = sum(p * q for p, q in raw_asks[:n])
            bucket_imb = (bid_q - ask_q) / max(bid_q + ask_q, 1e-9)
            depth_table.append(
                {
                    "bucket": f"Top {n}",
                    "levels": n,
                    "bid_qty": bid_q,
                    "ask_qty": ask_q,
                    "bid_notional": bid_notional,
                    "ask_notional": ask_notional,
                    "imbalance": bucket_imb,
                    "value": bucket_imb,
                }
            )

        # Kyle's lambda (Kyle 1985): delta log price_t = alpha + lambda * x_t, where
        # x_t is SIGNED order flow. Klines carry aggressor-side volume: taker-buy
        # base volume (index 9) and total base volume (index 5), so signed base
        # flow = taker_buy - taker_sell = 2 * taker_buy - volume. The slope is
        # estimated by OLS with an intercept on 1-interval log returns, against
        # the signed dollar flow of the same bar (close * signed base flow).
        kyle_lambda: float | None = None
        kyle_intercept: float | None = None
        kyle_r2: float | None = None
        kyle_points = 0
        kyle_warning: str | None = None
        if not isinstance(klines, Exception) and getattr(klines, "status_code", None) == 200:
            try:
                krows = klines.json() or []
                if krows:
                    closes = np.array([float(r[4]) for r in krows])
                    vols = np.array([float(r[5]) for r in krows])
                    taker_buy = np.array([float(r[9]) for r in krows])
                    rets = np.diff(np.log(closes))
                    signed_flow_usd = (2.0 * taker_buy[1:] - vols[1:]) * closes[1:]
                    if len(rets) > 30 and float(np.var(signed_flow_usd)) > 0:
                        cov = np.cov(rets, signed_flow_usd)
                        slope = float(cov[0, 1] / cov[1, 1])
                        intercept = float(rets.mean() - slope * signed_flow_usd.mean())
                        resid = rets - (intercept + slope * signed_flow_usd)
                        ss_tot = float(((rets - rets.mean()) ** 2).sum())
                        kyle_lambda = slope
                        kyle_intercept = intercept
                        kyle_r2 = (1.0 - float((resid ** 2).sum()) / ss_tot) if ss_tot > 0 else None
                        kyle_points = int(len(rets))
                    else:
                        kyle_warning = "insufficient kline variation in signed flow for Kyle lambda"
            except Exception as exc:
                kyle_warning = str(exc)
        elif isinstance(klines, Exception):
            kyle_warning = str(klines)
        elif getattr(klines, "status_code", None) != 200:
            kyle_warning = f"binance klines status {getattr(klines, 'status_code', '??')}"

        warnings = [kyle_warning] if kyle_warning else []
        walk = _slippage_walk(raw_bids, raw_asks, depth_limit, params)
        if walk is not None and walk.get("status") == "exceeds_displayed_depth":
            warnings.append(
                f"walk size exceeds the {depth_limit} levels per side fetched: "
                f"{walk['unfilled']:g} base units unfilled, the fill shown is partial."
            )

        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={
                "status": "ok",
                "data_mode": "live_exchange",
                "as_of": as_of,
                "symbol": sym,
                # Contract must-haves.
                "bids": bid_levels,
                "asks": ask_levels,
                "best_bid": best_bid_p,
                "best_ask": best_ask_p,
                "mid": mid,
                "spread": spread,
                "spread_bps": spread_bps,
                "microprice": microprice,
                "imbalance": imbalance,
                # Table + chart payloads.
                "rows": rows,
                "surface": depth_table,
                "depth_table": depth_table,
                "depth_ladder": rows,
                # Cards.
                "cards": {
                    "symbol": sym,
                    "bid": best_bid_p,
                    "ask": best_ask_p,
                    "spread_bps": spread_bps,
                    "microprice": microprice,
                    "imbalance": imbalance,
                    "data_mode": "live_exchange",
                    "as_of": as_of,
                },
                "summary": {
                    "symbol": sym,
                    "spread_bps": spread_bps,
                    "microprice": microprice,
                    "imbalance": imbalance,
                    "top10_imbalance": depth_table[1]["imbalance"] if len(depth_table) > 1 else None,
                },
                # Price impact (Kyle's lambda, signed-flow OLS, kline taker flow).
                "kyle_lambda_proxy": kyle_lambda,
                "kyle_lambda_intercept": kyle_intercept,
                "kyle_lambda_r2": kyle_r2,
                "kyle_lambda_points": kyle_points,
                "kyle_lambda_bps_per_1m_usd": (
                    kyle_lambda * 1_000_000 * 10_000
                    if isinstance(kyle_lambda, (int, float))
                    else None
                ),
                "kyle_lambda_equation": (
                    "lambda = OLS slope of 1-interval log return on signed dollar taker flow "
                    "(signed base flow = 2*taker_buy_base - volume, times close), with intercept"
                ),
                "kyle_lambda_scaled_equation": "bps per $1M = lambda * 1,000,000 * 10,000",
                "top10_imbalance": depth_table[1]["imbalance"] if len(depth_table) > 1 else None,
                "walk": walk,
                "methodology": (
                    "Snapshot of the Binance spot L2 order book "
                    "(GET /api/v3/depth?symbol={SYMBOL}&limit={depth_levels}). "
                    "spread_bps = (best_ask - best_bid) / mid * 10000. "
                    "microprice = (best_bid*ask_size + best_ask*bid_size) / (bid_size + ask_size) — "
                    "the size-weighted mid. imbalance = (bid_size - ask_size)/(bid_size + ask_size) in [-1,1]. "
                    "Depth buckets sum per-side quantity/notional. Kyle's lambda is the OLS slope (with "
                    "intercept) of 1-interval log returns on signed dollar taker flow from recent klines "
                    "(Binance taker-buy volume; an estimate, not tick-level order flow). "
                    "Asset classes without an L2 provider are explicit_unavailable, never a synthetic ladder."
                ),
                "field_dictionary": _FIELD_DICTIONARY,
                "params": {
                    "depth_limit": depth_limit,
                    "depth_levels": depth_limit,
                    "interval": interval,
                    "kline_limit": kline_limit,
                },
                "next_actions": _NEXT_ACTIONS,
                "provider_notes": warnings,
            },
            sources=["binance"],
            warnings=warnings,
            metadata={
                "book_levels": len(rows),
                "depth_limit": depth_limit,
                "kyle_points": kyle_points,
                "latency_ms": None,
                "methodology": "binance_spot_l2_microstructure_v3",
            },
        )


# Upper bound for the equity quote lookup so a slow provider cannot hang MICRO.
_L1_QUOTE_TIMEOUT_S = 8.0


def _finite_positive(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(number) or number <= 0:
        return None
    return number


async def _equity_l1_result(code: str, instrument: Instrument, sym: str) -> FunctionResult | None:
    """Top-of-book (L1) card for an equity from the live quote snapshot.

    Returns None whenever a clean two-sided quote is not available (provider
    error, template fallback, missing or crossed bid/ask), so the caller falls
    back to the explicit_unavailable payload. Sizes are never fabricated: the
    quote carries prices only, so each side has a single level with size None.
    """
    from showme import quotes

    try:
        snap = await asyncio.wait_for(
            quotes.fetch_quote_snapshot(sym), timeout=_L1_QUOTE_TIMEOUT_S
        )
    except Exception:  # noqa: BLE001 - provider failure or timeout means no L1
        return None
    if not isinstance(snap, dict):
        return None
    source = str(snap.get("source") or "")
    if not source or source == "showme_quote_template":
        return None
    bid = _finite_positive(snap.get("bid"))
    ask = _finite_positive(snap.get("ask"))
    if bid is None or ask is None or ask < bid:
        return None
    mid = (bid + ask) / 2
    spread = ask - bid
    spread_bps = (spread / mid) * 10_000 if mid else None
    # as_of is the provider's observation time of the quote (ASOF-3). It is None
    # when the provider published none; the retrieval clock is reported apart.
    observed = snap.get("as_of")
    as_of = str(observed) if observed else None
    retrieved_at = str(snap.get("fetched_at") or datetime.now(timezone.utc).isoformat())
    warning = (
        "Level 2 depth needs a broker feed; this is the top-of-book quote only "
        f"(source: {source}). Sizes and depth levels are not available."
    )
    payload = _unavailable_microstructure(
        sym,
        data_mode="l1_quote_only",
        status="ok",
        reason="top-of-book quote only",
        next_action="Connect a broker with Level 2 depth to see the full book.",
        as_of=as_of,
    )
    payload.update(
        {
            "bids": [{"price": bid, "size": None}],
            "asks": [{"price": ask, "size": None}],
            "best_bid": bid,
            "best_ask": ask,
            "mid": mid,
            "spread": spread,
            "spread_bps": spread_bps,
            "microprice": None,
            "imbalance": None,
            "top10_imbalance": None,
            "level_mode": "L1",
            "quote_source": source,
            "methodology": (
                "Top-of-book quote from the live equity snapshot. Mid = (bid + ask) / 2, "
                "spread_bps = spread / mid * 10000. No sizes are published by this feed, "
                "so imbalance and microprice are not computed."
            ),
            "retrieved_at": retrieved_at,
            "cards": {"symbol": sym, "bid": bid, "ask": ask, "spread_bps": spread_bps,
                      "data_mode": "l1_quote_only", "as_of": as_of, "source": source},
            "provider_notes": [warning],
        }
    )
    return FunctionResult(
        code=code,
        instrument=instrument,
        data=payload,
        sources=[source],
        warnings=[warning],
        metadata={"book_levels": 2, "depth_limit": 1, "level_mode": "L1"},
    )


def _normalize_trades_limit(raw: Any) -> int:
    try:
        value = int(raw)
    except Exception:
        value = _TRADES_DEFAULT_LIMIT
    return max(1, min(value, _TRADES_MAX_LIMIT))


def parse_agg_trades(rows: Any) -> list[dict[str, Any]]:
    """Normalise Binance aggTrades rows (a=id, p=price, q=qty, T=time ms, m=buyer is maker).

    A buyer-maker print was initiated by a seller (taker sell). Malformed,
    non-finite or non-positive rows are dropped, never zero-filled.
    """
    out: list[tuple[int, dict[str, Any]]] = []
    if not isinstance(rows, list):
        return []
    for row in rows:
        if not isinstance(row, dict):
            continue
        try:
            agg_id = int(row["a"])
            price = float(row["p"])
            size = float(row["q"])
            stamp = int(row["T"])
            buyer_is_maker = row["m"]
        except (KeyError, TypeError, ValueError):
            continue
        # The side is only trusted when Binance sends a real boolean; a string
        # such as "false" would otherwise be read as truthy and flip the side.
        if not isinstance(buyer_is_maker, bool):
            continue
        if not (math.isfinite(price) and math.isfinite(size)):
            continue
        if price <= 0 or size <= 0:
            continue
        out.append(
            (
                agg_id,
                {
                    "id": str(agg_id),
                    "t": stamp,
                    "price": price,
                    "size": size,
                    "side": "sell" if buyer_is_maker else "buy",
                },
            )
        )
    out.sort(key=lambda item: (item[1]["t"], item[0]))
    return [trade for _, trade in out]


async def _recent_trades_result(
    code: str,
    instrument: Instrument,
    sym: str,
    *,
    limit: int,
    timeout: float,
) -> FunctionResult:
    """Recent Binance spot aggregated trades for the Time & Sales tape (keyless REST)."""
    requested_at = datetime.now(timezone.utc).isoformat()
    methodology = (
        "Recent Binance spot aggregated trades (GET /api/v3/aggTrades). Side is the taker "
        "side: buyer-is-maker prints are sell-initiated. The tape is the latest window of "
        "prints returned by one request, not a complete trade history; covered_ms reports "
        "the span actually covered."
    )

    def _unavailable(reason: str) -> FunctionResult:
        return FunctionResult(
            code=code,
            instrument=instrument,
            data={
                "status": "provider_unavailable",
                "data_mode": "provider_unavailable",
                "as_of": requested_at,
                "symbol": sym,
                "mode": "trades",
                "reason": reason,
                "next_action": "Retry shortly; the tape never shows fabricated prints.",
                "trades": [],
                "methodology": methodology,
            },
            sources=["binance"],
            warnings=[reason],
        )

    try:
        async with httpx.AsyncClient(
            timeout=timeout, headers={"User-Agent": "showMe/1.0 (research; contact@example.com)"}
        ) as client:
            resp = await client.get(_SPOT_AGG_TRADES_URL, params={"symbol": sym, "limit": limit})
    except Exception as exc:
        return _unavailable(f"binance aggTrades request failed: {str(exc) or type(exc).__name__}")

    if getattr(resp, "status_code", None) != 200:
        return _unavailable(f"binance aggTrades status {getattr(resp, 'status_code', '??')}")
    try:
        body = resp.json()
    except Exception as exc:
        return _unavailable(f"binance aggTrades unreadable: {str(exc) or type(exc).__name__}")
    # A 200 with an object body (an error envelope) is a provider failure, not an
    # empty tape: showing "no prints" there would hide the outage.
    if not isinstance(body, list):
        return _unavailable("binance aggTrades returned a non-list body")
    trades = parse_agg_trades(body)

    oldest = trades[0]["t"] if trades else None
    newest = trades[-1]["t"] if trades else None
    buy_count = sum(1 for t in trades if t["side"] == "buy")
    return FunctionResult(
        code=code,
        instrument=instrument,
        data={
            "status": "ok",
            "data_mode": "live_exchange",
            "as_of": requested_at,
            "symbol": sym,
            "mode": "trades",
            "trades": trades,
            "trade_count": len(trades),
            "buy_count": buy_count,
            "sell_count": len(trades) - buy_count,
            "oldest_trade_ms": oldest,
            "newest_trade_ms": newest,
            "covered_ms": (newest - oldest) if trades else 0,
            "methodology": methodology,
            "field_dictionary": {
                "trades[].t": "Trade time, epoch milliseconds (Binance T).",
                "trades[].side": "buy = taker buy, sell = taker sell (Binance buyer-is-maker flag).",
                "trades[].size": "Base-asset quantity (Binance q).",
                "covered_ms": "Span between the oldest and newest returned print.",
            },
        },
        sources=["binance"],
        warnings=[],
        metadata={"trade_limit": limit, "trade_count": len(trades)},
    )


def _slippage_walk(
    raw_bids: list[tuple[float, float]],
    raw_asks: list[tuple[float, float]],
    depth_limit: int,
    params: dict[str, Any],
) -> dict[str, Any] | None:
    """Pre-trade slippage: walk the fetched Binance ladder for walk_size (base units).

    Returns None when no walk was requested. The walk uses the same levels the pane
    displays (depth_limit per side), so a size beyond them is reported, not extrapolated.
    """
    raw_size = params.get("walk_size")
    if raw_size is None or str(raw_size).strip() == "":
        return None
    side = str(params.get("walk_side") or "buy").strip().lower()
    try:
        size = float(raw_size)
    except (TypeError, ValueError):
        return {"status": "invalid_input", "side": side, "size": None,
                "reason": "walk_size must be a number of base units"}
    if not math.isfinite(size) or size <= 0:
        return {"status": "invalid_input", "side": side, "size": None,
                "reason": "walk_size must be a positive number of base units"}
    asks = raw_asks[:depth_limit]
    bids = raw_bids[:depth_limit]
    try:
        walk = microstructure.walk_book(asks, bids, side, size)
        curve = microstructure.size_curve(asks, bids, side)
    except microstructure.BookError as exc:
        return {"status": "invalid_input", "side": side, "size": size, "reason": str(exc)}
    walk["levels_per_side"] = depth_limit
    walk["curve"] = curve
    walk["touch_basis"] = "best ask at snapshot" if side == "buy" else "best bid at snapshot"
    walk["source"] = "binance spot L2 snapshot (keyless)"
    return walk


def _normalize_depth_limit(raw: Any) -> int:
    try:
        requested = int(raw)
    except Exception:
        requested = 20
    allowed = [5, 10, 20, 50, 100, 500, 1000]
    for value in allowed:
        if requested <= value:
            return value
    return allowed[-1]


def _unavailable_microstructure(
    symbol: str,
    *,
    data_mode: str,
    status: str,
    reason: str,
    next_action: str,
    as_of: str | None = None,
) -> dict[str, Any]:
    """Honest empty payload — NO synthetic ladder is ever fabricated.

    ``as_of`` is the depth request send time when a request was sent, and None
    when no request was sent (MICRO#2-RQ: never the response or call time).
    """
    return {
        "status": status,
        "data_mode": data_mode,
        "as_of": as_of,
        "symbol": symbol,
        "reason": reason,
        # Contract must-haves, all empty/None — never synthetic.
        "bids": [],
        "asks": [],
        "spread_bps": None,
        "microprice": None,
        "imbalance": None,
        "best_bid": None,
        "best_ask": None,
        "rows": [],
        "surface": [],
        "depth_table": [],
        "depth_ladder": [],
        "cards": {"symbol": symbol, "data_mode": data_mode},
        "next_actions": [
            {"id": "open_in_gp", "label": next_action},
            *_NEXT_ACTIONS,
        ],
        "methodology": (
            "Requires a live Binance spot L2 order-book depth feed. Only crypto symbols "
            "are supported; other asset classes are explicit_unavailable rather than synthetic."
        ),
        "field_dictionary": _FIELD_DICTIONARY,
    }


__all__ = ["MICROFunction"]
