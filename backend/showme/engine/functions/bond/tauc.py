"""TAUC — US Treasury Auction Calendar."""

from __future__ import annotations

import asyncio
import math
from datetime import date, datetime, timedelta, timezone
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument


@FunctionRegistry.register
class TAUCFunction(BaseFunction):
    code = "TAUC"
    name = "Treasury Auction Calendar"
    asset_classes = (AssetClass.BOND,)
    category = "bond"
    description = "Upcoming + recent Treasury auctions (Bills/Notes/Bonds/TIPS/FRN)."

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        action = (params.get("action") or "upcoming").lower()
        horizon = int(params.get("horizon_days", 30))
        security_filter = str(params.get("security_type") or params.get("type") or "").strip().lower()
        limit = params.get("limit")
        limit = int(limit) if limit else None
        if action in ("prices", "fiscal"):
            timeout = float(params.get("auction_timeout", params.get("timeout", 6)))
            if action == "prices":
                return await self._prices(horizon, timeout)
            return await self._fiscal(params, timeout)
        # Default polarity (2026-09-11, L5): the keyless TreasuryDirect
        # adapter is the DEFAULT. An explicit falsy ``live_auctions``/``live``
        # (or ``reference=true``) opts back into the labelled template.
        reference = _truthy(params.get("reference"))
        live_param_present = (
            params.get("live_auctions") is not None or params.get("live") is not None
        )
        live_requested = (
            _truthy(params.get("live_auctions") or params.get("live"))
            if live_param_present
            else True
        )
        if reference or not live_requested:
            items = _limit_rows(_filter_security_type(_template_auctions(action, horizon), security_filter), limit)
            return FunctionResult(
                code=self.code,
                instrument=None,
                data=_auction_payload(action, horizon, items, "treasury_auction_model", security_filter),
                sources=["treasury_auction_model"],
                metadata={
                    "live": False,
                    "fallback": True,
                    "degraded": True,
                    "data_mode": "modeled",
                },
            )
        if not self.deps.treasury_auctions:
            return _unavailable_result(
                self.code, action, horizon, security_filter,
                reason="TreasuryDirect adapter is not configured, so no auction rows were fetched.",
                next_actions=[
                    "Configure the treasury_auctions adapter.",
                    "Pass reference=true to see the labelled illustrative calendar model instead.",
                ],
                warnings=["no treasury_auctions adapter"],
            )
        timeout = float(params.get("auction_timeout", params.get("timeout", 6)))
        # The adapter is asked for the whole window: a row limit applied
        # upstream would truncate before the security_type filter and could
        # drop every row of the requested type. Filter first, then limit.
        try:
            if action == "recent":
                items = await asyncio.wait_for(
                    self.deps.treasury_auctions.recent(days=horizon, limit=None),
                    timeout=timeout,
                )
            else:
                items = await asyncio.wait_for(
                    self.deps.treasury_auctions.upcoming(horizon_days=horizon, limit=None),
                    timeout=timeout,
                )
        except Exception as exc:
            error = f"treasurydirect: {type(exc).__name__}: {exc}"
            return _unavailable_result(
                self.code, action, horizon, security_filter,
                reason=f"TreasuryDirect did not return auction rows ({error}).",
                next_actions=["Retry later, or pass reference=true for the labelled illustrative calendar model."],
                warnings=[error],
            )
        # Rows the adapter returned are already inside the requested window, so
        # a non-zero raw count means the feed answered and the filter removed them.
        raw_count = len(items)
        items = _limit_rows(_filter_security_type(items, security_filter), limit)
        payload = _auction_payload(action, horizon, items, "treasurydirect", security_filter)
        if not items:
            # The live feed answered but no row survives: say which of the two
            # cases happened instead of returning a bare ok with zero rows.
            window = "look-back" if action == "recent" else "upcoming"
            if raw_count:
                payload["reason"] = (
                    f"TreasuryDirect returned {raw_count} {action} auction row(s) in the {horizon}-day "
                    f"{window} window, but none match security_type={security_filter!r}."
                )
                payload["next_actions"] = ["Clear the security_type filter to see every auction in the window."]
            else:
                payload["reason"] = (
                    f"TreasuryDirect returned no {action} auction rows in the {horizon}-day "
                    f"{window} window (feed answered; rows with no usable auction date are excluded)."
                )
                payload["next_actions"] = ["Retry later, or widen the horizon."]
            payload["status"] = "empty"
        return FunctionResult(
            code=self.code, instrument=None,
            data=payload,
            sources=["treasurydirect"],
            metadata={"live": True, "data_mode": "live_official"},
        )

    async def _prices(self, days: int, timeout: float) -> FunctionResult:
        """Daily US Treasury par yield curve as a table over the last ``days`` days.

        Every weekday in the window is a row. A weekday the feed has no value for
        (a holiday, or a feed gap) is a row with null yields and ``gap=true``; no
        yield is interpolated or carried forward.
        """
        feed = self.deps.ustreasury
        if feed is None:
            return _feed_unavailable_result(
                self.code, "prices", days,
                reason="US Treasury daily yield curve adapter is not configured, so no par-yield rows were fetched.",
                warnings=["no ustreasury adapter"],
            )
        try:
            frame = await asyncio.wait_for(feed.yield_curve(), timeout=timeout)
            table = build_par_yield_table(frame, days=days, today=datetime.now(timezone.utc).date())
        except Exception as exc:
            error = f"ustreasury: {type(exc).__name__}: {exc}"
            return _feed_unavailable_result(
                self.code, "prices", days,
                reason=f"US Treasury daily yield curve did not answer ({error}).",
                warnings=[error],
            )
        payload: dict[str, Any] = {
            "status": "ok" if table["observed"] else "empty",
            "action": "prices",
            "rows": table["rows"],
            "tenors": table["tenors"],
            "n": table["observed"],
            "gaps": table["gaps"],
            "as_of": table["as_of"],
            "window": {"start": table["window_start"], "end": table["window_end"]},
            "coverage_years": table["coverage_years"],
            "uncovered_days": table["uncovered_days"],
            "horizon_days": days,
            "summary": {
                "action": "prices",
                "horizon_days": days,
                "observed_days": table["observed"],
                "gap_days": table["gaps"],
                "source_mode": "ustreasury_yield_curve",
            },
            "unit": "percent",
            "methodology": (
                "Daily par yield curve from the US Treasury (Daily Treasury Par Yield Curve Rates). "
                "Each weekday in the window is a row. A weekday with no feed value (a market holiday "
                "or a feed gap) is a gap: its yields are null, never interpolated or carried forward."
            ),
            "field_dictionary": {
                "date": "Business day of the par yield curve.",
                "gap": "True when the feed has no yield for this weekday.",
                "tenors": "Constant-maturity par yields in percent, keyed by tenor label (e.g. '10 Yr').",
            },
        }
        notes: list[str] = []
        if not table["observed"]:
            notes.append(
                f"The daily yield curve has no value in the {days}-day window "
                f"({table['window_start']} to {table['window_end']}); every weekday is a gap."
            )
            payload["next_actions"] = ["Widen the horizon, or retry later."]
        if table["uncovered_days"]:
            notes.append(
                f"The feed covered {', '.join(str(y) for y in table['coverage_years']) or 'no year'} only; "
                f"{table['uncovered_days']} weekday(s) of the window fall in a year it did not return "
                "and are not shown."
            )
        if notes:
            payload["reason"] = " ".join(notes)
        return FunctionResult(
            code=self.code, instrument=None,
            data=payload,
            sources=["ustreasury"],
            metadata={"live": True, "data_mode": "live_official"},
        )

    async def _fiscal(self, params: dict[str, Any], timeout: float) -> FunctionResult:
        """One US Fiscal Data dataset (debt to the penny or interest expense) over a look-back."""
        from showme.providers.treasury_direct import TreasuryDirectAdapter

        dataset = str(params.get("dataset") or "debt_to_the_penny").strip().lower()
        spec = FISCAL_SPECS.get(dataset)
        lookback = max(1, min(int(params.get("horizon_days") or 365), 3650))
        today = datetime.now(timezone.utc).date()
        start = (today - timedelta(days=lookback)).isoformat()
        if spec is None:
            payload = _fiscal_payload(dataset, None, lookback, start, [], status="input_error")
            payload["reason"] = f"Dataset must be one of {', '.join(FISCAL_SPECS)}, got {dataset!r}."
            return FunctionResult(
                code=self.code, instrument=None, data=payload, sources=[],
                warnings=[payload["reason"]], metadata={"live": False, "degraded": True, "data_mode": "input_error"},
            )
        client = self.deps.get("treasury_direct") or TreasuryDirectAdapter()
        try:
            envelope = await asyncio.wait_for(
                client.query_dataset(
                    dataset,
                    filters={"record_date": f"gte:{start}"},
                    sort="-record_date",
                    page_size=FISCAL_PAGE_SIZE,
                ),
                timeout=timeout,
            )
        except Exception as exc:
            error = f"treasury_direct: {type(exc).__name__}: {exc}"
            return _fiscal_unavailable(self.code, dataset, spec, lookback, start,
                                       reason=f"Fiscal Data did not answer ({error}).", warnings=[error])
        raw = envelope.get("data") if isinstance(envelope, dict) else None
        if not isinstance(raw, list):
            return _fiscal_unavailable(self.code, dataset, spec, lookback, start,
                                       reason="Fiscal Data answer had an unexpected shape.",
                                       warnings=["fiscal_data unexpected shape"])
        rows = [_fiscal_row(item, spec) for item in raw if isinstance(item, dict)]
        rows = sorted((row for row in rows if row["record_date"]), key=lambda row: row["record_date"])
        as_of = rows[-1]["record_date"] if rows else None
        # The request asks for the newest 500 records. A look-back with more records than
        # that is cut short: the oldest records are missing, and the pane must say so.
        total = _fiscal_total(envelope)
        truncated = total is not None and total > len(raw) or (total is None and len(raw) >= FISCAL_PAGE_SIZE)
        payload = _fiscal_payload(dataset, spec, lookback, start, rows, status="ok" if rows else "empty")
        payload["as_of"] = as_of
        payload["truncated"] = bool(truncated)
        payload["total_records"] = total
        warnings: list[str] = []
        if truncated:
            note = (
                f"Fiscal Data has {total if total is not None else 'more than ' + str(len(raw))} records in the "
                f"look-back; only the newest {len(raw)} are shown. Older records are not shown."
            )
            warnings.append(note)
            payload["truncation_note"] = note
        if not rows:
            payload["reason"] = f"Fiscal Data returned no {spec['label']} rows since {start}."
            payload["next_actions"] = ["Widen the look-back, or retry later."]
        return FunctionResult(
            code=self.code, instrument=None, data=payload, sources=["treasury_fiscal_data"],
            warnings=warnings, metadata={"live": True, "data_mode": "live_official"},
        )


FISCAL_PAGE_SIZE = 500


def _fiscal_total(envelope: Any) -> int | None:
    """The Fiscal Data ``meta.total-count`` for the query, or None when the answer has none."""
    meta = envelope.get("meta") if isinstance(envelope, dict) else None
    raw = meta.get("total-count") if isinstance(meta, dict) else None
    try:
        return int(raw) if raw is not None else None
    except (TypeError, ValueError):
        return None


FISCAL_SPECS: dict[str, dict[str, Any]] = {
    "debt_to_the_penny": {
        "label": "Debt to the Penny",
        "value_field": "tot_pub_debt_out_amt",
        "value_label": "Total public debt outstanding",
        "unit": "USD",
        "category_fields": (),
        "extra": {"debt_held_public": "debt_held_public_amt", "intragov_hold": "intragov_hold_amt"},
    },
    "interest_expense": {
        "label": "Interest expense",
        "value_field": "expense_amt",
        "value_label": "Interest expense",
        "unit": "USD millions",
        "category_fields": ("expense_catg_desc", "security_type_desc"),
        "extra": {},
    },
}

PRICE_TENORS: tuple[str, ...] = (
    "1 Mo", "2 Mo", "3 Mo", "4 Mo", "6 Mo", "1 Yr", "2 Yr", "3 Yr", "5 Yr", "7 Yr", "10 Yr", "20 Yr", "30 Yr",
)


def build_par_yield_table(frame: Any, *, days: int, today: date) -> dict[str, Any]:
    """Weekday table over ``[today - days + 1, today]`` with feed values, gaps as nulls.

    The feed covers whole calendar years (the adapter reads one year's file). Weekdays in
    a year the feed did not return are left out of the table, not shown as gaps: a gap
    means the feed had no value for that day, and no value was ever asked for those days.
    """
    columns = [str(c) for c in frame.columns]
    tenors = [t for t in PRICE_TENORS if t in columns] + [c for c in columns if c not in PRICE_TENORS]
    by_date: dict[date, dict[str, float | None]] = {}
    for index, record in zip(frame.index, frame.to_dict("records")):
        day = _as_date(index)
        if day is None:
            continue
        by_date[day] = {tenor: _finite(record.get(tenor)) for tenor in tenors}
    covered_years = sorted({day.year for day in by_date})
    span = max(1, min(int(days), 366))
    start = today - timedelta(days=span - 1)
    rows: list[dict[str, Any]] = []
    cursor = start
    while cursor <= today:
        if cursor.weekday() < 5 and cursor.year in covered_years:
            values = by_date.get(cursor) or {}
            has_value = any(v is not None for v in values.values())
            row: dict[str, Any] = {"date": cursor.isoformat(), "gap": not has_value}
            for tenor in tenors:
                row[tenor] = values.get(tenor) if has_value else None
            rows.append(row)
        cursor += timedelta(days=1)
    observed = [row for row in rows if not row["gap"]]
    return {
        "rows": rows,
        "tenors": tenors,
        "observed": len(observed),
        "gaps": len(rows) - len(observed),
        "as_of": observed[-1]["date"] if observed else None,
        "window_start": rows[0]["date"] if rows else start.isoformat(),
        "window_end": today.isoformat(),
        "coverage_years": covered_years,
        "uncovered_days": sum(
            1
            for k in range(span)
            if (start + timedelta(days=k)).weekday() < 5
            and (start + timedelta(days=k)).year not in covered_years
        ),
    }


def _as_date(value: Any) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    try:
        return date.fromisoformat(str(value)[:10])
    except ValueError:
        return None


def _finite(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _fiscal_row(raw: dict[str, Any], spec: dict[str, Any]) -> dict[str, Any]:
    category = None
    for field in spec["category_fields"]:
        text = str(raw.get(field) or "").strip()
        if text:
            category = text
            break
    row: dict[str, Any] = {
        "record_date": str(raw.get("record_date") or "")[:10],
        "category": category,
        "value": _finite(raw.get(spec["value_field"])),
    }
    for name, field in spec["extra"].items():
        row[name] = _finite(raw.get(field))
    return row


def _fiscal_payload(
    dataset: str,
    spec: dict[str, Any] | None,
    lookback: int,
    start: str,
    rows: list[dict[str, Any]],
    *,
    status: str,
) -> dict[str, Any]:
    return {
        "status": status,
        "action": "fiscal",
        "dataset": dataset,
        "dataset_label": spec["label"] if spec else None,
        "value_label": spec["value_label"] if spec else None,
        "unit": spec["unit"] if spec else None,
        "rows": rows,
        "n": len(rows),
        "as_of": None,
        "from_date": start,
        "lookback_days": lookback,
        "horizon_days": lookback,
        "summary": {
            "action": "fiscal",
            "dataset": dataset,
            "rows": len(rows),
            "source_mode": "treasury_fiscal_data" if status in ("ok", "empty") else status,
        },
        "methodology": (
            "US Treasury Fiscal Data (keyless). Rows are the dataset records since the look-back start, "
            "newest page first from the API (up to 500 records). Values are as reported; a missing value "
            "is null, never zero."
        ),
        "field_dictionary": {
            "record_date": "Record date of the Fiscal Data row.",
            "category": "Expense category or security description when the dataset carries one.",
            "value": "Dataset amount in the stated unit.",
        },
    }


def _fiscal_unavailable(
    code: str,
    dataset: str,
    spec: dict[str, Any],
    lookback: int,
    start: str,
    *,
    reason: str,
    warnings: list[str],
) -> FunctionResult:
    payload = _fiscal_payload(dataset, spec, lookback, start, [], status="provider_unavailable")
    payload["reason"] = reason
    payload["next_actions"] = ["Retry later. No rows are shown until Fiscal Data answers."]
    return FunctionResult(
        code=code, instrument=None, data=payload, sources=[], warnings=warnings,
        metadata={"live": False, "degraded": True, "data_mode": "unavailable"},
    )


def _feed_unavailable_result(
    code: str,
    action: str,
    days: int,
    *,
    reason: str,
    warnings: list[str],
) -> FunctionResult:
    payload: dict[str, Any] = {
        "status": "provider_unavailable",
        "action": action,
        "rows": [],
        "tenors": [],
        "n": 0,
        "gaps": 0,
        "as_of": None,
        "horizon_days": days,
        "reason": reason,
        "next_actions": ["Retry later. No yields are shown until the feed answers."],
        "summary": {"action": action, "horizon_days": days, "source_mode": "ustreasury_unavailable"},
    }
    return FunctionResult(
        code=code, instrument=None, data=payload, sources=[], warnings=warnings,
        metadata={"live": False, "degraded": True, "data_mode": "unavailable"},
    )


def _unavailable_result(
    code: str,
    action: str,
    horizon: int,
    security_filter: str,
    *,
    reason: str,
    next_actions: list[str],
    warnings: list[str],
) -> FunctionResult:
    """Honest no-data state: no rows are invented when the live feed cannot answer."""
    payload = _auction_payload(action, horizon, [], "treasurydirect_unavailable", security_filter)
    payload["status"] = "provider_unavailable"
    payload["reason"] = reason
    payload["next_actions"] = next_actions
    return FunctionResult(
        code=code, instrument=None,
        data=payload,
        sources=["treasurydirect"],
        warnings=warnings,
        metadata={"live": False, "degraded": True, "data_mode": "unavailable"},
    )


def _auction_payload(action: str, horizon: int, items: list[dict[str, Any]], source_mode: str, security_filter: str = "") -> dict[str, Any]:
    tag = "recent" if action == "recent" else "upcoming"
    by_type: dict[str, dict[str, Any]] = {}
    for it in items:
        t = it.get("security_type") or "Unknown"
        slot = by_type.setdefault(t, {"security_type": t, "count": 0, "total_offering": 0.0, "_known": 0})
        slot["count"] += 1
        raw = it.get("offering_amount")
        try:
            amt = float(raw) if raw not in (None, "") else None
        except Exception:
            amt = None
        if amt is not None:
            slot["total_offering"] += amt
            slot["_known"] += 1
    # A total is only reported when at least one offering size is known. The
    # labelled model carries no sizes, so its totals are null, never a zero.
    by_type_rows: list[dict[str, Any]] = []
    for slot in by_type.values():
        known = slot.pop("_known")
        if not known:
            slot["total_offering"] = None
        by_type_rows.append(slot)
    return {
        "rows": items,
        tag: items,
        "n": len(items),
        "by_type": by_type_rows,
        "horizon_days": horizon,
        "summary": {"action": tag, "horizon_days": horizon, "auctions": len(items), "source_mode": source_mode, "security_filter": security_filter or "all"},
        "methodology": "TAUC lists live TreasuryDirect auction rows; the auction day is competitiveAuctionCloseDate when auctionDate is null. When the feed is unavailable no rows are invented. The labelled reference model (reference=true or live_auctions=false) is illustrative, not live, and is labelled by source_mode.",
        "field_dictionary": {
            "security_type": "Bill, Note, Bond, TIPS, or FRN.",
            "term": "Auction security term.",
            "auction_date": "Calendar auction date.",
            "offering_amount": "Offering amount in USD.",
        },
    }


def _template_auctions(action: str, horizon: int | None) -> list[dict[str, Any]]:
    """Labelled calendar SHAPE only: the offering sizes are not modelled.

    Dates are offsets from today and only the rows that fall inside the
    requested window are returned, so the horizon is honoured. The offering
    amount is None: a size is never invented for a model row.
    """
    today = datetime.now(timezone.utc).date()
    sign = -1 if action == "recent" else 1
    shape = (
        ("Bill", "13-Week", 3),
        ("Bill", "26-Week", 4),
        ("Note", "2-Year", 7),
        ("Note", "5-Year", 8),
        ("Bond", "30-Year", 15),
    )
    window = horizon if horizon and horizon > 0 else max(offset for _, _, offset in shape)
    return [
        {
            "security_type": security_type,
            "term": term,
            "auction_date": (today + timedelta(days=sign * offset)).isoformat(),
            "offering_amount": None,
        }
        for security_type, term, offset in shape
        if offset <= window
    ]


def _limit_rows(rows: list[dict[str, Any]], limit: int | None) -> list[dict[str, Any]]:
    return rows[:limit] if limit else rows


def _filter_security_type(rows: list[dict[str, Any]], security_filter: str) -> list[dict[str, Any]]:
    if not security_filter:
        return rows
    return [row for row in rows if security_filter in str(row.get("security_type", "")).lower() or security_filter in str(row.get("term", "")).lower()]


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in {"1", "true", "yes", "on"}
