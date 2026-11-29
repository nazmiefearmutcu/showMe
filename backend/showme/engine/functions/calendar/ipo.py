"""IPO — IPO calendar: priced, upcoming, filed and withdrawn offerings (Awareness)."""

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
    iso_day,
    parse_bool,
    parse_day,
    parse_int,
    unavailable_result,
    utc_today,
)

SECTIONS = ("priced", "upcoming", "filed", "withdrawn")
# The Awareness providers behind the ipo calendar. A Yahoo or KAP outage is not an IPO outage.
IPO_PROVIDERS = frozenset({"corp.sec_ipo", "corp.nasdaq"})
# Scheduled statuses: upcoming only while the row's date is today or later (UTC).
_SCHEDULED_STATUSES = frozenset({"scheduled", "expected", "upcoming"})
_STATUS_TO_SECTION = {
    "priced": "priced",
    "withdrawn": "withdrawn",
    "filed": "filed",
}
# A closed SEC deal (never priced within 365 days, or superseded). It is a known status, not an unrecognised one.
_CLOSED_STATUS = "unconfirmed"
_WARNING_NAME_LIMIT = 5


def _section_for_ipo(item: dict[str, Any]) -> str | None:
    """Known statuses only: an unrecognised status (postponed, cancelled, ...) is not guessed as upcoming."""
    return _STATUS_TO_SECTION.get(str(item.get("status") or "").strip().lower())


def _first_source_url(item: dict[str, Any]) -> str | None:
    for source in item.get("sources") or []:
        if isinstance(source, dict) and source.get("url"):
            return str(source["url"])
    return None


def _row(item: dict[str, Any], section: str) -> dict[str, Any]:
    fields = item.get("fields") or {}
    return {
        "date": item.get("date"),
        "symbol": item.get("symbol"),
        "company": item.get("company"),
        "exchange": item.get("exchange"),
        "price": fields.get("price"),
        "price_range": fields.get("price_range") or fields.get("range"),
        "shares_offered": fields.get("shares_offered") or fields.get("shares"),
        "deal_size_usd": fields.get("deal_size_usd") or fields.get("deal_size"),
        "status": section,
        "form": fields.get("form"),
        "sources": item.get("sources") or [],
        "spac": fields.get("spac"),
        "listed_issuer": fields.get("listed_issuer"),
        "amended_at": fields.get("amended_at"),
        "closed_reason": fields.get("closed_reason"),
        "cik": fields.get("cik"),
        "url": _first_source_url(item),
    }


def _row_name(row: dict[str, Any]) -> str:
    return str(row.get("symbol") or row.get("company") or "(unnamed)")


def _date_passed_warning(rows: list[dict[str, Any]]) -> str:
    shown = ", ".join(f"{_row_name(row)} {row['date']}" for row in rows[:_WARNING_NAME_LIMIT])
    more = f", and {len(rows) - _WARNING_NAME_LIMIT} more" if len(rows) > _WARNING_NAME_LIMIT else ""
    noun = "IPO" if len(rows) == 1 else "IPOs"
    return (
        f"{len(rows)} {noun} scheduled before today ({shown}{more}) has no priced or withdrawn update "
        "from its source; left out of upcoming"
    )


def _undated_warning(items: list[dict[str, Any]]) -> str:
    shown = ", ".join(_row_name(item) for item in items[:_WARNING_NAME_LIMIT])
    more = f", and {len(items) - _WARNING_NAME_LIMIT} more" if len(items) > _WARNING_NAME_LIMIT else ""
    noun = "IPO" if len(items) == 1 else "IPOs"
    return (
        f"{len(items)} {noun} scheduled without a date ({shown}{more}) left out of upcoming: "
        "the source gives no date to place them by"
    )


@FunctionRegistry.register
class IPOFunction(BaseFunction):
    code = "IPO"
    name = "IPO Calendar"
    asset_classes = ()
    category = "macro"
    description = (
        "IPO calendar: recently priced, upcoming, newly filed (S-1/F-1) and withdrawn offerings "
        "from the Awareness ipo calendar (SEC EDGAR pipeline and frozen Nasdaq rows)."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        today = utc_today()
        days_back = parse_int(params.get("days_back"), default=30, floor=0, ceiling=365)
        days_ahead = parse_int(params.get("days_ahead"), default=60, floor=0, ceiling=365)
        start = today - timedelta(days=days_back)
        end = today + timedelta(days=days_ahead)
        wanted = str(params.get("status") or "").strip().lower()
        if wanted and wanted not in SECTIONS:
            wanted = ""

        # Awareness hides filed S-1/F-1 of already-listed issuers unless include_listed is true (default false).
        # The ipo type carries every stage (filed, priced, withdrawn), so one call is enough. The limit is
        # high so the window is never cut off by Awareness's default row cap.
        include_listed = parse_bool(params.get("include_listed"), default=False)
        window = {"from": iso_day(start), "to": iso_day(end)}
        listed_flag = {"include_listed": "true" if include_listed else "false"}
        ipo_resp, ipo_error = await aw_get(
            self, "/calendar/corporate", {**window, **listed_flag, "types": "ipo", "limit": 5000}
        )
        if ipo_resp is None:
            return unavailable_result("IPO", None, ipo_error or "awareness returned no response")

        sections: dict[str, list[dict[str, Any]]] = {name: [] for name in SECTIONS}
        date_passed: list[dict[str, Any]] = []
        undated: list[dict[str, Any]] = []
        closed_deals = 0
        unknown_statuses: set[str] = set()
        warnings: list[str] = []
        for item in ipo_resp.data or []:
            if not isinstance(item, dict):
                continue
            status = str(item.get("status") or "").strip().lower()
            if status == _CLOSED_STATUS:
                closed_deals += 1
                continue
            if status in _SCHEDULED_STATUSES:
                day = parse_day(item.get("date"))
                if day is None:
                    # No date: not known to be before today, so it is neither "passed" nor guessed as upcoming.
                    undated.append(item)
                elif day >= today:
                    sections["upcoming"].append(_row(item, "upcoming"))
                else:
                    # The source has given no priced or withdrawn update for a scheduled date that has passed.
                    date_passed.append(_row(item, "date_passed"))
                continue
            section = _section_for_ipo(item)
            if section is None:
                unknown_statuses.add(str(item.get("status") or "").strip() or "(none)")
                continue
            sections[section].append(_row(item, section))
        if date_passed:
            date_passed.sort(key=lambda row: str(row.get("date") or ""))
            warnings.append(_date_passed_warning(date_passed))
        if undated:
            warnings.append(_undated_warning(undated))
        if unknown_statuses:
            warnings.append(f"IPO statuses not recognised, left out: {', '.join(sorted(unknown_statuses))}")

        for name in SECTIONS:
            sections[name].sort(key=lambda row: str(row.get("date") or ""), reverse=name != "upcoming")
        if wanted:
            sections = {name: (rows if name == wanted else []) for name, rows in sections.items()}
        total = sum(len(rows) for rows in sections.values())
        responses = [ipo_resp]
        fresh = calendar_freshness(responses, providers=IPO_PROVIDERS,
                                   row_families=row_families(ipo_resp.data or []))
        warnings.extend(fresh.warnings)
        status, reason = calendar_status(bool(total), fresh)

        result = FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": status,
                "reason": reason,
                "freshness": fresh.freshness,
                "sections": sections,
                "date_passed": date_passed,
                "closed_deals": closed_deals,
                "counts": {name: len(rows) for name, rows in sections.items()},
                "count": total,
                "filters": {"days_back": days_back, "days_ahead": days_ahead,
                            "from": window["from"], "to": window["to"], "status": wanted or None,
                            "include_listed": include_listed},
                "meta": data_meta(responses),
                "dataset_freshness": await aw_freshness(self, "corp"),
                "methodology": (
                    "IPO reads the Awareness ipo calendar (the SEC EDGAR pipeline: S-1 and F-1 filed, 424B1 and "
                    "424B4 priced, RW withdrawn; plus frozen Nasdaq rows) and groups its rows by status: priced, "
                    "upcoming, filed and withdrawn. A scheduled row dated before today is not upcoming; it is "
                    "listed in date_passed, because the source has given no priced or withdrawn update for it. "
                    "Closed SEC deals (unconfirmed: never priced within 365 days, or superseded) are left out of "
                    "the sections and counted in closed_deals. "
                    "include_listed defaults to false (methodology: Awareness hides filed S-1/F-1 registrations of "
                    "issuers that are already listed); pass include_listed=true to include them, and filters "
                    "echoes the value used. Rows are never estimated. Price and deal fields are shown only when "
                    "the provider states them."
                ),
                "field_dictionary": {
                    "price": "Offer price per share when priced.",
                    "price_range": "Marketed price range when the filing states one.",
                    "shares_offered": "Shares offered in the deal.",
                    "deal_size_usd": "Gross deal size in USD when reported.",
                    "form": "SEC form behind a filed or withdrawn row.",
                    "spac": "True when the issuer is a SPAC, when the provider states it.",
                    "listed_issuer": "True when the issuer is already listed, when the provider states it.",
                    "amended_at": "When the registration was last amended, when the provider states it.",
                    "closed_reason": "Why a closed deal is closed (stale or superseded), when stated.",
                    "cik": "SEC Central Index Key of the issuer, when stated.",
                    "url": "First source link of the row, when the provider gives one.",
                },
                "next_actions": [] if total else ["Widen days_back or days_ahead."],
            },
            sources=["awareness:corporate"],
            warnings=warnings,
            metadata=calendar_metadata(responses, fresh, has_rows=bool(total), provider_errors=warnings,
                                       providers=IPO_PROVIDERS),
        )
        return with_dataset_freshness(result)
