"""CACS — Market-wide corporate-action calendar: dividends and splits, ex-date ordered (Awareness).

One Awareness call to ``/calendar/corporate`` for the window and types. US rows come from Zacks, Borsa Istanbul
(.IS) rows from KAP. Nothing is estimated: a missing amount, yield, market cap or ratio stays null.
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.functions.calendar._common import (
    aw_freshness,
    aw_get,
    calendar_freshness,
    calendar_metadata,
    calendar_status,
    data_meta,
    iso_day,
    parse_csv,
    parse_float,
    parse_int,
    relied_market_providers,
    row_families,
    row_provider,
    split_terms,
    unavailable_result,
    utc_today,
    with_dataset_freshness,
)

_TYPES = ("dividend", "split")
_MARKETS = ("all", "us", "tr")
_KAP_SUFFIX = ".IS"
_LIMIT_MAX = 5000
_METHODOLOGY = (
    "CACS lists the market-wide corporate-action calendar from the Awareness corporate calendar: dividends "
    "(by ex-date) and splits, for the window and types asked. US rows come from Zacks (corp.zacks_actions; a row "
    "Nasdaq also had keeps Nasdaq's record and announcement dates). Borsa Istanbul (.IS) rows come from KAP "
    "(corp.kap_detail): dividends and bonus issues, sparse until a disclosure states a date. A split's value "
    "is new shares per old share (ratio_first / ratio_second for every provider); factor shows it as text "
    "(1-for-19, 3-for-2, 1.05-for-1) and kind is forward or reverse. Rows sort by date, then market cap "
    "descending (missing last). A row with no amount, yield, market cap or ratio is still listed, with that "
    "value null. Nothing is estimated."
)
_FIELD_DICTIONARY = {
    "type": "dividend or split.",
    "date": "Ex-date for a dividend; the split date for a split.",
    "status": "Awareness status of the row (confirmed, scheduled, completed, ...).",
    "provider": "Provider the row came from (Zacks, KAP, ...).",
    "url": "First source link of the row, when it is an http(s) link.",
    "amount": "Cash dividend per share, as published.",
    "currency": "Currency of the amount: USD for US rows, TRY for KAP rows, unless the row states another.",
    "yield_pct": "Annual dividend yield in percent, as the provider states it.",
    "pay_date": "Dividend payment date, when stated.",
    "record_date": "Dividend record date, when stated.",
    "net_amount": "Net dividend per share after withholding, when stated (KAP).",
    "market_cap_musd": "Market capitalisation in millions of USD, when stated.",
    "ratio": "Split ratio as the provider writes it (Zacks '1.05:1', Nasdaq '1:40').",
    "new_per_old": "New shares per old share (ratio_first / ratio_second).",
    "kind": "Split direction: forward or reverse.",
    "factor": "Split factor as text: 1-for-N, A-for-B, or the value when no small pair fits.",
}


def _first_http_url(item: dict[str, Any]) -> str | None:
    for source in item.get("sources") or []:
        if isinstance(source, dict):
            url = str(source.get("url") or "").strip()
            if url.lower().startswith(("http://", "https://")):
                return url
    return None


def _is_kap(symbol: str, provider: str | None) -> bool:
    return symbol.endswith(_KAP_SUFFIX) or (provider or "").startswith("corp.kap") or provider == "kap"


def _cacs_row(item: dict[str, Any]) -> dict[str, Any] | None:
    kind = str(item.get("type") or "").strip().lower()
    if kind not in _TYPES:
        return None
    fields = item.get("fields") if isinstance(item.get("fields"), dict) else {}
    symbol = str(item.get("symbol") or "").strip().upper()
    provider = row_provider(item)
    row: dict[str, Any] = {
        "type": kind,
        "symbol": symbol,
        "company": item.get("company"),
        "date": str(item.get("date") or "")[:10] or None,
        "status": item.get("status"),
        "provider": provider,
        "url": _first_http_url(item),
    }
    if kind == "dividend":
        currency = fields.get("currency") or item.get("currency")
        row.update({
            "amount": parse_float(fields.get("amount")),
            "currency": str(currency) if currency else ("TRY" if _is_kap(symbol, provider) else "USD"),
            "yield_pct": parse_float(fields.get("yield_pct")),
            "pay_date": fields.get("pay_date"),
            "record_date": fields.get("record_date"),
            "net_amount": parse_float(fields.get("net_amount")),
            "market_cap_musd": parse_float(fields.get("market_cap_musd")),
        })
        return row
    terms = split_terms(fields)
    row.update({
        "ratio": fields.get("ratio"),
        "new_per_old": terms["new_per_old"],
        "kind": terms["kind"],
        "factor": terms["factor"],
        "market_cap_musd": parse_float(fields.get("market_cap_musd")),
    })
    return row


def _sort_key(row: dict[str, Any]) -> tuple[Any, ...]:
    cap = row.get("market_cap_musd")
    return (str(row.get("date") or ""), 0 if cap is not None else 1, -(cap or 0.0))


def _by_day(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    days: dict[str, dict[str, Any]] = {}
    for row in rows:
        day = str(row.get("date") or "")
        bucket = days.setdefault(day, {"date": day or None, "dividends": 0, "splits": 0})
        bucket["dividends" if row["type"] == "dividend" else "splits"] += 1
    return [days[key] for key in sorted(days)]


@FunctionRegistry.register
class CACSFunction(BaseFunction):
    code = "CACS"
    name = "Corporate Action Calendar"
    asset_classes = ()
    category = "macro"
    description = (
        "Market-wide dividend and split calendar by ex-date: US dividends and splits from Zacks, Borsa Istanbul "
        "dividends and bonus issues from KAP, with yield, pay date, market cap and split factor."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        today = utc_today()
        days_ahead = parse_int(params.get("days_ahead"), default=14, floor=1, ceiling=60)
        days_back = parse_int(params.get("days_back"), default=0, floor=0, ceiling=30)
        window = {"from": iso_day(today - timedelta(days=days_back)), "to": iso_day(today + timedelta(days=days_ahead))}
        requested = [t for t in (str(x).lower() for x in parse_csv(params.get("types"), upper=False)) if t in _TYPES]
        types = requested or list(_TYPES)
        market = str(params.get("market") or "all").strip().lower()
        if market not in _MARKETS:
            market = "all"
        min_cap = parse_float(params.get("min_market_cap_musd"))
        watch_raw = parse_csv(params.get("watchlist"))
        watchlist = set(watch_raw)
        limit = parse_int(params.get("limit"), default=500, floor=1, ceiling=_LIMIT_MAX)

        calendar, error = await aw_get(self, "/calendar/corporate", {
            **window, "types": ",".join(types), "limit": _LIMIT_MAX,
        })
        if calendar is None:
            return unavailable_result("CACS", None, error or "awareness returned no response")

        shaped = [row for row in (_cacs_row(item) for item in calendar.data or [] if isinstance(item, dict)) if row]
        matched = [row for row in shaped if _in_market(row, market) and _in_watchlist(row, watchlist)]
        dropped_no_cap = 0
        if min_cap is not None and min_cap > 0:
            # A floor of zero or less means no floor: nothing is dropped. Under a real floor, a row with no
            # market cap cannot pass it: it is dropped, and the count is reported.
            dropped_no_cap = sum(1 for row in matched if row.get("market_cap_musd") is None)
            matched = [row for row in matched if (row.get("market_cap_musd") or 0.0) >= min_cap]
        matched.sort(key=_sort_key)
        rows = matched[:limit]

        relied = relied_market_providers(types, market)
        fresh = calendar_freshness([calendar], providers=relied, row_families=row_families(calendar.data or []))
        warnings: list[str] = list(fresh.warnings)
        if dropped_no_cap:
            warnings.append(f"min_market_cap_musd: {dropped_no_cap} row(s) with no market cap were dropped")
        if len(matched) > limit:
            warnings.append(f"{len(matched) - limit} row(s) beyond limit={limit} were not returned")
        status, reason = calendar_status(bool(rows), fresh)
        counts = {
            "dividend": sum(1 for row in rows if row["type"] == "dividend"),
            "split": sum(1 for row in rows if row["type"] == "split"),
        }
        result = FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": status,
                "reason": reason,
                "rows": rows,
                "by_day": _by_day(rows),
                "counts": counts,
                "matched": len(matched),
                "truncated": len(matched) > limit,
                "filters": {
                    **window,
                    "days_back": days_back,
                    "days_ahead": days_ahead,
                    "types": types,
                    "market": market,
                    "min_market_cap_musd": min_cap,
                    "watchlist": watch_raw or None,
                    "limit": limit,
                    "dropped_no_market_cap": dropped_no_cap,
                },
                "freshness": fresh.freshness,
                "meta": data_meta([calendar]),
                "dataset_freshness": await aw_freshness(self, "corp"),
                "methodology": _METHODOLOGY,
                "field_dictionary": _FIELD_DICTIONARY,
                "next_actions": [] if rows else [
                    "Widen days_ahead or days_back, or lower min_market_cap_musd, then Run."
                ],
            },
            sources=["awareness:corporate"],
            warnings=warnings,
            metadata=calendar_metadata(
                [calendar], fresh, has_rows=bool(rows), provider_errors=warnings,
                extra={"types": types, "market": market}, providers=relied,
            ),
        )
        return with_dataset_freshness(result)


def _in_market(row: dict[str, Any], market: str) -> bool:
    if market == "tr":
        return str(row.get("symbol") or "").endswith(_KAP_SUFFIX)
    if market == "us":
        return not str(row.get("symbol") or "").endswith(_KAP_SUFFIX)
    return True


def _in_watchlist(row: dict[str, Any], watchlist: set[str]) -> bool:
    return not watchlist or str(row.get("symbol") or "") in watchlist
