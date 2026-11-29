"""ERN — Earnings calendar (Awareness corporate calendar)."""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.functions.calendar._common import (
    aw_get,
    calendar_freshness,
    row_families,
    calendar_metadata,
    calendar_status,
    aw_freshness,
    with_dataset_freshness,
    data_meta,
    earnings_date_status,
    earnings_extras,
    iso_day,
    parse_csv,
    parse_day,
    parse_float,
    parse_int,
    unavailable_result,
    utc_today,
)

# Providers an earnings answer relies on: the US earnings pipelines, plus KAP's expected reports for .IS rows.
# Same sets as the earnings entries of _US_PROVIDERS_BY_TYPE and _KAP_PROVIDERS_BY_TYPE in _common.py.
_EARNINGS_PROVIDERS = frozenset({
    "corp.zacks", "corp.yahoo", "corp.sec_earnings", "corp.reconcile", "corp.nasdaq",
    "corp.alphavantage", "corp.finnhub", "corp.kap_expected",
})

_TIME_OF_DAY = {
    "bmo": "bmo",
    "pre-market": "bmo",
    "premarket": "bmo",
    "amc": "amc",
    "after-hours": "amc",
    "afterhours": "amc",
}


def _time_of_day(raw: Any) -> str:
    return _TIME_OF_DAY.get(str(raw or "").strip().lower(), "unknown")


def _norm_symbol(value: Any) -> str:
    return str(value or "").strip().upper().replace(".", "-")


def _market_cap_usd(fields: dict[str, Any]) -> float | None:
    """Market cap in USD: Nasdaq's ``market_cap`` (USD), else Zacks's ``market_cap_musd`` (millions of USD)."""
    direct = parse_float(fields.get("market_cap"))
    if direct is not None:
        return direct
    millions = parse_float(fields.get("market_cap_musd"))
    return millions * 1_000_000 if millions is not None else None


def _earning_row(item: dict[str, Any], watch: set[str]) -> dict[str, Any]:
    fields = item.get("fields") or {}
    symbol = str(item.get("symbol") or "").strip().upper()
    # KAP (Borsa Istanbul) gives the legal filing deadline, not the day the company will report.
    kap = fields.get("source_kind") == "kap_expected_report"
    row = {
        "date": item.get("date"),
        "time_of_day": _time_of_day(item.get("time_of_day")),
        "symbol": symbol,
        "company": item.get("company"),
        "eps_estimate": fields.get("eps_estimate"),
        "num_estimates": fields.get("num_estimates"),
        "fiscal_quarter": fields.get("fiscal_quarter"),
        "market_cap": _market_cap_usd(fields),
        "last_year_eps": fields.get("last_year_eps"),
        "last_year_report_date": fields.get("last_year_report_date"),
        "status": item.get("status"),
        "date_kind": "deadline" if kap else "report_date",
        # How far the date can be trusted: conflict, unconfirmed, confirmed, reported, deadline or unstated.
        "date_status": earnings_date_status(item, kap=kap),
        "report_period": fields.get("period"),
        "deadline_window_start": fields.get("window_start"),
        "in_watchlist": _norm_symbol(symbol) in watch,
        "sources": item.get("sources") or [],
    }
    # v2 earnings fields, passed through as Awareness states them (None when Awareness did not state them).
    row.update(earnings_extras(item))
    return row


@FunctionRegistry.register
class ERNFunction(BaseFunction):
    code = "ERN"
    name = "Earnings Calendar"
    asset_classes = ()
    category = "macro"
    description = (
        "Upcoming and recent company earnings dates with BMO/AMC timing, EPS consensus, "
        "estimate count and market cap, from the Awareness corporate calendar."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        today = utc_today()
        start = parse_day(params.get("from")) or today
        days = parse_int(params.get("days"), default=7, floor=1, ceiling=30)
        end = start + timedelta(days=days)
        symbols = parse_csv(params.get("symbols"))
        min_market_cap = parse_float(params.get("min_market_cap"))
        time_filter = str(params.get("time_of_day") or "").strip().lower()
        if time_filter not in {"", "bmo", "amc"}:
            time_filter = ""

        query: dict[str, Any] = {"from": iso_day(start), "to": iso_day(end), "types": "earnings"}
        if symbols:
            query["symbols"] = ",".join(symbols)
        calendar, error = await aw_get(self, "/calendar/corporate", query)
        if error is not None or calendar is None:
            return unavailable_result("ERN", None, error or "awareness returned no response")

        watch_resp, watch_error = await aw_get(self, "/watchlist")
        watch = {_norm_symbol(sym) for sym in (watch_resp.data if watch_resp and isinstance(watch_resp.data, list) else [])}
        # A failed watchlist call never hides rows: every in_watchlist flag is false, and the warning says so.
        warnings: list[str] = []
        if watch_error:
            warnings.append(f"watchlist unavailable: in_watchlist is false for every row ({watch_error})")

        rows = [_earning_row(item, watch) for item in calendar.data if isinstance(item, dict)]
        # Rows are never dropped for their date state; they are labelled and the count is reported.
        for label, count in (
            ("conflicting provider dates (date_status=conflict)", sum(r["date_status"] == "conflict" for r in rows)),
            ("unconfirmed dates (date_status=unconfirmed)", sum(r["date_status"] == "unconfirmed" for r in rows)),
            ("stale provider data (stale=true)", sum(r.get("stale") is True for r in rows)),
        ):
            if count:
                warnings.append(f"{count} row(s) with {label}: not shown as confirmed")
        dropped_unknown_cap = 0
        if min_market_cap is not None:
            # A row with no market cap cannot pass a cap floor, so it is dropped; the count is reported, not hidden.
            dropped_unknown_cap = sum(1 for row in rows if parse_float(row.get("market_cap")) is None)
            rows = [row for row in rows if (parse_float(row.get("market_cap")) or 0.0) >= min_market_cap]
            if dropped_unknown_cap:
                warnings.append(
                    f"min_market_cap: {dropped_unknown_cap} row(s) with no market cap were dropped"
                )
        if time_filter:
            rows = [row for row in rows if row["time_of_day"] == time_filter]
        rows.sort(key=lambda row: (str(row.get("date") or ""), -(parse_float(row.get("market_cap")) or 0.0)))

        by_day: dict[str, int] = {}
        for row in rows:
            day = str(row.get("date") or "")
            by_day[day] = by_day.get(day, 0) + 1

        responses = [calendar] + ([watch_resp] if watch_resp is not None else [])
        # Freshness is judged on the calendar answer only; the watchlist is not an earnings source.
        # Scoped to the earnings providers, so an unrelated provider's outage does not flip data_mode.
        fresh = calendar_freshness([calendar], providers=_EARNINGS_PROVIDERS,
                                    row_families=row_families(calendar.data or []))
        warnings.extend(fresh.warnings)
        meta = data_meta(responses)
        dataset_fresh = await aw_freshness(self, "corp")
        status, reason = calendar_status(bool(rows), fresh)
        result = FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": status,
                "reason": reason,
                "freshness": fresh.freshness,
                "dataset_freshness": dataset_fresh,
                "rows": rows,
                "by_day": by_day,
                "count": len(rows),
                "watchlist_count": sum(1 for row in rows if row["in_watchlist"]),
                "filters": {
                    "from": iso_day(start),
                    "to": iso_day(end),
                    "days": days,
                    "symbols": symbols,
                    "min_market_cap": min_market_cap,
                    "time_of_day": time_filter or None,
                    "dropped_unknown_market_cap": dropped_unknown_cap,
                },
                "meta": meta,
                "methodology": (
                    "ERN lists scheduled earnings reports from the Awareness corporate calendar for the "
                    "requested window. time_of_day is bmo (before market open), amc (after market close) or "
                    "unknown when the provider did not state it. Rows sort by date, then market cap "
                    "descending. in_watchlist marks symbols on the Awareness watchlist; if the watchlist call fails, "
                    "every in_watchlist is false and a warning says so. min_market_cap is an absolute USD floor; rows "
                    "with no market cap are dropped by that filter and counted in a warning. Nothing is estimated. "
                    "Borsa Istanbul rows come from KAP's expected financial reports: date_kind=deadline means the "
                    "row is dated on the legal filing deadline (status estimated), not a confirmed report day, "
                    "and it carries no EPS consensus. date_status says how far the date can be trusted: "
                    "reported (the report is out), confirmed (Awareness states the date is confirmed), "
                    "unconfirmed (Awareness has not confirmed it), conflict (providers disagree on the date; "
                    "date_sources lists each provider's date), deadline (KAP legal filing deadline) or unstated. "
                    "A row is never shown as confirmed unless Awareness says so. eps_actual, eps_surprise and "
                    "eps_surprise_pct come from Awareness only; revenue_* and eps_estimate_low/high are shown "
                    "as Awareness states them, null when absent. sec_url and reported_at come from the SEC filing "
                    "when one exists. The include_listed flag belongs to IPO, not ERN."
                ),
                "field_dictionary": {
                    "eps_estimate": "Consensus EPS estimate for the reported quarter.",
                    "eps_estimate_low": "Low end of the analyst EPS estimate range, when Awareness states it.",
                    "eps_estimate_high": "High end of the analyst EPS estimate range, when Awareness states it.",
                    "eps_actual": "Reported EPS, once the report is out (Awareness).",
                    "eps_surprise": "Reported EPS minus consensus, as Awareness states it.",
                    "eps_surprise_pct": "EPS surprise percent as Awareness states it.",
                    "revenue_estimate": "Consensus revenue estimate, when Awareness states it.",
                    "revenue_actual": "Reported revenue, when Awareness states it.",
                    "date_status": "Trust level of the date: reported, confirmed, unconfirmed, conflict, deadline or unstated.",
                    "date_confirmed": "True or false when Awareness states it; null when it did not.",
                    "date_sources": "Each provider's date for this report, keyed by provider.",
                    "date_conflict": "Set when providers disagree on the report date.",
                    "stale": "True when a provider behind this row is stale.",
                    "field_sources": "Source of each earnings field, keyed by field name.",
                    "sec_url": "SEC filing link behind the report, when one exists.",
                    "reported_at": "Timestamp the report was published, when Awareness states it.",
                    "num_estimates": "Number of analyst estimates behind the consensus.",
                    "market_cap": "Market capitalisation reported by the provider (USD).",
                    "last_year_eps": "EPS reported for the same quarter last year.",
                },
                "next_actions": _next_actions(bool(rows), status),
            },
            sources=["awareness:corporate"] + (["awareness:watchlist"] if watch_resp is not None else []),
            warnings=warnings,
            metadata=calendar_metadata(responses, fresh, has_rows=bool(rows), provider_errors=warnings,
                                       extra={"requested_days": days}, providers=_EARNINGS_PROVIDERS),
        )
        return with_dataset_freshness(result)


def _next_actions(has_rows: bool, status: str) -> list[str]:
    if has_rows:
        return []
    if status == "provider_unavailable":
        return ["Retry when the Awareness corporate calendar provider recovers."]
    return ["Widen the window with days or from."]
