"""POLY — Polymarket prediction-market browser (keyless Gamma + public-search).

Default: live active markets fetched KEYLESS from the public Polymarket Gamma
API. ``query`` runs a relevance search (public-search). Browse reads a
full-universe snapshot (polymarket_universe, a background pass refreshed every
15 minutes); until its first pass completes, or on a topic search and events
mode, one fixed scan window is read instead. Paging, sorting and filters are
applied server side over the chosen window, so each page is consistent with the others:

- ``limit`` (page size, 1-100) and ``offset`` slice the sorted, filtered window.
- ``total`` is the size of that filtered window. ``total_is_lower_bound`` is
  true when the scan hit its cap, so more markets may exist beyond it.
- ``sort``: volume | liquidity | closes | date | prob (Gamma orders the window
  by the matching field; prob and the local sorts act inside the window).
- ``mode=events`` lists Gamma events with their sub-market outcomes.
- ``tag_id`` filters by a Gamma tag; ``include_tags`` returns the tag catalogue.
- ``end_before`` (YYYY-MM-DD) keeps markets that end on or before that day.
- ``min_liquidity_usd`` hides markets whose published liquidity is below the
  floor. Markets that publish no liquidity figure are kept and counted in
  ``liquidity_unknown``, because a missing value is not evidence of thin books.

A graceful, clearly-labeled provider_unavailable result fires ONLY on a real
network failure. Nothing is ever fabricated.
"""

from __future__ import annotations

import asyncio
import json
import math
import time
from datetime import datetime, timedelta, timezone
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.alt import polymarket_universe as poly_universe
from showme.engine.data_sources.alt.polymarket_account import account_state

_GAMMA_MARKETS_URL = "https://gamma-api.polymarket.com/markets"
_POLY_MARKET_URL = "https://polymarket.com/market"

# status -> (Gamma active flag, Gamma closed flag). None = do not send the flag.
_STATUS_API: dict[str, tuple[bool | None, bool | None]] = {
    "open": (True, False),
    "closed": (None, True),
    "resolved": (None, True),
    "all": (None, None),
}

_EXCHANGES = ("polymarket", "kalshi")
_KALSHI_SITE = "https://kalshi.com/markets"
_SORTS = ("volume", "liquidity", "closes", "date", "prob")
# Gamma field that orders the scan window for each sort (prob sorts locally).
_GAMMA_ORDER: dict[str, tuple[str, bool]] = {
    "volume": ("volume24hr", False),
    "liquidity": ("liquidity", False),
    "closes": ("endDate", True),
    "date": ("startDate", False),
    "prob": ("volume24hr", False),
}
_MODES = ("markets", "events")
EVENT_LEADERS = 3       # sub-market outcomes listed per grouped event (the rest are counted)
SCAN_CAP = 400          # one fixed scan window per request keeps pages consistent
MAX_PAGE = 100
_TAG_TTL_S = 3600.0
_TAG_CHIPS = 12
_tag_cache: dict[str, Any] = {"at": 0.0, "rows": None}


@FunctionRegistry.register
class POLYFunction(BaseFunction):
    code = "POLY"
    name = "Polymarket"
    category = "misc"
    description = "Prediction-market browser: Polymarket Gamma and Kalshi, with sort, tag, end-date and liquidity filters and paging."

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        query = params.get("query")
        include_closed = _truthy(params.get("include_closed") or params.get("closed"))
        # manifest `status` select: open | closed | resolved | all
        status = str(params.get("status") or ("all" if include_closed else "open")).strip().lower()
        if status not in _STATUS_API:
            status = "open"
        if include_closed and status == "open":
            status = "all"
        # Gamma query flags per status. `closed` is a hard server-side filter:
        # `all` must send neither flag, or every open market disappears.
        api_active, api_closed = _STATUS_API[status]
        include_closed = status != "open"
        limit = max(1, min(_int(params.get("limit"), 100), MAX_PAGE))
        offset = max(0, _int(params.get("offset"), 0))
        exchange = str(params.get("exchange") or "polymarket").strip().lower()
        if exchange not in _EXCHANGES:
            exchange = "polymarket"
        # Kalshi publishes liquidity for most markets and volume as contracts, so
        # its default ranking is liquidity; Polymarket ranks by volume.
        default_sort = "liquidity" if exchange == "kalshi" else "volume"
        sort = str(params.get("sort") or default_sort).strip().lower()
        if sort not in _SORTS:
            sort = default_sort
        mode = str(params.get("mode") or "markets").strip().lower()
        if mode not in _MODES:
            mode = "markets"
        tag_id = _int(params.get("tag_id"), 0) or None
        include_tags = _truthy(params.get("include_tags"))
        timeout = _float_or(params.get("timeout"), 20.0)  # 400-row scan = up to 4 Gamma pages
        min_liq = _float_or(params.get("min_liquidity_usd"), 0.0)
        end_before, end_warning = _parse_end_before(params.get("end_before"))
        as_of = datetime.now(timezone.utc).isoformat()

        # Exchange switch (manifest `exchange`): Polymarket Gamma or Kalshi's
        # public trade-API markets. Both feed the same payload envelope.
        if exchange == "kalshi":
            return await _execute_kalshi(
                query=query, status=status, limit=limit, offset=offset, sort=sort,
                timeout=timeout, min_liq=min_liq, end_before=end_before,
                end_warning=end_warning,
            )

        scan = SCAN_CAP
        warnings: list[str] = [end_warning] if end_warning else []
        if query and tag_id:
            # Topic search ranks public-search matches; the Gamma tag filter does not apply there.
            warnings.append("The tag filter is not applied to a topic search; the tag was ignored for this query.")
        if query:
            warnings.append(
                "A topic search lists the most relevant public-search matches (at most 100 events), "
                "so markets outside those matches are not listed."
            )
        provider_errors: list[str] = []
        universe: poly_universe.Snapshot | None = None
        universe_info: dict[str, Any] | None = None
        if mode == "events":
            if status == "resolved":
                warnings.append(
                    "Events have no UMA resolution field: mode=events shows closed events for status=resolved."
                )
            try:
                raw_events = await asyncio.wait_for(
                    _fetch_gamma_events(query, limit=scan, active=api_active,
                                        closed=api_closed, tag_id=tag_id,
                                        order=_GAMMA_ORDER[sort][0],
                                        ascending=_GAMMA_ORDER[sort][1]),
                    timeout=timeout,
                )
            except Exception as e:  # noqa: BLE001 - real network outage
                return _outage_result(self.code, query, f"gamma events: {str(e) or type(e).__name__}")
            raw_rows: list[dict[str, Any]] = raw_events
        else:
            raw_events = []
            if not query and exchange == "polymarket":
                # Browse reads the full-universe snapshot when one exists (exact total,
                # sort over every listed market). Until the first pass completes, the
                # scan window below is shown and the state says so.
                universe, universe_info = poly_universe.request_universe(
                    api_active, api_closed, self._universe_pager(api_active, api_closed, tag_id, timeout),
                    tag_id=tag_id,
                )
            if universe is not None:
                raw_rows, provider_errors = universe.rows, []
            else:
                raw_rows, provider_errors, outage = await self._load_markets(
                    query, scan=scan, api_active=api_active, api_closed=api_closed,
                    tag_id=tag_id, sort=sort, timeout=timeout,
                )
                if outage is not None:
                    return _outage_result(self.code, query, outage, provider_errors)

        compact: list[dict[str, Any]] = []
        removed = {"liquidity": 0, "end": 0, "liquidity_unknown": 0}
        for r in raw_rows:
            if mode == "events":
                row = _shape_event(r)
                if status == "open" and (row.get("closed") is True or row.get("active") is False
                                         or _is_past(row.get("end_date"))):
                    continue
                if status in ("closed", "resolved") and row.get("closed") is not True:
                    continue
            else:
                row = _shape_market(r)
                if status == "open" and (r.get("closed") is True or r.get("active") is False
                                         or _is_past(row.get("end_date"))):
                    continue
                if status == "closed" and r.get("closed") is not True:
                    continue
                # `closed` alone is not resolution: resolved needs the UMA status.
                if status == "resolved" and not row["resolved"]:
                    continue
                row = {**row, "question": r.get("question"), "kind": "market",
                       "url": f"{_POLY_MARKET_URL}/{row.get('slug')}" if row.get("slug") else None}
            if end_before is not None:
                end = _parse_dt(row.get("end_date"))
                if end is None or end > end_before:
                    removed["end"] += 1
                    continue
            liq = row.get("liquidity")
            if min_liq and liq is not None and liq < min_liq:
                removed["liquidity"] += 1
                continue
            if liq is None:
                removed["liquidity_unknown"] += 1
            compact.append(row)

        ordered = _order_rows(compact, sort)
        total = len(ordered)
        page = ordered[offset: offset + limit]
        page_markets = [m for m in page if m.get("kind") != "event"]
        page_events = [m for m in page if m.get("kind") == "event"]

        table_rows = _expand_outcome_rows(page_markets)
        for ev in page_events:
            table_rows.extend(_event_rows(ev))
        total_liquidity = round(sum(x.get("liquidity") or 0.0 for x in ordered), 2)
        top_market = ordered[0].get("question") if ordered else None
        data_mode = "delayed_reference" if ordered else "cached_snapshot"
        status_label = "ok" if ordered else "empty"
        if universe is not None:
            saturated = not universe.complete
            scan_cap = poly_universe.MAX_PAGES * poly_universe.PAGE_SIZE
        else:
            saturated = len(raw_rows) >= scan
            scan_cap = scan

        if provider_errors:
            warnings.append(f"adapter fell back to keyless Gamma: {provider_errors[0]}")
        if not ordered and query:
            warnings.append(
                f"Polymarket search returned no markets for {str(query)!r} under the selected status and filters."
            )
        if not ordered and status == "resolved" and raw_rows and mode == "markets":
            warnings.append("Gamma returned closed markets, but none carried umaResolutionStatus=resolved.")
        # The resolved (UMA) filter runs client-side over the scan window. A
        # saturated window can hide resolved markets beyond it, so say so.
        if status == "resolved" and mode == "markets" and saturated:
            warnings.append(
                f"status=resolved filters only the first {len(raw_rows)} closed markets by 24h volume; "
                "resolved markets beyond that window are not listed."
            )
        if saturated and universe is not None:
            warnings.append(
                f"Full-universe scan capped at {scan_cap} markets: the total is a lower bound and "
                "markets beyond the cap are not listed."
            )
        elif saturated:
            warnings.append(
                f"Scan capped at {scan} markets: the total is a lower bound and markets beyond the cap are not listed."
            )
        if universe_info is not None and universe is None:
            if universe_info["state"] == "failed":
                warnings.append(
                    f"Full-universe scan failed ({universe_info['error']}); this page reads the {scan}-market "
                    "scan window, so the total is a lower bound."
                )
            else:
                warnings.append(
                    f"Full-universe scan in progress: this page reads the {scan}-market scan window. "
                    "The total and sort cover every listed market once the first full pass completes."
                )
        if universe_info is not None and universe is not None and universe_info["state"] == "stale":
            warnings.append(
                f"Full-universe refresh failed ({universe_info['error']}); rows are from the snapshot as of "
                f"{universe_info['as_of']}."
            )
        if sort == "prob" and mode == "markets" and not query and (universe is None or saturated):
            warnings.append(
                f"Top odds ranks the {len(raw_rows)} markets in the scan, the highest-volume window; Gamma has no odds sort, "
                "so markets outside that window cannot rank here."
            )
        if removed["liquidity_unknown"]:
            warnings.append(_unknown_liquidity_warning(removed["liquidity_unknown"], min_liq))
        tags: list[dict[str, Any]] = []
        if include_tags and exchange == "polymarket":
            try:
                tags = await asyncio.wait_for(
                    _load_tags(getattr(self.deps, "polymarket", None)), timeout=timeout,
                )
            except Exception as e:  # noqa: BLE001 - tags are a convenience, never fatal
                warnings.append(f"Gamma tag catalogue unavailable: {str(e) or type(e).__name__}")
                tags = []
            tags = tags[:_TAG_CHIPS]

        has_more = offset + limit < total
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": status_label,
                "data_mode": data_mode,
                "exchange": "polymarket",
                "mode": mode,
                "sort": sort,
                "status_filter": status,
                "query": query,
                "tag_id": tag_id,
                "tags": tags,
                "end_before": end_before.date().isoformat() if end_before else None,
                # Paging over the scanned, filtered window.
                "offset": offset,
                "limit": limit,
                "total": total,
                "total_is_lower_bound": saturated,
                "has_more": has_more,
                "scanned": len(raw_rows),
                "scan_cap": scan_cap,
                # Full-universe snapshot state (null for topic, events and Kalshi browse).
                "universe": universe_info,
                # Filter disclosure: a filtered list never looks complete.
                "liquidity_floor_removed": removed["liquidity"],
                "liquidity_unknown": removed["liquidity_unknown"],
                "end_window_removed": removed["end"],
                "min_liquidity_usd": min_liq,
                "rows": table_rows,
                "markets": page,
                "series": [],
                "surface": [
                    {
                        "market": _short(row.get("question")),
                        "volume": row.get("volume"),
                        "value": row.get("volume"),
                    }
                    for row in page
                    if row.get("volume") is not None
                ],
                "cards": [
                    {"key": "market_count", "label": "Markets", "value": total},
                    {"key": "total_liquidity_usd", "label": "Liquidity", "value": total_liquidity, "unit": "USD"},
                    {"key": "top_market", "label": "Top Market", "value": _short(top_market)},
                    {"key": "data_mode", "label": "Mode", "value": data_mode},
                    {"key": "as_of", "label": "As of", "value": as_of},
                ],
                "as_of": as_of,
                # Totals over the whole filtered window, not just this page.
                "market_count": total,
                "total_liquidity_usd": total_liquidity,
                # Signed-account state for the open-orders blotter. Presence of the
                # CLOB credentials only; never a value, and open_orders stays null.
                "account": account_state(),
                "top_market": top_market,
                "methodology": (
                    "POLY reads the keyless Polymarket Gamma API: browse uses /markets (or /events in "
                    "mode=events) ordered by the Gamma field behind the chosen sort over one scan window of "
                    f"up to {scan} rows; a topic query uses the public-search endpoint, which ranks by relevance. "
                    "limit and offset page through the sorted, filtered window, and total is that window's size "
                    "(a lower bound when the scan cap is reached). status=open keeps active, unclosed, "
                    "not-past-end markets; status=closed keeps Gamma closed=true markets; status=resolved keeps "
                    "closed markets whose umaResolutionStatus is 'resolved' (closed is not the same as resolved); "
                    "status=all sends no closed filter. The liquidity floor and end-date window run on the scanned "
                    "rows; markets with no published liquidity are kept and counted. Prices are on-chain mids in "
                    "[0, 1]; implied_prob = price * 100. On a network outage it returns provider_unavailable "
                    "with empty rows, never synthetic odds. Browse (no topic query, polymarket) reads a full-universe "
                    "snapshot: a background pass pages every /markets window (Gamma has no count endpoint), refreshed "
                    f"every {int(poly_universe.UNIVERSE_TTL_S // 60)} minutes, never per poll. Its as-of time, "
                    "completeness and any refresh error are in universe; until the first pass completes, the "
                    "scan window is shown and says so."
                ),
                "field_dictionary": {
                    "market_id": "Polymarket market slug (or event slug in mode=events).",
                    "question": "Market question (or event title in mode=events).",
                    "outcome": "Outcome label (Yes / No / candidate).",
                    "price": "On-chain mid price in [0, 1] for the outcome.",
                    "implied_prob": "price * 100 (percent).",
                    "liquidity_usd": "Reported Polymarket liquidity (USD); null when not published.",
                    "volume": "Reported Polymarket volume.",
                    "end_date": "Market end date.",
                    "source": "Origin feed (polymarket_gamma).",
                    "sub_market_count": "Events only: number of open sub-markets under the event.",
                },
            },
            sources=["polymarket"],
            warnings=warnings,
            metadata={"query": query, "matched": total, "provider_errors": provider_errors,
                      "fetched": len(raw_rows), "limit": limit, "offset": offset,
                      "min_liquidity_usd": min_liq, "scan_cap": scan_cap, "sort": sort, "mode": mode,
                      "universe_state": universe_info["state"] if universe_info else None,
                      "resolved_scan_window": scan},
        )

    def _universe_pager(self, api_active: bool | None, api_closed: bool | None,
                        tag_id: int | None, timeout: float) -> Any:
        """One Gamma window of the full-universe pass, ordered by 24h volume."""
        order, ascending = _GAMMA_ORDER["volume"]

        async def page(offset: int) -> list[dict[str, Any]]:
            return await asyncio.wait_for(
                _fetch_gamma_markets(None, limit=poly_universe.PAGE_SIZE, offset=offset,
                                     active=api_active, closed=api_closed, min_liquidity=0,
                                     tag_id=tag_id, order=order, ascending=ascending),
                timeout=timeout,
            )

        return page

    async def _load_markets(self, query: Any, *, scan: int, api_active: bool | None,
                            api_closed: bool | None, tag_id: int | None,
                            sort: str, timeout: float) -> tuple[list[dict[str, Any]], list[str], str | None]:
        """Adapter first, then the keyless Gamma path. Returns (rows, provider_errors, outage).

        The liquidity floor is NOT sent to Gamma (``liquidity_num_min``): Gamma would
        drop those rows before this handler could count them, so the disclosed
        ``liquidity_floor_removed`` would always read 0. The floor runs locally on the
        same scan window, which keeps the hidden-row count exact.
        """
        order, ascending = _GAMMA_ORDER[sort]
        adapter = getattr(self.deps, "polymarket", None)
        provider_errors: list[str] = []
        raw_rows: list[dict[str, Any]] | None = None
        if adapter is not None and hasattr(adapter, "search"):
            try:
                raw_rows = await asyncio.wait_for(
                    adapter.search(query, limit=scan, active=api_active, closed=api_closed,
                                   min_liquidity=0, tag_id=tag_id, order=order,
                                   ascending=ascending),
                    timeout=timeout,
                )
            except Exception as e:  # noqa: BLE001 - fall through to keyless HTTP
                provider_errors.append(f"polymarket_adapter: {str(e) or type(e).__name__}")
                raw_rows = None
        if raw_rows is None:
            try:
                raw_rows = await asyncio.wait_for(
                    _fetch_gamma_markets(query, limit=scan, active=api_active, closed=api_closed,
                                         min_liquidity=0, tag_id=tag_id, order=order,
                                         ascending=ascending),
                    timeout=timeout,
                )
            except Exception as e:  # noqa: BLE001 - real network outage
                return [], provider_errors, f"gamma: {str(e) or type(e).__name__}"
        return raw_rows, provider_errors, None


async def _execute_kalshi(
    *, query: Any, status: str, limit: int, timeout: float, min_liq: float,
    offset: int = 0, sort: str = "liquidity", end_before: datetime | None = None,
    end_warning: str | None = None,
) -> FunctionResult:
    """POLY on Kalshi's public markets endpoint (keyless read).

    Kalshi has no text search, so a topic filters the newest window fetched.
    Prices are dollar quotes in [0, 1]; a missing quote is a gap, never zero.
    Kalshi publishes no liquidity for many markets: those are kept and counted.
    """
    from showme.providers._http import get_client
    from showme.engine.data_sources.alt import kalshi_adapter as kalshi

    kalshi_status = kalshi.STATUS_QUERY.get(status, "open")
    as_of = datetime.now(timezone.utc).isoformat()
    try:
        client = await get_client()
        raw_rows = await asyncio.wait_for(
            kalshi.fetch_markets(client, status=kalshi_status, limit=KALSHI_SCAN), timeout=timeout,
        )
    except Exception as e:  # noqa: BLE001 - real network outage
        reason = str(e) or type(e).__name__
        return FunctionResult(
            code="POLY",
            instrument=None,
            data={
                "status": "provider_unavailable",
                "data_mode": "not_configured",
                "exchange": "kalshi",
                "reason": f"Kalshi market data unavailable: {reason}",
                "rows": [],
                "markets": [],
                "total": 0,
                "cards": [{"key": "data_mode", "label": "Mode", "value": "not_configured"}],
                "as_of": as_of,
                "methodology": (
                    "POLY reads Kalshi's public markets endpoint (api.elections.kalshi.com, no key). "
                    "This response indicates a real network or provider outage; no odds are fabricated."
                ),
                "field_dictionary": {},
                "next_actions": ["Check network access to api.elections.kalshi.com or switch to Polymarket."],
            },
            # The outage answered for no one: no source is listed.
            sources=[],
            warnings=["Kalshi market-data feed unavailable; showing no markets rather than fabricated odds."],
            metadata={"exchange": "kalshi", "query": query, "provider_errors": [f"kalshi: {reason}"]},
        )

    compact: list[dict[str, Any]] = []
    removed = {"liquidity": 0, "end": 0, "liquidity_unknown": 0}
    for r in raw_rows:
        if query and not _matches_query(r, query):
            continue
        if end_before is not None:
            end = _parse_dt(r.get("end_date"))
            if end is None or end > end_before:
                removed["end"] += 1
                continue
        liq = r.get("liquidity")
        if min_liq and liq is not None and liq < min_liq:
            removed["liquidity"] += 1
            continue
        if liq is None:
            removed["liquidity_unknown"] += 1
        compact.append({**r, "kind": "market", "best_price": r.get("yes_price"),
                        "start_date": r.get("created")})

    ordered = _order_rows(compact, sort)
    total = len(ordered)
    page = ordered[offset: offset + limit]

    table_rows: list[dict[str, Any]] = []
    for m in page:
        for outcome, price, basis in (
            ("YES", m.get("yes_price"), m.get("price_basis")),
            ("NO", m.get("no_price"), m.get("no_price_basis")),
        ):
            if price is None:
                continue
            table_rows.append({
                "market_id": m.get("slug"),
                "question": m.get("question"),
                "outcome": outcome,
                "price": price,
                "implied_prob": round(price * 100.0, 6),
                "price_basis": basis,
                "change_24h": m.get("change_24h") if outcome == "YES" else None,
                "liquidity_usd": m.get("liquidity"),
                "volume": m.get("volume"),
                "end_date": m.get("end_date"),
                "source": "kalshi_trade_api",
                "url": m.get("url"),
            })
    total_liquidity = round(sum(x.get("liquidity") or 0.0 for x in ordered), 2)
    top_market = ordered[0].get("question") if ordered else None
    live = bool(ordered)
    saturated = len(raw_rows) >= KALSHI_SCAN

    warnings: list[str] = [end_warning] if end_warning else []
    # Kalshi's markets endpoint has no sort parameter, so every Kalshi sort orders
    # the newest window fetched, never the whole venue. Say so on every response.
    warnings.append(
        f"Kalshi has no server-side sort: {sort!r} orders the {len(raw_rows)} newest markets fetched, "
        "not every Kalshi market."
    )
    if query:
        warnings.append(
            f"Kalshi has no text search: {query!r} was matched against the {len(raw_rows)} newest markets fetched."
        )
    if not ordered:
        warnings.append("Kalshi returned no markets for this status and filters.")
    if saturated:
        warnings.append(
            f"Scan capped at {KALSHI_SCAN} markets: the total is a lower bound."
        )
    if removed["liquidity_unknown"]:
        warnings.append(_unknown_liquidity_warning(removed["liquidity_unknown"], min_liq))
    return FunctionResult(
        code="POLY",
        instrument=None,
        data={
            "status": "ok" if ordered else "empty",
            "data_mode": "delayed_reference" if live else "cached_snapshot",
            "exchange": "kalshi",
            "mode": "markets",
            "sort": sort,
            "status_filter": status,
            "query": query,
            "tag_id": None,
            "tags": [],
            "end_before": end_before.date().isoformat() if end_before else None,
            "offset": offset,
            "limit": limit,
            "total": total,
            "total_is_lower_bound": saturated,
            "has_more": offset + limit < total,
            "scanned": len(raw_rows),
            "scan_cap": KALSHI_SCAN,
            "liquidity_floor_removed": removed["liquidity"],
            "liquidity_unknown": removed["liquidity_unknown"],
            "end_window_removed": removed["end"],
            "min_liquidity_usd": min_liq,
            "rows": table_rows,
            "markets": page,
            "series": [],
            "surface": [],
            "cards": [
                {"key": "market_count", "label": "Markets", "value": total},
                {"key": "total_liquidity_usd", "label": "Liquidity", "value": total_liquidity, "unit": "USD"},
                {"key": "top_market", "label": "Top Market", "value": _short(top_market)},
                {"key": "data_mode", "label": "Mode", "value": "delayed_reference" if live else "cached_snapshot"},
                {"key": "as_of", "label": "As of", "value": as_of},
            ],
            "as_of": as_of,
            "market_count": total,
            "total_liquidity_usd": total_liquidity,
            "top_market": top_market,
            "methodology": (
                "POLY reads Kalshi's public markets endpoint (no key). status=open, closed and resolved map to "
                "Kalshi's open, closed and settled filters; all sends none. Yes and No prices are dollar quotes "
                "in [0, 1]: the bid/ask mid when both sides quote, otherwise the last trade. A missing No quote "
                "is derived as 1 minus the Yes price and labelled derived_from_yes. Volume is contracts traded, "
                "not USD. Liquidity is Kalshi's dollar liquidity figure where published; markets without one are "
                "kept by the floor and counted."
            ),
            "field_dictionary": {
                "market_id": "Kalshi market ticker.",
                "question": "Market title.",
                "outcome": "YES or NO.",
                "price": "Dollar quote in [0, 1].",
                "implied_prob": "price * 100 (percent).",
                "price_basis": "mid, last_trade or derived_from_yes.",
                "liquidity_usd": "Kalshi liquidity in dollars, null when not published.",
                "volume": "Contracts traded (not USD).",
                "end_date": "Market close time.",
                "source": "kalshi_trade_api.",
            },
        },
        sources=["kalshi"],
        warnings=warnings,
        metadata={"exchange": "kalshi", "query": query, "matched": total,
                  "fetched": len(raw_rows), "limit": limit, "offset": offset,
                  "min_liquidity_usd": min_liq, "scan_cap": KALSHI_SCAN, "sort": sort},
    )


KALSHI_SCAN = 400


async def _fetch_gamma_markets(
    query: Any, *, limit: int, active: bool | None, closed: bool | None, min_liquidity: float = 0,
    tag_id: int | None = None, offset: int = 0, order: str = "volume24hr", ascending: bool = False,
) -> list[dict[str, Any]]:
    """Fetch live markets from the keyless Polymarket Gamma API."""
    from showme.providers._http import get_client
    from showme.engine.data_sources.alt.polymarket_adapter import fetch_markets

    client = await get_client()
    return await fetch_markets(client, query, limit=limit, active=active, closed=closed,
                               tag_id=tag_id, min_liquidity=min_liquidity, offset=offset,
                               order=order, ascending=ascending)


async def _fetch_gamma_events(
    query: Any, *, limit: int, active: bool | None, closed: bool | None, tag_id: int | None = None,
    order: str = "volume24hr", ascending: bool = False,
) -> list[dict[str, Any]]:
    """Gamma events (mode=events). A topic query uses public-search events."""
    from showme.providers._http import get_client
    from showme.engine.data_sources.alt.polymarket_adapter import fetch_events, search_events_by_topic

    client = await get_client()
    if query and str(query).strip():
        return await search_events_by_topic(client, str(query), target=limit, active=active, closed=closed)
    return await fetch_events(client, active=active, closed=closed, limit=limit, tag_id=tag_id,
                              order=order, ascending=ascending)


async def _load_tags(adapter: Any) -> list[dict[str, Any]]:
    """Gamma tag catalogue, cached in-process for an hour."""
    now = time.monotonic()
    if _tag_cache["rows"] is not None and now - _tag_cache["at"] < _TAG_TTL_S:
        return list(_tag_cache["rows"])
    if adapter is not None and hasattr(adapter, "tags"):
        rows = await adapter.tags()
    else:
        from showme.providers._http import get_client
        from showme.engine.data_sources.alt.polymarket_adapter import fetch_tags

        rows = await fetch_tags(await get_client())
    _tag_cache["at"] = now
    _tag_cache["rows"] = list(rows)
    return list(rows)


def _outage_result(code: str, query: Any, detail: str, provider_errors: list[str] | None = None) -> FunctionResult:
    return FunctionResult(
        code=code,
        instrument=None,
        data=_fallback_markets(query, reason=detail),
        sources=["polymarket"],
        warnings=[
            "Polymarket Gamma feed unavailable; showing no markets rather than fabricated odds."
        ],
        metadata={"provider_errors": (provider_errors or []) + [detail], "query": query},
    )


def _matches_query(row: dict[str, Any], query: Any) -> bool:
    """All-words text match. Not applied to search results (see execute)."""
    q = str(query or "").strip().lower()
    if not q:
        return True
    hay = " ".join(
        str(row.get(k) or "")
        for k in ("question", "title", "slug", "description", "groupItemTitle")
    ).lower()
    return all(token in hay for token in q.split())


def _expand_outcome_rows(markets: list[dict[str, Any]]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for m in markets:
        outcomes = [s.strip() for s in str(m.get("outcomes") or "").split(",") if s.strip()]
        prices = [_to_float(s) for s in str(m.get("outcome_prices") or "").split(",")]
        if not outcomes:
            continue
        for outcome, price in zip(outcomes, prices, strict=False):
            if price is None:
                continue
            is_yes = outcome.strip().lower() in {"yes", "up", "true"}
            rows.append(
                {
                    "market_id": m.get("slug"),
                    "question": m.get("question"),
                    "outcome": outcome,
                    "price": price,
                    "implied_prob": round(price * 100.0, 6),
                    # Gamma oneDayPriceChange is the YES-token move; gap when absent.
                    "change_24h": m.get("change_24h") if is_yes else None,
                    "liquidity_usd": m.get("liquidity"),
                    "volume": m.get("volume"),
                    "end_date": m.get("end_date"),
                    "source": "polymarket_gamma",
                }
            )
    return rows


def _shape_event(event: dict[str, Any]) -> dict[str, Any]:
    """One Gamma event, with its open sub-markets as labelled outcomes."""
    subs: list[dict[str, Any]] = []
    for m in event.get("markets") or []:
        if not isinstance(m, dict) or m.get("closed") is True:
            continue
        shaped = _shape_market(m)
        label = str(m.get("groupItemTitle") or m.get("question") or m.get("slug") or "").strip()
        subs.append({
            "label": label or "—",
            "question": m.get("question"),
            "slug": m.get("slug"),
            "outcomes": shaped["outcomes"],
            "outcome_prices": shaped["outcome_prices"],
            "yes_price": shaped["yes_price"],
            "no_price": shaped["no_price"],
            "volume": shaped["volume"],
        })
    priced = [s for s in subs if s["yes_price"] is not None]
    leader = max(priced, key=lambda s: s["yes_price"], default=None)
    # Only the leading sub-markets travel with the event. A 100-outcome event
    # would otherwise add 100 table rows; sub_market_count keeps the full size.
    leaders = sorted(priced, key=lambda s: s["yes_price"], reverse=True)[:EVENT_LEADERS]
    tags = event.get("tags") if isinstance(event.get("tags"), list) else []
    category = next((t.get("label") for t in tags if isinstance(t, dict) and t.get("label")), None)
    slug = event.get("slug") or str(event.get("id") or "")
    return {
        "slug": slug,
        "question": event.get("title") or slug,
        "kind": "event",
        "url": f"https://polymarket.com/event/{slug}" if slug else None,
        "volume": _to_float(event.get("volume")),
        "liquidity": _to_float(event.get("liquidity")),
        "end_date": event.get("endDate"),
        "start_date": event.get("startDate"),
        "active": event.get("active"),
        "closed": event.get("closed"),
        "resolved": False,
        "uma_resolution_status": None,
        "category": category,
        "change_24h": None,
        "yes_price": None,
        "no_price": None,
        "best_outcome": leader["label"] if leader else None,
        "best_price": leader["yes_price"] if leader else None,
        "outcomes": "",
        "outcome_prices": "",
        "sub_market_count": len(subs),
        "sub_markets": leaders,
        "source_mode": "polymarket_gamma_event",
    }


def _event_rows(event: dict[str, Any]) -> list[dict[str, Any]]:
    """Outcome rows for an event: a binary event keeps Yes/No; a grouped event lists its leading sub-markets.

    The rows carry ``sub_market_count`` (the event's full open size) so the table can
    say how many outcomes were not listed.
    """
    subs = event.get("sub_markets") or []
    count = int(event.get("sub_market_count") or len(subs))
    rows: list[dict[str, Any]] = []
    base = {
        "market_id": event.get("slug"),
        "question": event.get("question"),
        "liquidity_usd": event.get("liquidity"),
        "volume": event.get("volume"),
        "end_date": event.get("end_date"),
        "source": "polymarket_gamma",
        "kind": "event",
        "sub_market_count": count,
    }
    if count == 1 and subs and subs[0].get("yes_price") is not None:
        sub = subs[0]
        for outcome, price in (("Yes", sub.get("yes_price")), ("No", sub.get("no_price"))):
            if price is None:
                continue
            rows.append({**base, "outcome": outcome, "price": price, "implied_prob": round(price * 100.0, 6),
                         "sub_market": sub.get("slug")})
        return rows
    for sub in subs:
        price = sub.get("yes_price")
        if price is None:
            continue
        rows.append({**base, "outcome": sub.get("label"), "price": price,
                     "implied_prob": round(price * 100.0, 6), "sub_market": sub.get("slug")})
    return rows


def _fallback_markets(query: Any, reason: str | None = None) -> dict[str, Any]:
    detail = reason or "feed unavailable"
    return {
        "status": "provider_unavailable",
        "data_mode": "not_configured",
        "reason": f"Prediction market feed unavailable{f' for {query}' if query else ''}: {detail}",
        "rows": [],
        "markets": [],
        "total": 0,
        "cards": [
            {"key": "data_mode", "label": "Mode", "value": "not_configured"},
        ],
        "methodology": (
            "POLY reads the keyless Polymarket Gamma /markets endpoint. This response indicates a real "
            "network outage reaching gamma-api.polymarket.com — no odds are fabricated."
        ),
        "field_dictionary": {},
        "next_actions": [
            "Check network access to gamma-api.polymarket.com or reduce the search query.",
        ],
    }


def _shape_market(row: dict[str, Any]) -> dict[str, Any]:
    outcomes = _parse_jsonish(row.get("outcomes"))
    prices = [_to_float(item) for item in _parse_jsonish(row.get("outcomePrices"))]
    pairs = [
        {"outcome": str(outcome), "price": price}
        for outcome, price in zip(outcomes, prices, strict=False)
        if price is not None
    ]
    best = max(pairs, key=lambda item: item["price"], default={})
    yes_price = None
    no_price = None
    for item in pairs:
        label = item["outcome"].lower()
        if label in {"yes", "up", "true"} and yes_price is None:
            yes_price = item["price"]
        if label in {"no", "down", "false"} and no_price is None:
            no_price = item["price"]
    category = row.get("category")
    if isinstance(category, dict):
        category = category.get("label") or category.get("name") or category.get("slug")
    return {
        "slug": row.get("slug"),
        "volume": _to_float(row.get("volume")),
        "liquidity": _to_float(row.get("liquidity")),
        "yes_price": yes_price,
        "no_price": no_price,
        "change_24h": _to_float(row.get("oneDayPriceChange")),
        "best_outcome": best.get("outcome"),
        "best_price": best.get("price"),
        "outcomes": ", ".join(map(str, outcomes[:6])),
        # An empty slot keeps each price aligned with its outcome label (a dropped
        # slot would shift every later price onto the wrong outcome).
        "outcome_prices": ", ".join("" if price is None else str(price) for price in prices[:6]),
        "end_date": row.get("endDate"),
        "start_date": row.get("startDate") or row.get("createdAt"),
        "active": row.get("active"),
        "closed": row.get("closed"),
        "uma_resolution_status": row.get("umaResolutionStatus"),
        "resolved": str(row.get("umaResolutionStatus") or "").strip().lower() == "resolved",
        "category": category,
        "source_mode": "polymarket_gamma",
    }


def _order_rows(rows: list[dict[str, Any]], sort: str) -> list[dict[str, Any]]:
    """Sort filtered rows. A row without the sort key goes last, never zero."""
    if sort == "closes":
        return _ordered(rows, lambda m: _ts(m.get("end_date")), reverse=False)
    if sort == "date":
        return _ordered(rows, lambda m: _ts(m.get("start_date")), reverse=True)
    if sort == "liquidity":
        return _ordered(rows, lambda m: m.get("liquidity"), reverse=True)
    if sort == "prob":
        return _ordered(rows, lambda m: m.get("best_price"), reverse=True)
    return _ordered(rows, lambda m: m.get("volume"), reverse=True)


def _ordered(rows: list[dict[str, Any]], key, *, reverse: bool) -> list[dict[str, Any]]:
    present = [r for r in rows if key(r) is not None]
    absent = [r for r in rows if key(r) is None]
    present.sort(key=key, reverse=reverse)
    return present + absent


def _ts(value: Any) -> float | None:
    dt = _parse_dt(value)
    return dt.timestamp() if dt is not None else None


def _parse_dt(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except Exception:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def _parse_end_before(value: Any) -> tuple[datetime | None, str | None]:
    """YYYY-MM-DD -> end of that UTC day. Blank is no window; a bad value is a disclosed warning."""
    text = str(value or "").strip()
    if not text:
        return None, None
    try:
        day = datetime.strptime(text[:10], "%Y-%m-%d")
    except ValueError:
        return None, f"end_before must be YYYY-MM-DD; the end-date window was ignored ({text!r})."
    return (day.replace(tzinfo=timezone.utc) + timedelta(days=1) - timedelta(seconds=1)), None


def _parse_jsonish(value: Any) -> list[Any]:
    if isinstance(value, list):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
            return parsed if isinstance(parsed, list) else []
        except Exception:
            return [part.strip() for part in value.strip("[]").split(",") if part.strip()]
    return []


def _to_float(value: Any) -> float | None:
    """Finite float or None. NaN and infinity are gaps: they must never reach the JSON payload."""
    try:
        if value is None or value == "":
            return None
        out = float(value)
    except (TypeError, ValueError):
        return None
    return round(out, 6) if math.isfinite(out) else None


def _float_or(value: Any, default: float) -> float:
    try:
        out = float(value)
    except (TypeError, ValueError):
        return default
    return out if math.isfinite(out) and out > 0 else default


def _unknown_liquidity_warning(count: int, min_liq: float) -> str:
    if min_liq:
        return f"{count} markets publish no liquidity figure and were kept by the floor."
    return f"{count} markets publish no liquidity figure; the total liquidity does not include them."


def _is_past(value: Any) -> bool:
    dt = _parse_dt(value)
    return dt is not None and dt < datetime.now(timezone.utc)


def _short(value: Any) -> str:
    text = str(value or "")
    return text if len(text) <= 48 else text[:45] + "..."


def _int(value: Any, default: int) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in {"1", "true", "yes", "on"}
