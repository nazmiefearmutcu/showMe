"""SOVR — Sovereign Monitor (10Y yields, spreads vs benchmarks, agency ratings).

For each selected country: the latest 10-year government yield from the keyless
OECD long-term rate series (FRED ``IRLTLT01*M156N``), its spread in basis points
against Germany, the United States, Japan and China (only when both observations
are within 62 days of each other), the sovereign agency ratings read from the
Wikipedia "List of sovereign credit ratings" page, and a monthly history for the
chart. The euro-area AAA 10Y curve (ECB) is reported as an extra benchmark.

Honesty rules: a missing yield, spread or rating is null with a reason, never
zero and never an invented grade. CDS is reported as unavailable: no free,
licensable CDS quote feed exists, and the SRSK proxy is a modelled figure, not a
market quote. Nothing here is a template or a demo value.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.macro import sovereign_adapter as sov
from showme.engine.data_sources.macro import sovereign_curve_adapter as cv
from showme.engine.functions.calendar._common import parse_int
from showme.engine.functions.macro._curve_math import IMPLIED_METHOD_NOTE, implied_moves

BENCHMARKS: tuple[str, ...] = ("DEU", "USA", "JPN", "CHN")
MAX_PAIR_GAP_DAYS = 62
SOURCE_LABEL = "FRED OECD 10Y yields · ECB euro-area AAA · Wikipedia sovereign ratings"
# Full yield curves (several tenors): id -> (display name, source label). The UK has no tenor map yet.
CURVE_SOURCES: dict[str, tuple[str, str]] = {
    "USA": ("United States", "U.S. Treasury daily par yield curve"),
    "EA-AAA": ("Euro area AAA (ECB)", "ECB AAA government spot curve (Svensson)"),
    "JPN": ("Japan", "Ministry of Finance JGB yields"),
    "CAN": ("Canada", "Bank of Canada benchmark bond yields (Valet)"),
}
CURVE_SOURCE_KEYS: dict[str, str] = {
    "USA": "us_treasury_par",
    "EA-AAA": "ecb_aaa",
    "JPN": "mof_jgb",
    "CAN": "boc_benchmark",
}
CURVE_GAP_REASON = (
    "No keyless official curve source is wired for this sovereign yet; the 10Y OECD yield above is the only "
    "yield shown for it."
)
CURVE_GAP_REASONS: dict[str, str] = {
    "GBR": (
        "The Bank of England nominal curve is published as a workbook archive whose tenor map is not wired "
        "yet; only the 10Y OECD yield is shown."
    ),
}
CDS_REASON = (
    "No free, licensable CDS quote feed is wired. The SRSK proxy spread is a modelled figure, "
    "not a market quote, and is not shown here as CDS."
)
_METHODOLOGY = (
    "SOVR takes the monthly OECD long-term government bond yield for each country from FRED (keyless). "
    "A spread is the yield difference in basis points against a benchmark, computed only when both latest "
    "observations are within 62 days of each other; otherwise it is null. Ratings are the agency grades in the "
    "Wikipedia 'List of sovereign credit ratings' table for the revision shown; a cell the table does not "
    "grade is null. CDS is not available from a free licensable source and is reported as unavailable."
)
_FIELD_DICTIONARY = {
    "countries[].yield_10y_pct": "Latest 10Y government yield, percent. Null when the series has no observation.",
    "countries[].spreads_bp": "Yield minus benchmark yield in basis points, per benchmark ISO3. Null when not comparable.",
    "countries[].rating": "Agency ratings as the source page gives them (sp, moodys, fitch, dbrs). Null when not listed.",
    "countries[].cds_bp": "Always null: no free licensable CDS feed.",
    "history[].points[].v": "Monthly 10Y yield in percent for the chart.",
}


def _truthy(value: Any) -> bool:
    if isinstance(value, str):
        return value.strip().lower() not in ("", "0", "false", "no", "off")
    return bool(value) if value is not None else True


def _normalise_countries(raw: Any) -> tuple[list[str], list[str]]:
    all_codes = [row[0] for row in sov.COUNTRIES]
    if raw in (None, "", []):
        return all_codes, []
    items = raw.split(",") if isinstance(raw, str) else list(raw) if isinstance(raw, (list, tuple)) else []
    selected: list[str] = []
    warnings: list[str] = []
    for item in items:
        code = str(item).strip().upper()
        if not code:
            continue
        if sov.country_by_iso3(code) is None:
            warnings.append(f"Country '{code}' is not in the sovereign set and was ignored.")
            continue
        if code not in selected:
            selected.append(code)
    if not selected:
        warnings.append("No valid country was selected; showing the full sovereign set.")
        return all_codes, warnings
    return selected, warnings


# The whole call must answer inside the server's 14 s function limit. FRED's
# keyless CSV endpoint is slow on a cold cache, so the answer uses what arrived
# within this budget; late fetches keep running and fill the 15-minute FRED
# cache for the next refresh instead of being thrown away.
SOURCE_BUDGET_S = 11.0
# How soon the pane should ask again when some sources were still loading.
RETRY_AFTER_S = 15


class _Late(Exception):
    """A source that had not answered when the budget ran out."""


def _swallow(task: "asyncio.Future[Any]") -> None:
    if not task.cancelled():
        task.exception()  # retrieve, so a late failure is not logged as unhandled


async def _gather_within(coros: list[Any], budget: float) -> list[Any]:
    tasks = [asyncio.ensure_future(c) for c in coros]
    done, pending = await asyncio.wait(tasks, timeout=budget)
    for task in pending:
        task.add_done_callback(_swallow)
    out: list[Any] = []
    for task in tasks:
        if task in done:
            exc = task.exception()
            out.append(exc if exc is not None else task.result())
        else:
            out.append(_Late(f"no answer within {budget:.0f} s (still loading; shown on the next refresh)"))
    return out


def _unpack(result: Any) -> tuple[Any, str | None]:
    if isinstance(result, _Late):
        return None, str(result)
    if isinstance(result, BaseException):
        return None, f"{type(result).__name__}"
    return result


def _latest(observations: list[tuple[str, float]] | None) -> tuple[str, float] | None:
    return observations[-1] if observations else None


def _spread_bp(a: tuple[str, float] | None, b: tuple[str, float] | None) -> float | None:
    if a is None or b is None:
        return None
    gap = abs((datetime.fromisoformat(a[0]) - datetime.fromisoformat(b[0])).days)
    if gap > MAX_PAIR_GAP_DAYS:
        return None
    return round((a[1] - b[1]) * 100, 1)


def _epoch_ms(day: str) -> int:
    return int(datetime.fromisoformat(day).replace(tzinfo=UTC).timestamp() * 1000)


def _rating_for(iso3: str, table: dict[str, dict[str, str | None]], status: str) -> dict[str, str | None] | None:
    if status != "ok":
        return None
    return table.get(iso3)


@FunctionRegistry.register
class SOVRFunction(BaseFunction):
    code = "SOVR"
    name = "Sovereign Monitor"
    category = "macro"
    description = (
        "Sovereign 10Y yields by country from keyless OECD series, spreads in bp against Germany, the US, Japan "
        "and China, agency ratings from the sovereign ratings table, ECB euro-area AAA benchmark. CDS is "
        "reported as unavailable (no free licensable source)."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        now = datetime.now(UTC)
        selected, warnings = _normalise_countries(params.get("countries"))
        history_months = parse_int(params.get("history_months"), default=60, floor=12, ceiling=240)
        live = _truthy(params.get("live", True))

        if not live:
            data = self._payload(
                status="not_requested",
                reason="Live overlay is off, so no yields or ratings were requested.",
                countries=[self._gap_row(iso3, "live overlay is off") for iso3 in selected],
                benchmarks=[],
                history=[],
                history_months=history_months,
                ratings={"status": "not_requested", "reason": "live overlay is off"},
                as_of=None,
                curves=self._curves_block(
                    status="not_requested",
                    reason="Live overlay is off, so no yield curves were requested.",
                    entries=[],
                    not_covered=[],
                    now=now,
                ),
                now=now,
            )
            return self._result(data, warnings, live=False)

        lookback_days = history_months * 31 + 31
        wanted = list(dict.fromkeys(selected + list(BENCHMARKS)))
        tasks: list[Any] = [sov.fetch_fred_series(sov.country_by_iso3(c)[3], lookback_days) for c in wanted]
        tasks.append(sov.fetch_ecb_aaa_10y(history_months))
        tasks.append(sov.fetch_ratings_page())
        curve_base = len(tasks)
        curve_ids = list(CURVE_SOURCES)
        tasks.extend([cv.fetch_us_curve(), cv.fetch_ecb_aaa_curve(), cv.fetch_jgb_curve(), cv.fetch_boc_curve()])
        results = await _gather_within(tasks, SOURCE_BUDGET_S)

        series: dict[str, tuple[list[tuple[str, float]] | None, str | None]] = {}
        for index, iso3 in enumerate(wanted):
            obs, error = _unpack(results[index])
            series[iso3] = (obs, error)
        ecb_obs, ecb_error = _unpack(results[len(wanted)])
        page, ratings_error = _unpack(results[len(wanted) + 1])
        curve_entries = []
        any_curve_late = False
        for offset, curve_id in enumerate(curve_ids):
            raw = results[curve_base + offset]
            any_curve_late = any_curve_late or isinstance(raw, _Late)
            curve, curve_error = _unpack(raw)
            name, label = CURVE_SOURCES[curve_id]
            curve_entries.append(self._curve_entry(curve_id, name, label, curve, curve_error))
        not_covered = [
            {"iso3": c, "name": sov.country_by_iso3(c)[2], "reason": CURVE_GAP_REASONS.get(c, CURVE_GAP_REASON)}
            for c in selected
            if c not in CURVE_SOURCES
        ]
        curves = self._curves_block(
            status=self._curves_status(curve_entries, any_curve_late),
            reason=None,
            entries=curve_entries,
            not_covered=not_covered,
            now=now,
        )

        table, ratings_status, ratings_reason = self._ratings(page, ratings_error, selected)

        rows: list[dict[str, Any]] = []
        for iso3 in selected:
            obs, error = series[iso3]
            last = _latest(obs)
            spreads = {
                b: (None if b == iso3 else _spread_bp(last, _latest(series[b][0])))
                for b in BENCHMARKS
            }
            meta = sov.country_by_iso3(iso3)
            rows.append({
                "iso3": iso3,
                "iso2": meta[1],
                "name": meta[2],
                "yield_10y_pct": round(last[1], 3) if last else None,
                "yield_as_of": last[0] if last else None,
                "yield_source": f"FRED {meta[3]} (OECD long-term rate, monthly)" if last else None,
                "yield_gap_reason": None if last else (error or "no observation"),
                "spreads_bp": spreads,
                "rating": _rating_for(iso3, table, ratings_status),
                "cds_bp": None,
                "cds_status": "unavailable",
            })

        benchmarks = []
        for iso3 in BENCHMARKS:
            obs, error = series[iso3]
            last = _latest(obs)
            meta = sov.country_by_iso3(iso3)
            benchmarks.append({
                "iso3": iso3,
                "name": meta[2],
                "yield_10y_pct": round(last[1], 3) if last else None,
                "as_of": last[0] if last else None,
                "gap_reason": None if last else (error or "no observation"),
            })
        ecb_last = _latest(ecb_obs)
        benchmarks.append({
            "iso3": "EA-AAA",
            "name": "Euro area AAA curve (ECB)",
            "yield_10y_pct": round(ecb_last[1], 3) if ecb_last else None,
            "as_of": ecb_last[0] if ecb_last else None,
            "gap_reason": None if ecb_last else (ecb_error or "no observation"),
        })

        history = []
        for iso3 in selected:
            obs = series[iso3][0] or []
            tail = obs[-history_months:]
            history.append({
                "iso3": iso3,
                "name": sov.country_by_iso3(iso3)[2],
                "points": [{"t": _epoch_ms(day), "v": round(value, 3)} for day, value in tail],
            })

        with_yield = [r for r in rows if r["yield_10y_pct"] is not None]
        first_error = next((r["yield_gap_reason"] for r in rows if r["yield_gap_reason"]), None)
        any_late = any(isinstance(res, _Late) for res in results)
        if not with_yield and any_late:
            # Cold FRED cache: the fetches are still running and fill the cache;
            # the pane asks again shortly instead of waiting for the hourly refresh.
            status = "loading"
            reason = (
                "FRED's keyless download is slow on a cold start; the yields are still loading "
                f"and are shown on the next refresh (about {RETRY_AFTER_S} s)."
            )
        elif not with_yield:
            status = "provider_unavailable"
            reason = f"No 10Y yield could be read for the selected countries ({first_error or 'provider gave no data'})."
        elif len(with_yield) < len(rows):
            status = "partial"
            reason = f"{len(with_yield)} of {len(rows)} countries have a yield; the others show a gap with the reason."
        else:
            status = "ok"
            reason = None
        dates = [r["yield_as_of"] for r in rows if r["yield_as_of"]]
        as_of = max(dates) if dates else None
        data = self._payload(
            status=status,
            reason=reason,
            countries=rows,
            benchmarks=benchmarks,
            history=history,
            history_months=history_months,
            ratings={
                "status": ratings_status,
                "reason": ratings_reason,
                "page": page["title"] if page else sov.WIKI_PAGE.replace("_", " "),
                "revision_id": page.get("revid") if page else None,
                "retrieved": page.get("retrieved") if page else None,
                "license": "Wikipedia text, CC BY-SA 4.0",
            },
            as_of=as_of,
            curves=curves,
            now=now,
        )
        if any_curve_late and data["retry_after_s"] is None:
            # A curve download (the Treasury file is slow) is still running while the yields are ready:
            # ask again soon so the curve appears on the next answer, not at the hourly refresh.
            data["retry_after_s"] = RETRY_AFTER_S
        sources = ["fred_oecd_10y"] if with_yield else []
        if ecb_last:
            sources.append("ecb_yield_curve")
        if ratings_status == "ok":
            sources.append("wikipedia_sovereign_ratings")
        sources.extend(e["source_key"] for e in curve_entries if e["points"])
        return self._result(data, warnings, live=status in ("ok", "partial"), sources=sources)

    @staticmethod
    def _ratings(
        page: dict[str, Any] | None, error: str | None, selected: list[str]
    ) -> tuple[dict[str, dict[str, str | None]], str, str | None]:
        if page is None:
            return {}, "unavailable", f"The ratings page could not be read ({error or 'no page'})."
        table_rows, parse_error = sov.parse_rating_table(str(page.get("wikitext") or ""))
        if parse_error is not None:
            return {}, "unavailable", f"The ratings page layout was not recognised ({parse_error})."
        table: dict[str, dict[str, str | None]] = {}
        for row in table_rows:
            iso3 = sov.match_country(row["country"])
            if iso3 and iso3 not in table:
                table[iso3] = {k: row[k] for k in ("sp", "moodys", "fitch", "dbrs")}
        if not any(code in table for code in selected):
            return table, "no_match", "None of the selected countries is listed in the ratings table."
        return table, "ok", None

    @staticmethod
    def _curve_entry(
        curve_id: str,
        name: str,
        label: str,
        curve: dict[str, list[tuple[str, float]]] | None,
        error: str | None,
    ) -> dict[str, Any]:
        points = cv.latest_points(curve) if curve else []
        dates = [p["as_of"] for p in points]
        return {
            "id": curve_id,
            "name": name,
            "source": label,
            "source_key": CURVE_SOURCE_KEYS[curve_id],
            "as_of": max(dates) if dates else None,
            "points": points,
            "implied": implied_moves(points) if points else [],
            "gap_reason": None if points else (error or "no observations"),
        }

    @staticmethod
    def _curves_status(entries: list[dict[str, Any]], any_late: bool) -> str:
        with_points = [e for e in entries if e["points"]]
        if not with_points:
            return "loading" if any_late else "provider_unavailable"
        return "ok" if len(with_points) == len(entries) else "partial"

    @staticmethod
    def _curves_block(
        *,
        status: str,
        reason: str | None,
        entries: list[dict[str, Any]],
        not_covered: list[dict[str, Any]],
        now: datetime,
    ) -> dict[str, Any]:
        tenors: dict[str, float] = {}
        for entry in entries:
            for point in entry["points"]:
                tenors[point["tenor"]] = point["years"]
        dates = [e["as_of"] for e in entries if e["as_of"]]
        if reason is None and status != "ok":
            failed = [e for e in entries if not e["points"]]
            if status == "partial":
                reason = f"{len(entries) - len(failed)} of {len(entries)} curves have points; the others show a reason."
            elif status == "loading":
                reason = "Curve sources are still loading and are shown on the next refresh."
            elif status == "provider_unavailable" and failed:
                reason = f"No curve source answered ({failed[0]['gap_reason']})."
            elif status == "provider_unavailable":
                reason = "No yield curve was requested."
        return {
            "status": status,
            "reason": reason,
            "as_of": max(dates) if dates and status in ("ok", "partial") else None,
            "fetched_at": now.isoformat(),
            "tenors": [{"label": t, "years": y} for t, y in sorted(tenors.items(), key=lambda item: item[1])],
            "countries": entries,
            "not_covered": not_covered,
            "method": IMPLIED_METHOD_NOTE,
            "source": "U.S. Treasury · ECB AAA · Ministry of Finance Japan · Bank of Canada",
        }

    @staticmethod
    def _gap_row(iso3: str, reason: str) -> dict[str, Any]:
        meta = sov.country_by_iso3(iso3)
        return {
            "iso3": iso3,
            "iso2": meta[1],
            "name": meta[2],
            "yield_10y_pct": None,
            "yield_as_of": None,
            "yield_source": None,
            "yield_gap_reason": reason,
            "spreads_bp": {b: None for b in BENCHMARKS},
            "rating": None,
            "cds_bp": None,
            "cds_status": "unavailable",
        }

    @staticmethod
    def _payload(
        *,
        status: str,
        reason: str | None,
        countries: list[dict[str, Any]],
        benchmarks: list[dict[str, Any]],
        history: list[dict[str, Any]],
        history_months: int,
        ratings: dict[str, Any],
        as_of: str | None,
        curves: dict[str, Any],
        now: datetime,
    ) -> dict[str, Any]:
        return {
            "curves": curves,
            "status": status,
            "reason": reason,
            "source": SOURCE_LABEL,
            "source_key": "sovereign_monitor",
            "source_mode": (
                "live_official" if status in ("ok", "partial") else "unavailable" if status == "loading" else status
            ),
            # Set while a cold cache is still filling: the pane asks again after this many seconds.
            "retry_after_s": RETRY_AFTER_S if status == "loading" else None,
            "as_of": as_of if status in ("ok", "partial") else None,
            "fetched_at": now.isoformat(),
            "countries": countries,
            "benchmarks": benchmarks,
            "history": history,
            "history_months": history_months,
            "benchmark_codes": list(BENCHMARKS),
            "ratings": ratings,
            "cds": {"status": "unavailable", "reason": CDS_REASON},
            "methodology": _METHODOLOGY,
            "field_dictionary": _FIELD_DICTIONARY,
        }

    @staticmethod
    def _result(data: dict[str, Any], warnings: list[str], *, live: bool, sources: list[str] | None = None) -> FunctionResult:
        return FunctionResult(
            code=SOVRFunction.code,
            instrument=None,
            data=data,
            sources=sources or [],
            warnings=[*warnings, *([data["reason"]] if data.get("reason") and data["status"] != "ok" else [])],
            metadata={
                "live": live,
                "data_mode": data["source_mode"],
                "source": SOURCE_LABEL,
                "ratings_status": data["ratings"].get("status"),
                "cds_status": "unavailable",
            },
        )
