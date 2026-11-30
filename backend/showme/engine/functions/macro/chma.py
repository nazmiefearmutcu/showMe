"""CHMA — China macro series from the National Bureau of Statistics (NBS) releases, keyless.

Five series from the Eastmoney datacenter NBS reports: CPI (year on year), PPI (year on
year), GDP growth (year to date, year on year) and the official PMI for manufacturing and
non-manufacturing. Every series is laid on a full calendar axis, so a month the report
does not carry is a gap (null), never a zero. The basis of each series is stated: CPI and
PPI are year-on-year rates, GDP is a cumulative year-to-date rate, and PMI is a level on a
diffusion index (50 separates expansion from contraction). The release date of each
report month comes from the NBS release list (stats.gov.cn, keyless), matched by title;
a month the list does not name, or a list that could not be read in full, keeps
release_date null with a stated release_date_state.
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.macro import cn_endpoint_adapter as cn
from showme.engine.data_sources.macro import nbs_release_calendar as nbs

SOURCE_LABEL = "National Bureau of Statistics of China (NBS), via Eastmoney datacenter (keyless)"
SOURCE_KEY = "nbs_china_eastmoney"
ROWS_PER_REPORT = 100
PMI_EXPANSION_LEVEL = 50.0

_PMI_BASIS = "Level, diffusion index (50 separates expansion from contraction)"
SERIES_SPECS: tuple[dict[str, Any], ...] = (
    {"key": "cpi", "label": "CPI, national", "endpoint": "em_rpt_cn_cpi", "column": "NATIONAL_SAME",
     "basis": "YoY", "unit": "% change on a year earlier", "frequency": "monthly", "period": "month"},
    {"key": "ppi", "label": "PPI", "endpoint": "em_rpt_cn_ppi", "column": "BASE_SAME",
     "basis": "YoY", "unit": "% change on a year earlier", "frequency": "monthly", "period": "month"},
    {"key": "gdp", "label": "GDP growth", "endpoint": "em_rpt_cn_gdp", "column": "SUM_SAME",
     "basis": "YoY, cumulative year to date", "unit": "% change on a year earlier",
     "frequency": "quarterly", "period": "quarter"},
    {"key": "pmi_manufacturing", "label": "PMI, manufacturing", "endpoint": "em_rpt_cn_pmi",
     "column": "MAKE_INDEX", "basis": _PMI_BASIS, "unit": "index", "frequency": "monthly", "period": "month"},
    {"key": "pmi_non_manufacturing", "label": "PMI, non-manufacturing", "endpoint": "em_rpt_cn_pmi",
     "column": "NMAKE_INDEX", "basis": _PMI_BASIS, "unit": "index", "frequency": "monthly", "period": "month"},
)
SERIES_KEYS: tuple[str, ...] = tuple(spec["key"] for spec in SERIES_SPECS)

_METHODOLOGY = (
    "CHMA reads the NBS CPI, PPI, GDP and PMI reports through the keyless Eastmoney datacenter. Each series is laid "
    "on a full calendar axis from its first to its last reported period; a period the report does not carry is a "
    "gap (null), never zero. CPI and PPI are year-on-year rates; GDP is the year-to-date rate at each quarter end; "
    "PMI is an index level, not a change rate. The release date of each month is taken from the NBS release list "
    "(stats.gov.cn, keyless) by matching its title; release_date_state says whether it is dated, not listed, before "
    "the list window, or unreadable. A provider failure is a named state for that series; other series are still returned."
)
_FIELD_DICTIONARY = {
    "series[].observations[]": "One entry per calendar period; value is null where the report has no figure.",
    "series[].basis": "YoY, cumulative YoY (GDP) or index level (PMI); the unit states the measure.",
    "rows[].release_date": "NBS release date from the NBS release list title match; null where not dated.",
    "rows[].release_date_state": "dated, not_listed, before_list_window, list_incomplete or list_unavailable.",
    "release_calendar": "The NBS release list read: status, pages read out of total, oldest and newest list dates.",
    "as_of": "Latest period with a figure across the returned series.",
}

_RELEASE_GROUP = {"cpi": "cpi", "ppi": "ppi", "gdp": "gdp", "pmi_manufacturing": "pmi", "pmi_non_manufacturing": "pmi"}


def _release_state(
    release_date: str | None, group: str, date: str, release: dict[str, Any] | None
) -> str:
    """Why a month has or lacks a release date. Never guessed: a gap names its cause."""
    if release_date is not None:
        return "dated"
    if release is None or release.get("status") == "unavailable":
        return "list_unavailable"
    if release.get("status") == "partial":
        return "list_incomplete"
    covers_from = release.get("covers_from")
    if covers_from and date[:7] < covers_from[:7]:
        return "before_list_window"
    return "not_listed"


def _as_number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def _month_axis(months: list[str], step: int) -> list[str]:
    """Every calendar month from the earliest to the latest, ``step`` months apart."""
    if not months:
        return []
    year, month = (int(part) for part in min(months).split("-"))
    last_year, last_month = (int(part) for part in max(months).split("-"))
    out: list[str] = []
    while (year, month) <= (last_year, last_month):
        out.append(f"{year:04d}-{month:02d}")
        month += step
        while month > 12:
            month -= 12
            year += 1
    return out


def _quarter_label(month: str) -> str:
    year, mm = month.split("-")
    return f"{year}-Q{(int(mm) - 1) // 3 + 1} (year to date)"


def build_series(
    spec: dict[str, Any],
    rows: list[dict[str, Any]],
    release: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Gap-filled observations for one series, read from its report rows (no network).

    ``release`` is the NBS release-list result (see nbs_release_calendar); without it every
    month is stated as list_unavailable rather than guessed.
    """
    figures: dict[str, float | None] = {}
    for row in rows:
        report_date = row.get("REPORT_DATE")
        if not isinstance(report_date, str) or len(report_date) < 7:
            continue
        figures[report_date[:7]] = _as_number(row.get(spec["column"]))
    step = 3 if spec["period"] == "quarter" else 1
    group = _RELEASE_GROUP.get(spec["key"], spec["key"])
    release_index = (release or {}).get("index") or {}
    observations: list[dict[str, Any]] = []
    for month in _month_axis(list(figures), step):
        period = _quarter_label(month) if spec["period"] == "quarter" else month
        date = f"{month}-01"
        year, mm = (int(part) for part in month.split("-"))
        release_date = nbs.release_date_for(release_index, group, year, mm)
        observations.append({
            "date": date,
            "period": period,
            "value": figures.get(month),
            "release_date": release_date,
            "release_date_state": _release_state(release_date, group, date, release),
        })
    return observations


def _latest_date(observations: list[dict[str, Any]]) -> str | None:
    dated = [item["date"] for item in observations if item["value"] is not None]
    return max(dated) if dated else None


def _payload(
    *,
    status: str,
    reason: str | None,
    series: list[dict[str, Any]],
    fetched_at: str,
    requested: str,
    from_cache: bool,
    release: dict[str, Any] | None = None,
) -> dict[str, Any]:
    ok = status == "ok"
    rows = [
        {
            "series": item["key"],
            "label": item["label"],
            "period": obs["period"],
            "date": obs["date"],
            "value": obs["value"],
            "unit": item["unit"],
            "basis": item["basis"],
            "source": SOURCE_LABEL,
            "release_date": obs.get("release_date"),
            "release_date_state": obs.get("release_date_state", "list_unavailable"),
        }
        for item in series
        for obs in item["observations"]
    ]
    release_calendar = {
        key: (release or {}).get(key)
        for key in ("status", "reason", "source", "pages_read", "pages_total", "as_of", "covers_from", "from_cache")
    } if release else {"status": "unavailable", "reason": "release list not read"}
    as_of_values = [item["as_of"] for item in series if item["as_of"]]
    return {
        "status": status,
        "reason": reason,
        "requested": requested,
        "source": SOURCE_LABEL,
        "source_key": SOURCE_KEY,
        "source_mode": "live_official" if ok else status,
        "as_of": max(as_of_values) if ok and as_of_values else None,
        "fetched_at": fetched_at,
        "from_cache": from_cache,
        "series": series,
        "series_keys": list(SERIES_KEYS),
        "release_calendar": release_calendar,
        "rows": rows,
        "row_count": len(rows),
        "methodology": _METHODOLOGY,
        "field_dictionary": _FIELD_DICTIONARY,
    }


@FunctionRegistry.register
class CHMAFunction(BaseFunction):
    code = "CHMA"
    name = "China Macro (NBS)"
    category = "macro"
    description = (
        "China NBS macro series, keyless via the Eastmoney datacenter: CPI, PPI, GDP growth and PMI "
        "(manufacturing and non-manufacturing), each with its basis, gaps kept as gaps, and the source named."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        now = datetime.now(UTC).isoformat()
        requested = str(params.get("series") or "all").strip().lower()
        if requested in ("", "all"):
            chosen = list(SERIES_SPECS)
        else:
            chosen = [spec for spec in SERIES_SPECS if spec["key"] == requested]
            if not chosen:
                reason = f"Unknown series '{requested}'. Choose all or one of: {', '.join(SERIES_KEYS)}."
                data = _payload(status="input_error", reason=reason, series=[], fetched_at=now,
                                requested=requested, from_cache=False)
                return self._result(data, [reason], live=False)

        endpoint_ids = list(dict.fromkeys(spec["endpoint"] for spec in chosen))
        # The NBS release list runs beside the Eastmoney reports; it never raises into this call.
        release_future = asyncio.ensure_future(nbs.fetch_release_index())
        outcomes = await asyncio.gather(
            *(cn.run_endpoint(cn.ENDPOINTS_BY_ID[eid], {"count": ROWS_PER_REPORT}) for eid in endpoint_ids)
        )
        try:
            release = await release_future
        except Exception as exc:  # noqa: BLE001 - a failed list read is a named state, not a crash
            release = {"status": "unavailable", "reason": f"NBS release list failed ({type(exc).__name__})",
                       "source": nbs.SOURCE_LABEL, "source_key": nbs.SOURCE_KEY, "index": {},
                       "pages_read": 0, "pages_total": 0, "as_of": None, "covers_from": None,
                       "from_cache": False}
        by_endpoint = dict(zip(endpoint_ids, outcomes))

        series_out: list[dict[str, Any]] = []
        for spec in chosen:
            outcome = by_endpoint[spec["endpoint"]]
            observations = (
                build_series(spec, outcome.get("rows") or [], release) if outcome["status"] == "ok" else []
            )
            has_figures = any(item["value"] is not None for item in observations)
            if outcome["status"] == "ok" and has_figures:
                status, reason = "ok", None
            elif outcome["status"] == "ok":
                status, reason = "no_data", "The NBS report has no figures for this series."
            else:
                status, reason = outcome["status"], outcome.get("reason")
            series_out.append({
                "key": spec["key"],
                "label": spec["label"],
                "endpoint_id": spec["endpoint"],
                "basis": spec["basis"],
                "unit": spec["unit"],
                "frequency": spec["frequency"],
                "source": SOURCE_LABEL,
                "status": status,
                "reason": reason,
                "as_of": _latest_date(observations),
                "pmi_expansion_level": PMI_EXPANSION_LEVEL if spec["key"].startswith("pmi") else None,
                "observations": observations if status == "ok" else [],
            })

        if any(item["status"] == "ok" for item in series_out):
            status, reason = "ok", None
        else:
            status = series_out[0]["status"] if series_out else "input_error"
            reason = "; ".join(item["reason"] for item in series_out if item["reason"]) or None
        from_cache = bool(outcomes) and all(bool(outcome.get("from_cache")) for outcome in outcomes)
        data = _payload(status=status, reason=reason, series=series_out, fetched_at=now,
                        requested=requested, from_cache=from_cache, release=release)
        warnings = [item["reason"] for item in series_out if item["status"] != "ok" and item["reason"]]
        if release.get("status") != "ok" and series_out:
            warnings.append(f"release dates: {release.get('reason') or 'NBS release list not read'}")
        return self._result(data, warnings, live=status == "ok")

    @staticmethod
    def _result(data: dict[str, Any], warnings: list[str], *, live: bool) -> FunctionResult:
        ok = data["status"] == "ok"
        return FunctionResult(
            code=CHMAFunction.code,
            instrument=None,
            data=data,
            sources=[SOURCE_KEY] if ok else [],
            warnings=warnings,
            metadata={
                "live": live,
                "data_mode": data["source_mode"],
                "source": SOURCE_LABEL,
                "cache_hit": bool(data.get("from_cache")),
                "series": [item["key"] for item in data["series"]],
            },
        )


__all__ = ["CHMAFunction", "SERIES_KEYS", "SERIES_SPECS", "build_series"]
