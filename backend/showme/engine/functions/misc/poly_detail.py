"""POLYD — Polymarket market detail (stats, order book, price history, trades, holders, leaderboard).

Keyless public endpoints only (Gamma, CLOB, Data API). One call serves one
``section`` so the detail drawer fetches a tab at a time. Rules:

- A missing provider field is a gap (null), never a zero.
- A network or HTTP failure returns ``status='provider_unavailable'`` with the
  reason and empty rows; no market data is invented.
- Every response carries ``as_of`` and ``source`` so the pane can label them.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.alt import polymarket_detail as pd
from showme.engine.data_sources.alt import polymarket_market_ws as mws

SECTIONS = ("overview", "book", "history", "trades", "holders", "leaderboard", "related", "comments")
_NOT_CONFIGURED_STATUSES = frozenset({"provider_unavailable", "invalid_input", "not_found", "unavailable"})
HOLDERS_LIMIT = 50  # top holders per outcome; concentration is over this listed set
_SLUG_CHARS = set("abcdefghijklmnopqrstuvwxyz0123456789-_")


@FunctionRegistry.register
class POLYDFunction(BaseFunction):
    code = "POLYD"
    name = "Polymarket Detail"
    category = "misc"
    description = "Polymarket market detail: stats, book, price history, trades, holders, leaderboard."

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        section = str(params.get("section") or "overview").strip().lower()
        if section not in SECTIONS:
            section = "overview"
        interval = str(params.get("interval") or "1w").strip().lower()
        if interval not in pd.HISTORY_INTERVALS:
            interval = "1w"
        outcome_index = _int(params.get("outcome_index"), 0)
        timeout = float(params.get("timeout", 10) or 10)
        as_of = datetime.now(timezone.utc).isoformat()
        exchange = str(params.get("exchange") or "polymarket").strip().lower()
        if exchange == "kalshi":
            # Kalshi tickers are case-sensitive, so the slug is not lower-cased here.
            return await self._kalshi(section, str(params.get("slug") or "").strip(), as_of, timeout)
        slug = str(params.get("slug") or "").strip().lower()

        if section == "leaderboard":
            period = str(params.get("period") or "week").strip().lower()
            if period not in pd.LEADERBOARD_PERIODS:
                period = "week"
            order = str(params.get("order") or "pnl").strip().lower()
            if order not in pd.LEADERBOARD_SORTS:
                order = "pnl"
            return await self._leaderboard(period, order, as_of, timeout)

        if not slug or not set(slug) <= _SLUG_CHARS:
            return _result(section, slug, status="invalid_input", as_of=as_of,
                           reason="A market slug is required for this section.")

        try:
            payload = await asyncio.wait_for(
                self._section(section, slug, interval, outcome_index), timeout=timeout,
            )
        except Exception as e:  # noqa: BLE001 - network or provider failure
            return _result(section, slug, status="provider_unavailable", as_of=as_of,
                           reason=f"Polymarket {section} feed unavailable: {str(e) or type(e).__name__}")
        return _result(section, slug, as_of=as_of, **payload)

    async def _kalshi(self, section: str, ticker: str, as_of: str, timeout: float) -> FunctionResult:
        """Kalshi detail: the public bid ladder and recent prints for one market ticker."""
        from showme.providers._http import get_client
        from showme.engine.data_sources.alt import kalshi_adapter as kalshi

        if not kalshi.valid_ticker(ticker):
            return _kalshi_result(section, ticker, as_of, status="invalid_input",
                                  reason="A Kalshi market ticker is required for this section.")
        if section not in ("book", "trades"):
            return _kalshi_result(section, ticker, as_of, status="unavailable",
                                  reason="Kalshi detail supports the book and trades sections only.")
        try:
            client = await get_client()
            if section == "book":
                book = await asyncio.wait_for(kalshi.fetch_orderbook(client, ticker), timeout=timeout)
                empty = not book["bids"] and not book["asks"]
                return _kalshi_result(section, ticker, as_of, book=book,
                                      status="empty" if empty else "ok",
                                      reason="The Kalshi order book is empty right now." if empty else None)
            trades = await asyncio.wait_for(kalshi.fetch_trades(client, ticker), timeout=timeout)
        except Exception as e:  # noqa: BLE001 - network or provider failure
            return _kalshi_result(section, ticker, as_of, status="provider_unavailable",
                                  reason=f"Kalshi {section} feed unavailable: {str(e) or type(e).__name__}")
        return _kalshi_result(section, ticker, as_of, trades=trades,
                              status="ok" if trades else "empty",
                              reason=None if trades else "No recent Kalshi trades were returned.")

    async def _section(self, section: str, slug: str, interval: str, outcome_index: int) -> dict[str, Any]:
        from showme.providers._http import get_client

        client = await get_client()
        market = await pd.fetch_market(client, slug)
        if not market:
            return {"status": "not_found", "reason": f"No Polymarket market with slug {slug!r}."}
        tokens = pd.token_ids(market)
        labels = pd.outcome_labels(market)
        condition_id = market.get("conditionId")
        base = {"market": _market_header(market), "outcomes": labels, "outcome_index": outcome_index,
                "token_ids": tokens}

        if section == "overview":
            return {**base, **_overview(market, labels)}

        if section == "book":
            if outcome_index >= len(tokens):
                return {**base, "status": "unavailable", "reason": "No CLOB token for this outcome."}
            token = tokens[outcome_index]
            book, transport = await _book_snapshot(client, token)
            return {**base, "book": book, "transport": transport, "throttle_ms": _THROTTLE_MS,
                    "status": "ok" if book["bids"] or book["asks"] else "empty",
                    "reason": None if book["bids"] or book["asks"] else "The order book is empty right now."}

        if section == "history":
            if outcome_index >= len(tokens):
                return {**base, "status": "unavailable", "reason": "No CLOB token for this outcome."}
            points = await pd.fetch_history(client, tokens[outcome_index], interval)
            return {**base, "interval": interval, "history": points,
                    "status": "ok" if points else "empty",
                    "reason": None if points else "No price history is published for this window."}

        if section == "trades":
            if not condition_id:
                return {**base, "status": "unavailable", "reason": "Market has no condition id for trades."}
            trades = await pd.fetch_trades(client, str(condition_id))
            live_count = 0
            if mws.ENABLED:
                channel = mws.get_channel()
                await channel.subscribe(tokens)
                live = channel.live_trades(str(condition_id))
                live_count = len(live)
                trades = _merge_trades(live, trades)
            return {**base, "trades": trades, "live_count": live_count,
                    "transport": "ws+rest" if live_count else "rest",
                    "status": "ok" if trades else "empty",
                    "reason": None if trades else "No recent trades were returned."}

        if section in ("related", "comments"):
            events = pd._as_list(market.get("events"))
            first = events[0] if events and isinstance(events[0], dict) else {}
            event_id = str(first.get("id")) if first.get("id") not in (None, "") else None
            if not event_id:
                return {**base, "status": "unavailable",
                        "reason": "This market is not grouped under an event, so there are no related markets or comments."}
            if section == "related":
                event = await pd.fetch_event(client, event_id)
                rows = pd.parse_related(event, slug)
                return {**base, "event": {"id": event_id, "title": event.get("title") or None}, "related": rows,
                        "status": "ok" if rows else "empty",
                        "reason": None if rows else "No sibling markets are listed under this event."}
            comments = await pd.fetch_comments(client, event_id)
            return {**base, "event": {"id": event_id}, "comments": comments,
                    "status": "ok" if comments else "empty",
                    "reason": None if comments else "No comments were posted on this event."}

        # holders
        if not condition_id:
            return {**base, "status": "unavailable", "reason": "Market has no condition id for holders."}
        by_outcome = await pd.fetch_holders(client, str(condition_id), limit=HOLDERS_LIMIT)
        concentrations = {
            key: {**pd.concentration([h["amount"] for h in rows]), "listed_holders": len(rows)}
            for key, rows in by_outcome.items()
        }
        return {**base, "holders": by_outcome, "concentration": concentrations,
                "status": "ok" if by_outcome else "empty",
                "reason": None if by_outcome else "The holders feed returned no positions for this market."}

    async def _leaderboard(self, period: str, order: str, as_of: str, timeout: float) -> FunctionResult:
        from showme.providers._http import get_client

        try:
            client = await get_client()
            rows = await asyncio.wait_for(pd.fetch_leaderboard(client, period, order), timeout=timeout)
        except Exception as e:  # noqa: BLE001
            return _result("leaderboard", None, status="provider_unavailable", as_of=as_of,
                           reason=f"Polymarket leaderboard unavailable: {str(e) or type(e).__name__}",
                           period=period, order=order)
        return _result("leaderboard", None, as_of=as_of, period=period, order=order,
                       leaderboard=rows, status="ok" if rows else "empty",
                       reason=None if rows else "The leaderboard returned no traders for this window.")


def _kalshi_result(section: str, ticker: str, as_of: str, *, status: str = "ok",
                   reason: str | None = None, **extra: Any) -> FunctionResult:
    """Kalshi detail envelope. The source is listed only when a real feed answered."""
    data_mode = "not_configured" if status in _NOT_CONFIGURED_STATUSES else "delayed_reference"
    answered = status in ("ok", "empty")
    data = {
        "status": status,
        "data_mode": data_mode,
        "exchange": "kalshi",
        "section": section,
        "slug": ticker or None,
        "source": "kalshi" if answered else None,
        "as_of": as_of,
        "reason": reason,
        "methodology": (
            "POLYD reads Kalshi's public market-data endpoints without a key: the orderbook returns resting bids "
            "for YES and NO, and a YES ask is the complement of a NO bid. Prices are dollar quotes in [0, 1]; "
            "sizes are contracts. Missing fields are null, never zero."
        ),
        **extra,
    }
    warnings = [reason] if reason and status in ("provider_unavailable", "invalid_input", "not_found") else []
    return FunctionResult(
        code="POLYD",
        instrument=None,
        data=data,
        sources=["kalshi"] if answered else [],
        warnings=warnings,
        # Same contract as _result: the envelope's data mode must match the payload's.
        metadata={"exchange": "kalshi", "section": section, "status": status,
                  "data_mode": data_mode, "live": False},
    )


def _result(section: str, slug: str | None, *, as_of: str, status: str = "ok", reason: str | None = None,
            **extra: Any) -> FunctionResult:
    data_mode = "not_configured" if status in _NOT_CONFIGURED_STATUSES else "delayed_reference"
    data = {
        "status": status,
        "data_mode": data_mode,
        "section": section,
        "slug": slug,
        "source": "polymarket",
        "as_of": as_of,
        "reason": reason,
        "methodology": (
            "POLYD reads public Polymarket endpoints without a key: Gamma (market metadata), "
            "CLOB (order book and price history) and the Data API (trades, holders, leaderboard). "
            "Missing provider fields are null, never zero. Midpoint and spread are derived from "
            "the book's best bid and ask and labelled as derived."
        ),
        **extra,
    }
    warnings = [reason] if reason and status in ("provider_unavailable", "invalid_input", "not_found") else []
    return FunctionResult(
        code="POLYD",
        instrument=None,
        data=data,
        sources=[] if status in _NOT_CONFIGURED_STATUSES else ["polymarket"],
        warnings=warnings,
        # The envelope's data mode must match the payload's: without it the
        # response sanitizer read a refused/invalid call as live (offline T10).
        metadata={"section": section, "slug": slug, "data_mode": data_mode, "live": False},
    )


_THROTTLE_MS = int(mws.THROTTLE_SECONDS * 1000)


async def _book_snapshot(client: Any, token: str) -> tuple[dict[str, Any], str]:
    """Live market-channel snapshot when fresh, else a REST /book poll.

    The first call for a token subscribes it, so the socket's snapshot is
    usually ready by the next automatic refresh. Returns (book, transport).
    """
    if mws.ENABLED:
        channel = mws.get_channel()
        await channel.subscribe([token])
        live = channel.live_book(token)
        if live is not None:
            return live, "ws"
    return await pd.fetch_book(client, token), "rest"


# A live print and the same print returned by the Data API carry different ids
# and timestamps that differ by about a second, so they are matched on
# price, size and side within this window.
_ECHO_WINDOW_MS = 2_000.0


def _print_key(row: dict[str, Any]) -> tuple[Any, Any, Any]:
    return (row.get("price"), row.get("size"), row.get("side"))


def _merge_trades(live: list[dict[str, Any]], rest: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Live prints plus REST rows, newest first, capped at TRADE_CAP.

    A live print that the REST feed already returned (same price, size and
    side within _ECHO_WINDOW_MS) is dropped so it is not counted twice in the
    tape or in the pressure readout. Rows with the same id are de-duplicated.
    """
    rest_times: dict[tuple[Any, Any, Any], list[float]] = {}
    for row in rest:
        if row.get("t") is not None:
            rest_times.setdefault(_print_key(row), []).append(float(row["t"]))

    def echoes_rest(row: dict[str, Any]) -> bool:
        t = row.get("t")
        if t is None:
            return False
        return any(abs(float(t) - u) <= _ECHO_WINDOW_MS for u in rest_times.get(_print_key(row), ()))

    seen: set[str] = set()
    merged: list[dict[str, Any]] = []
    for row in [*rest, *(r for r in live if not echoes_rest(r))]:
        key = str(row.get("id")) if row.get("id") else f"{row.get('t')}:{row.get('price')}:{row.get('size')}"
        if key in seen:
            continue
        seen.add(key)
        merged.append(row)
    merged.sort(key=lambda r: r.get("t") or 0, reverse=True)
    return merged[: mws.TRADE_CAP]


def _market_header(market: dict[str, Any]) -> dict[str, Any]:
    return {
        "slug": market.get("slug"),
        "question": market.get("question"),
        "condition_id": market.get("conditionId"),
        "end_date": market.get("endDate"),
        "closed": market.get("closed"),
        "active": market.get("active"),
        # Gamma's order rules: minimum order size (shares) and price tick. Null when the market omits them.
        "order_min_size": _num(market.get("orderMinSize")),
        "order_tick_size": _num(market.get("orderPriceMinTickSize")),
    }


def _overview(market: dict[str, Any], labels: list[str]) -> dict[str, Any]:
    prices = [_num(p) for p in pd._as_list(market.get("outcomePrices"))]
    rows = [
        {"outcome": label, "price": price, "implied_prob": round(price * 100.0, 4) if price is not None else None}
        for label, price in zip(labels, prices, strict=False)
    ]
    cards = [
        {"key": "volume", "label": "Volume", "value": _num(market.get("volume")), "unit": "USD"},
        {"key": "liquidity", "label": "Liquidity", "value": _num(market.get("liquidity")), "unit": "USD"},
        {"key": "open_interest", "label": "Open interest", "value": _num(market.get("openInterest")), "unit": "USD"},
        {"key": "end_date", "label": "Ends", "value": market.get("endDate")},
        {"key": "last_trade", "label": "Last trade", "value": _num(market.get("lastTradePrice"))},
        {"key": "best_bid", "label": "Best bid", "value": _num(market.get("bestBid"))},
        {"key": "best_ask", "label": "Best ask", "value": _num(market.get("bestAsk"))},
        {"key": "spread", "label": "Spread", "value": _num(market.get("spread")), "derived": False},
        {"key": "change_24h", "label": "24h change", "value": _num(market.get("oneDayPriceChange"))},
    ]
    return {"rows": rows, "cards": cards, "description": market.get("description") or None}


def _num(value: Any) -> float | None:
    return pd._f(value)


def _int(value: Any, default: int) -> int:
    try:
        out = int(value)
    except (TypeError, ValueError):
        return default
    return out if out >= 0 else default


__all__ = ["POLYDFunction", "SECTIONS"]
