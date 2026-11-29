"""EE — Earnings & Estimates, read from Awareness first.

Reported history comes from ``GET /v1/markets/earnings/history/{symbol}``. While that endpoint
is not deployed (HTTP 404) the reported dates come from the filing index instead: 8-K item 2.02
filings for US symbols, KAP financial reports (form FR) for Borsa Istanbul symbols. Filings carry
no EPS, so no EPS is invented on that path. The next report date comes from the Awareness
corporate calendar; for ``.IS`` symbols it is a KAP deadline, not a confirmed report day.

Finnhub and yfinance are optional supplements. They only fill a missing consensus EPS estimate on
a reported row, every filled value names its source, and a failing supplement is a warning.
"""

from __future__ import annotations

import asyncio
from datetime import timedelta
from typing import Any
from urllib.parse import quote

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.awareness import AwarenessResponse, AwarenessUnavailable
from showme.engine.functions.calendar._common import (
    client_for,
    aw_freshness,
    with_dataset_freshness,
    data_meta,
    earnings_date_status,
    earnings_extras,
    iso_day,
    parse_day,
    parse_int,
    provenance_metadata,
    unavailable_result,
    utc_today,
)
from showme.engine.functions.equity._common import date_label, finite, frame_rows

_KAP_SUFFIX = ".IS"
_CALENDAR_WINDOW_DAYS = 120
_FILINGS_LOOKBACK_DAYS = 400
_QUARTER_END_TO_REPORT_MAX_DAYS = 75
_REPORT_DAY_TOLERANCE_DAYS = 3
_TIME_OF_DAY = {"bmo": "bmo", "pre-market": "bmo", "premarket": "bmo", "amc": "amc", "after-hours": "amc", "afterhours": "amc"}

_SRC_HISTORY = "awareness:earnings_history"
_SRC_FILINGS = "awareness:filings"
_SRC_CALENDAR = "awareness:corporate"

_METHODOLOGY = (
    "Reported rows come from the Awareness earnings history (newest first). Until that endpoint is "
    "deployed, reported dates come from the Awareness filing index: 8-K item 2.02 filings for US "
    "symbols and KAP financial reports (FR) for Borsa Istanbul symbols; those rows carry no EPS. "
    "next_report is the earliest upcoming row of the Awareness corporate calendar; for .IS symbols "
    "date_kind=deadline marks the legal KAP filing deadline, not a confirmed report day. Finnhub and "
    "yfinance only fill a missing consensus estimate: a row takes a supplement estimate when its "
    "quarter-end (Finnhub, report 0-75 days after the period end) or its report date (yfinance, within "
    "3 days) matches. Every filled value is named in value_sources. Nothing is modelled or invented."
)

_FIELD_DICTIONARY = {
    "eps_actual": "Reported EPS (Awareness earnings history only).",
    "eps_estimate": "Consensus EPS before the report: Awareness first, else a labelled Finnhub or yfinance supplement.",
    "eps_surprise_pct": "Provider surprise percent, or (actual - estimate) / abs(estimate) * 100 when computed.",
    "value_sources": "Source of each filled value, keyed by field name.",
    "date_kind": "report_date (confirmed by provider) or deadline (KAP legal filing deadline).",
    "date_status": "reported, confirmed, unconfirmed, conflict, deadline or unstated; a conflicting or unconfirmed date is never shown as confirmed.",
    "status": "Awareness row status (reported, scheduled, unconfirmed, ...); estimated for KAP deadlines.",
    "eps_actual_derived": "True when Awareness derived the EPS actual from the filing rather than a provider report.",
    "date_sources": "Each provider's date for the next report, keyed by provider (next_report only).",
}


@FunctionRegistry.register
class EEFunction(BaseFunction):
    code = "EE"
    name = "Earnings & Estimates"
    asset_classes = (AssetClass.EQUITY,)
    category = "equity"
    description = (
        "Reported earnings history and next report date from the Awareness service (filing index "
        "fallback); Finnhub and yfinance only supplement consensus estimates, labelled per value."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        if instrument is None:
            raise ValueError("EE requires instrument")
        # Default-polarity flip (2026-09-08): ``reference=true`` never serves invented figures.
        if _truthy(params.get("reference")):
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data=_reference_empty(instrument),
                sources=[],
                warnings=[
                    "reference mode ships no earnings figures; nothing was modelled or fabricated"
                ],
                metadata={"live": False, "data_mode": "empty"},
            )

        history = parse_int(params.get("history"), default=8, floor=1, ceiling=40)
        symbol = str(instrument.symbol or "").strip().upper()
        today = utc_today()
        warnings: list[str] = []
        responses: list[AwarenessResponse] = []

        calendar_call = _aw_call(self, "/calendar/corporate", {
            "types": "earnings",
            "symbols": symbol,
            "from": iso_day(today),
            "to": iso_day(today + timedelta(days=_CALENDAR_WINDOW_DAYS)),
        })
        history_call = _aw_call(self, f"/earnings/history/{quote(symbol, safe='')}")
        (cal_resp, cal_err, _), (hist_resp, hist_err, hist_status) = await asyncio.gather(calendar_call, history_call)

        rows: list[dict[str, Any]] = []
        history_source: str | None = None
        endpoint_state = "answered"
        fil_resp: AwarenessResponse | None = None
        fil_err: str | None = None
        failed_legs: list[str] = []

        if hist_resp is not None:
            responses.append(hist_resp)
            history_source = _SRC_HISTORY
            if isinstance(hist_resp.data, list):
                rows = [_history_row(item, symbol) for item in hist_resp.data if isinstance(item, dict)]
            else:
                warnings.append("earnings history: awareness returned an unexpected payload")
                failed_legs.append("earnings history (unexpected payload)")
        elif hist_status == 404:
            endpoint_state = "not_deployed"
            warnings.append(
                "earnings history endpoint is not deployed yet (HTTP 404): reported dates come from the "
                "Awareness filing index and carry no EPS"
            )
            forms = "FR" if symbol.endswith(_KAP_SUFFIX) else "8-K"
            fil_resp, fil_err, _ = await _aw_call(self, "/filings", {
                "symbols": symbol,
                "forms": forms,
                "days": _FILINGS_LOOKBACK_DAYS,
                "limit": 200,
            })
            if fil_resp is not None:
                responses.append(fil_resp)
                history_source = _SRC_FILINGS
                rows = _filing_history_rows(fil_resp.data, symbol, today)
            else:
                warnings.append(f"filings: {fil_err}")
                failed_legs.append("filings")
        else:
            endpoint_state = "error"
            warnings.append(f"earnings history: {hist_err}")
            failed_legs.append("earnings history")

        if cal_resp is None and hist_resp is None and fil_resp is None:
            return unavailable_result(
                self.code, instrument,
                cal_err or hist_err or fil_err or "awareness returned no response",
                extra={"symbol": symbol},
            )

        next_report = None
        if cal_resp is not None:
            responses.append(cal_resp)
            next_report = _next_report(cal_resp.data, symbol, today)
        else:
            warnings.append(f"corporate calendar: {cal_err}")
            failed_legs.append("corporate calendar")

        rows = [row for row in rows if _is_reported(row["date"], today)]
        rows.sort(key=lambda row: row["date"], reverse=True)
        rows = rows[:history]

        supplement_sources: list[str] = []
        if rows and any(row["estimate"] is None for row in rows):
            await _supplement_estimates(self, instrument, rows, params, warnings, supplement_sources)

        sources: list[str] = []
        if cal_resp is not None:
            sources.append(_SRC_CALENDAR)
        if history_source:
            sources.append(history_source)
        sources.extend(s for s in supplement_sources if s not in sources)

        # A failed leg is never reported as absence: with no data and a failed leg the answer is
        # provider_unavailable; with some data and a failed leg it is partial and names the leg.
        failed_text = ", ".join(failed_legs)
        extra_meta: dict[str, Any] = {}
        if rows or next_report is not None:
            status = "partial" if failed_legs else "ok"
            reason = f"{failed_text} failed; showing the legs that answered." if failed_legs else None
        elif failed_legs:
            status = "provider_unavailable"
            reason = f"{failed_text} failed for {symbol}; no reported rows or upcoming report to show."
            extra_meta = {"data_mode": "provider_unavailable", "live": False}
        else:
            status = "empty"
            reason = f"No reported earnings or upcoming report for {symbol} in Awareness."

        data = {
            "status": status,
            "symbol": symbol,
            "rows": rows,
            "count": len(rows),
            "next_report": next_report,
            "history_source": history_source,
            "earnings_history_endpoint": endpoint_state,
            "supplement_sources": supplement_sources,
            "reason": reason,
            "meta": data_meta(responses),
            "dataset_freshness": await aw_freshness(self, "corp"),
            "methodology": _METHODOLOGY,
            "field_dictionary": _FIELD_DICTIONARY,
        }
        result = FunctionResult(
            code=self.code,
            instrument=instrument,
            data=data,
            sources=sources or ["no_live_source"],
            warnings=warnings,
            metadata=provenance_metadata(
                responses,
                provider_errors=warnings,
                extra={"symbol": symbol, "history_source": history_source,
                       "earnings_history_endpoint": endpoint_state, **extra_meta},
            ),
        )
        return with_dataset_freshness(result)


async def _aw_call(fn: Any, path: str, params: dict[str, Any] | None = None) -> tuple[AwarenessResponse | None, str | None, int | None]:
    """``(response, None, None)`` or ``(None, reason, http_status)``. Never raises."""
    try:
        return await client_for(fn).get(path, params or {}), None, None
    except AwarenessUnavailable as exc:
        return None, exc.reason, exc.status_code


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in {"1", "true", "yes", "on"}


def _is_reported(day: str | None, today: Any) -> bool:
    """A history row counts only once its date has passed; a future-dated row is not a reported quarter."""
    when = parse_day(day)
    return when is not None and when <= today


def _provider_names(sources: Any) -> list[str]:
    out: list[str] = []
    for item in sources or []:
        name = item.get("provider") if isinstance(item, dict) else item
        text = str(name or "").strip()
        if text and text not in out:
            out.append(text)
    return out


def _history_row(item: dict[str, Any], symbol: str) -> dict[str, Any]:
    """One planned ``/earnings/history`` row, mapped to the EE grid shape."""
    day = str(item.get("date") or "")[:10] or None
    actual = finite(item.get("eps_actual"))
    estimate = finite(item.get("eps_estimate"))
    surprise = finite(item.get("eps_surprise_pct"))
    value_sources: dict[str, str] = {}
    if actual is not None:
        value_sources["eps_actual"] = _SRC_HISTORY
    if estimate is not None:
        value_sources["eps_estimate"] = _SRC_HISTORY
    if surprise is not None:
        value_sources["eps_surprise_pct"] = _SRC_HISTORY
    if surprise is None and actual is not None and estimate not in (None, 0):
        surprise = (actual - estimate) / abs(estimate) * 100
        value_sources["eps_surprise_pct"] = "computed"
    fiscal = item.get("fiscal_period")
    if item.get("eps_actual_derived") is True:
        # Awareness derived this actual from the filing; it is labelled, not presented as a provider value.
        value_sources["eps_actual"] = "awareness_derived_from_filing"
    return {
        "symbol": symbol,
        "period": fiscal or day,
        "date": day,
        "reported_at": item.get("reported_at"),
        "time_of_day": _TIME_OF_DAY.get(str(item.get("time_of_day") or "").strip().lower(), "unknown"),
        "fiscal_period": fiscal,
        "status": item.get("status"),
        "date_status": earnings_date_status(item),
        "actual": actual,
        "estimate": estimate,
        "surprisePercent": surprise,
        "revenue_actual": finite(item.get("revenue_actual")),
        "revenue_estimate": finite(item.get("revenue_estimate")),
        "eps_actual_derived": item.get("eps_actual_derived") is True,
        "sec_url": item.get("sec_url") or item.get("url"),
        "sources": _provider_names(item.get("sources")) or [_SRC_HISTORY],
        "value_sources": value_sources,
        "source_mode": "awareness_earnings_history",
    }


def _filing_history_rows(items: Any, symbol: str, today: Any) -> list[dict[str, Any]]:
    """Reported dates from the filing index. US: 8-K item 2.02. KAP (.IS): financial reports, form FR."""
    if not isinstance(items, list):
        return []
    kap = symbol.endswith(_KAP_SUFFIX)
    rows: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in items:
        if not isinstance(item, dict):
            continue
        fields = item.get("fields") or {}
        form = str(fields.get("form") or "")
        day = parse_day(item.get("date"))
        if day is None or day > today:
            continue
        if kap:
            # A KAP financial report day carries several FR disclosures (the report, the activity
            # report, the responsibility statement): the report itself is the "Finansal Rapor".
            if form != "FR" or "finansal rapor" not in str(fields.get("subject") or "").casefold():
                continue
            source_mode = "awareness_kap_financial_report"
        else:
            if not form.startswith("8-K"):
                continue
            codes = {str(i.get("code")) for i in (fields.get("items") or []) if isinstance(i, dict) and i.get("code")}
            if "2.02" not in codes:
                continue
            source_mode = "awareness_filing_8k_2_02"
        key = day.isoformat() if kap else str(fields.get("accession") or f"{day.isoformat()}|{fields.get('url')}")
        if key in seen:
            continue
        seen.add(key)
        rows.append({
            "symbol": symbol,
            "period": day.isoformat(),
            "date": day.isoformat(),
            "reported_at": day.isoformat(),
            "time_of_day": "unknown",
            "fiscal_period": None,
            "actual": None,
            "estimate": None,
            "surprisePercent": None,
            "revenue_actual": None,
            "revenue_estimate": None,
            "sec_url": fields.get("url"),
            "sources": [_SRC_FILINGS],
            "value_sources": {},
            "source_mode": source_mode,
        })
    rows.sort(key=lambda row: row["date"], reverse=True)
    return rows


def _next_report(items: Any, symbol: str, today: Any) -> dict[str, Any] | None:
    if not isinstance(items, list):
        return None
    upcoming: list[tuple[Any, dict[str, Any]]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        if str(item.get("symbol") or symbol).strip().upper() != symbol:
            continue
        when = parse_day(item.get("date"))
        if when is None or when < today:
            continue
        upcoming.append((when, item))
    if not upcoming:
        return None
    when, item = min(upcoming, key=lambda pair: pair[0])
    fields = item.get("fields") or {}
    kap = fields.get("source_kind") == "kap_expected_report"
    next_row = {
        "symbol": symbol,
        "date": when.isoformat(),
        "time_of_day": _TIME_OF_DAY.get(str(item.get("time_of_day") or "").strip().lower(), "unknown"),
        "estimate": finite(fields.get("eps_estimate")),
        "actual": None,
        "fiscal_quarter": fields.get("fiscal_quarter") or fields.get("period"),
        "date_kind": "deadline" if kap else "report_date",
        # Labelled per Awareness: an unconfirmed or conflicting date is never shown as confirmed.
        "date_status": earnings_date_status(item, kap=kap),
        "status": "estimated" if kap else str(item.get("status") or "scheduled"),
        "source_mode": "awareness_kap_deadline" if kap else "awareness_corporate_calendar",
        "source": _SRC_CALENDAR,
    }
    next_row.update(earnings_extras(item))
    return next_row


async def _supplement_estimates(
    fn: Any,
    instrument: Instrument,
    rows: list[dict[str, Any]],
    params: dict[str, Any],
    warnings: list[str],
    supplement_sources: list[str],
) -> None:
    """Fill missing consensus estimates from Finnhub, then yfinance. Only estimates are taken."""
    deps = getattr(fn, "deps", None)
    finnhub = getattr(deps, "finnhub", None)
    if finnhub is not None:
        points, warning = await _finnhub_points(finnhub, instrument.symbol, float(params.get("finnhub_timeout", 8)))
        if warning:
            warnings.append(warning)
        elif _fill_estimates(rows, points, "finnhub", _match_quarter_end):
            supplement_sources.append("finnhub")
    yfinance = getattr(deps, "yfinance", None)
    if yfinance is not None and any(row["estimate"] is None for row in rows):
        points, warning = await _yfinance_points(yfinance, instrument, float(params.get("yfinance_timeout", 8)))
        if warning:
            warnings.append(warning)
        elif _fill_estimates(rows, points, "yfinance", _match_report_day):
            supplement_sources.append("yfinance")


async def _finnhub_points(client: Any, symbol: str, timeout: float) -> tuple[list[tuple[Any, float]], str | None]:
    try:
        payload = await asyncio.wait_for(client._get("/stock/earnings", symbol=symbol), timeout=timeout)
    except asyncio.TimeoutError:
        return [], f"finnhub: timed out after {timeout:.0f}s"
    except Exception as exc:  # noqa: BLE001 - supplement only; surfaced as a warning
        return [], f"finnhub: {str(exc) or type(exc).__name__}"
    if not isinstance(payload, list):
        return [], "finnhub: unexpected payload (no earnings rows)"
    points: list[tuple[Any, float]] = []
    for item in payload:
        if not isinstance(item, dict):
            continue
        when = parse_day(item.get("period"))
        estimate = finite(item.get("estimate"))
        if when is not None and estimate is not None:
            points.append((when, estimate))
    return points, None


async def _yfinance_points(client: Any, instrument: Instrument, timeout: float) -> tuple[list[tuple[Any, float]], str | None]:
    from showme.engine.core.base_data_source import DataKind, DataRequest

    try:
        payload = await asyncio.wait_for(
            client.fetch(DataRequest(kind=DataKind.EVENTS, instrument=instrument)),
            timeout=timeout,
        )
    except asyncio.TimeoutError:
        return [], f"yfinance: timed out after {timeout:.0f}s"
    except Exception as exc:  # noqa: BLE001 - supplement only; surfaced as a warning
        return [], f"yfinance: {str(exc) or type(exc).__name__}"
    frame = payload.get("earnings_dates") if isinstance(payload, dict) else None
    points: list[tuple[Any, float]] = []
    for item in frame_rows(frame, limit=40):
        when = parse_day(date_label(item.get("Earnings Date") or item.get("index") or item.get("date")))
        estimate = finite(item.get("EPS Estimate") or item.get("epsEstimate") or item.get("estimate"))
        if when is not None and estimate is not None:
            points.append((when, estimate))
    return points, None


def _match_quarter_end(report_day: Any, points: list[tuple[Any, float]]) -> float | None:
    """Finnhub periods are quarter ends: the report follows the period end by 0-75 days (nearest wins)."""
    best: tuple[int, float] | None = None
    for period_day, value in points:
        gap = (report_day - period_day).days
        if 0 <= gap <= _QUARTER_END_TO_REPORT_MAX_DAYS and (best is None or gap < best[0]):
            best = (gap, value)
    return best[1] if best else None


def _match_report_day(report_day: Any, points: list[tuple[Any, float]]) -> float | None:
    """yfinance earnings dates are report days: match within a few days (nearest wins)."""
    best: tuple[int, float] | None = None
    for report_point, value in points:
        gap = abs((report_day - report_point).days)
        if gap <= _REPORT_DAY_TOLERANCE_DAYS and (best is None or gap < best[0]):
            best = (gap, value)
    return best[1] if best else None


def _fill_estimates(rows: list[dict[str, Any]], points: list[tuple[Any, float]], source: str, match: Any) -> int:
    """Fill ``estimate`` where Awareness had none. Returns how many rows were filled."""
    if not points:
        return 0
    filled = 0
    for row in rows:
        if row["estimate"] is not None:
            continue
        report_day = parse_day(row["date"])
        if report_day is None:
            continue
        estimate = match(report_day, points)
        if estimate is None:
            continue
        row["estimate"] = estimate
        row["value_sources"]["eps_estimate"] = source
        if row["surprisePercent"] is None and row["actual"] is not None and estimate != 0:
            row["surprisePercent"] = (row["actual"] - estimate) / abs(estimate) * 100
            row["value_sources"]["eps_surprise_pct"] = f"computed from {source} estimate"
        filled += 1
    return filled


def _reference_empty(instrument: Instrument) -> dict[str, Any]:
    return {
        "status": "empty",
        "rows": [],
        "next_report": None,
        "methodology": (
            "Reference mode is kept for layout only and carries no earnings figures. "
            "Turn MODE to live to see reported EPS, consensus and surprise."
        ),
        "reason": "reference_mode_has_no_figures",
        "symbol": instrument.symbol,
        "next_actions": ["Switch MODE to live", "Pick another ticker"],
    }
