"""TRDF — Trade Flows from UN Comtrade (keyless public preview).

For one reporter country and year: the bilateral partner table (exports,
imports, total, balance, share of the reporter's trade, change against the
prior year), the top-N partners for the chord diagram, and the commodity
breakdown by HS 2-digit chapter with the reporter's World trade.

Values are US dollars as Comtrade reports them. A partner whose flow or
prior-year figure is missing gets null (a gap), never zero. Every answer
names its source and the data year; a rate-limited, unreachable or empty
provider is reported as such instead of being filled in.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.macro import comtrade_adapter as comtrade
from showme.engine.data_sources.macro import wits_adapter as wits
from showme.engine.functions.calendar._common import parse_int

SOURCE_LABEL = "UN Comtrade public preview (keyless)"
SOURCE_ID = "un_comtrade:preview"
DEFAULT_REPORTER = "USA"
DEFAULT_TOP_N = 15
# TOP "All" in the pane sends this ceiling: every partner the preview reports for the year (partner_count says how many).
ALL_PARTNERS_TOP_N = 300
MIN_YEAR = 1988
WORLD_CODE = 0
FLOW_CODES = {"exports": "X", "imports": "M", "both": "X,M"}
FETCH_FLOW_CODES = "X,M"
FLOW_RANK_KEY = {"exports": "exports_usd", "imports": "imports_usd", "both": "total_usd"}

_METHODOLOGY = (
    "TRDF reads UN Comtrade annual HS trade for one reporter from the keyless public preview endpoint. "
    "exports_usd and imports_usd are the reporter's flows with each partner in US dollars. total_usd is "
    "exports plus imports and balance_usd is exports minus imports; both are null when either flow is "
    "missing. share is the partner's value over the reporter's World value for the ranked flow. yoy is the "
    "change in total_usd against the prior year, null when the prior year is missing. World (partner code 0) "
    "is the reporter total and is not ranked. Partner codes can include non-country areas. commodities "
    "splits the reporter's World trade by HS 2-digit chapter. Responses are cached for 7 days; a rate-limited "
    "or empty provider is reported as provider_unavailable or no_data."
)
_FIELD_DICTIONARY = {
    "partners[].exports_usd": "Reporter exports to the partner, USD. Null when not reported.",
    "partners[].imports_usd": "Reporter imports from the partner, USD. Null when not reported.",
    "partners[].total_usd": "Exports plus imports, USD. Null when either flow is missing.",
    "partners[].balance_usd": "Exports minus imports, USD. Positive is a surplus with the partner.",
    "partners[].share": "Partner value over the reporter World value for the ranked flow (0 to 1).",
    "partners[].yoy": "Change in total_usd against the prior year (ratio, 0.1 = +10%).",
    "commodities[].total_usd": "Reporter World trade in the HS 2-digit chapter, exports plus imports, USD.",
    "partners[].tariff_pct": "WITS MFN simple average tariff on the reporter's imports from the partner, percent. Null when WITS has no row or is unavailable.",
    "wits.status": "ok, no_data, provider_unavailable, unavailable or not_requested. Only ok carries tariff rows.",
    "wits.rows[].tariff_pct": "WITS MFN simple average tariff for the partner ISO3, percent.",
}


def _to_int(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _number(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if number == number and abs(number) != float("inf") else None


def _flow_map(rows: list[dict[str, Any]], flow_letter: str) -> dict[int, float | None]:
    """Partner code -> primary value for one flow. The first row per partner wins."""
    out: dict[int, float | None] = {}
    for row in rows:
        if str(row.get("flowCode") or "").upper() != flow_letter:
            continue
        code = _to_int(row.get("partnerCode"))
        if code is None or code in out:
            continue
        out[code] = _number(row.get("primaryValue"))
    return out


def _sum_or_none(a: float | None, b: float | None) -> float | None:
    return None if a is None or b is None else a + b


def _resolve_reporter(token: str, by_iso3: dict[str, int], names: dict[int, str]) -> tuple[dict[str, Any] | None, str | None]:
    text = token.strip().upper()
    if text.isdigit():
        code = int(text)
    else:
        code = by_iso3.get(text, -1)
        if code < 0:
            return None, f"Unknown reporter '{token}'. Use an ISO3 code such as USA, DEU or TUR."
    iso3 = next((iso for iso, value in by_iso3.items() if value == code), None)
    return {"code": code, "iso3": iso3, "name": names.get(code)}, None


def _parse_commodity(value: Any) -> tuple[str | None, str | None]:
    text = str(value or "TOTAL").strip().upper()
    if text in {"", "TOTAL"}:
        return "TOTAL", None
    if text.isdigit() and 1 <= len(text) <= 2:
        return text.zfill(2), None
    return None, f"Commodity must be TOTAL or a 2-digit HS chapter, got '{value}'."


def _parse_year(value: Any, ceiling: int) -> tuple[int | None, str | None]:
    if value in (None, ""):
        # UN Comtrade publishes annual data with a lag of well over a year, so
        # the default is two years back (the last year with broad coverage).
        return ceiling - 2, None
    year = _to_int(str(value).strip())
    if year is None or not (MIN_YEAR <= year <= ceiling):
        return None, f"Year must be between {MIN_YEAR} and {ceiling}, got '{value}'."
    return year, None


def _build_partners(
    current: list[dict[str, Any]],
    prior: list[dict[str, Any]] | None,
    flow: str,
    top_n: int,
) -> tuple[list[dict[str, Any]], int, dict[str, Any]]:
    """Ranked partner rows, the partner count and the reporter World totals."""
    x_now, m_now = _flow_map(current, "X"), _flow_map(current, "M")
    if prior is not None:
        x_prev, m_prev = _flow_map(prior, "X"), _flow_map(prior, "M")
    codes = sorted((set(x_now) | set(m_now)) - {WORLD_CODE})
    world_x, world_m = x_now.get(WORLD_CODE), m_now.get(WORLD_CODE)
    world_total = _sum_or_none(world_x, world_m)
    world_key = {"exports": world_x, "imports": world_m, "both": world_total}[flow]
    prior_world_total = _sum_or_none(x_prev.get(WORLD_CODE), m_prev.get(WORLD_CODE)) if prior is not None else None

    partners: list[dict[str, Any]] = []
    for code in codes:
        exports, imports = x_now.get(code), m_now.get(code)
        total = _sum_or_none(exports, imports)
        prior_total = None
        if prior is not None:
            prior_total = _sum_or_none(x_prev.get(code), m_prev.get(code))
        balance = None if exports is None or imports is None else exports - imports
        yoy = None
        if total is not None and prior_total not in (None, 0):
            yoy = total / prior_total - 1
        key_value = {"exports": exports, "imports": imports, "both": total}[flow]
        share = None
        if key_value is not None and world_key not in (None, 0):
            share = key_value / world_key
        partners.append({
            "partner_code": code,
            "partner": None,
            "iso3": None,
            "exports_usd": exports,
            "imports_usd": imports,
            "total_usd": total,
            "balance_usd": balance,
            "share": share,
            "prior_total_usd": prior_total,
            "yoy": yoy,
        })

    key = FLOW_RANK_KEY[flow]
    partners.sort(key=lambda row: (row[key] is None, -(row[key] or 0.0), row["partner_code"]))
    totals = {
        "exports_usd": world_x,
        "imports_usd": world_m,
        "total_usd": world_total,
        "balance_usd": None if world_x is None or world_m is None else world_x - world_m,
        "prior_total_usd": prior_world_total,
    }
    return partners, len(partners), totals


def _build_commodities(rows: list[dict[str, Any]], names: dict[str, str]) -> list[dict[str, Any]]:
    exports: dict[str, float | None] = {}
    imports: dict[str, float | None] = {}
    for row in rows:
        code = str(row.get("cmdCode") or "").strip()
        if not (len(code) == 2 and code.isdigit()):
            continue
        flow = str(row.get("flowCode") or "").upper()
        target = exports if flow == "X" else imports if flow == "M" else None
        if target is None or code in target:
            continue
        target[code] = _number(row.get("primaryValue"))
    out = []
    for code in sorted(set(exports) | set(imports)):
        total = _sum_or_none(exports.get(code), imports.get(code))
        out.append({
            "code": code,
            "name": names.get(code),
            "exports_usd": exports.get(code),
            "imports_usd": imports.get(code),
            "total_usd": total,
        })
    out.sort(key=lambda row: (row["total_usd"] is None, -(row["total_usd"] or 0.0), row["code"]))
    return out


def _partner_directory(rows: list[dict[str, Any]]) -> tuple[dict[str, int], dict[int, str], dict[int, str]]:
    by_iso3: dict[str, int] = {}
    names: dict[int, str] = {}
    iso_by_code: dict[int, str] = {}
    for row in rows:
        code = _to_int(row.get("id"))
        if code is None:
            continue
        name = str(row.get("text") or "").strip()
        if name:
            names[code] = name
        iso3 = str(row.get("PartnerCodeIsoAlpha3") or "").strip().upper()
        if len(iso3) == 3 and iso3.isalpha():
            # Several historical areas share an ISO3 code (841 "USA and Puerto
            # Rico (...1980)" vs 842 "USA"): the current, unexpired area wins.
            expired = bool(str(row.get("entryExpiredDate") or "").strip())
            if iso3 not in by_iso3 or not expired:
                by_iso3[iso3] = code
            iso_by_code[code] = iso3
    return by_iso3, names, iso_by_code


def _wits_block(status: str, reason: str | None, rows: list[dict[str, Any]] | None) -> dict[str, Any]:
    return {
        "status": status,
        "reason": reason,
        "source": wits.PROVIDER_LABEL,
        "indicator": wits.INDICATORS["mfn_simple"],
        "indicator_name": "MFN simple average tariff (%)",
        "rows": rows or [],
    }


async def _wits_tariffs(
    reporter: dict[str, Any],
    year: int,
    partners: list[dict[str, Any]],
    *,
    want: bool,
) -> dict[str, Any]:
    """Partner tariff indicators from WITS, matched to the ranked partners by ISO3.

    One reporter-level call (all partners) keeps the pacing cost to a single request. A partner
    with no tariff row gets ``tariff_pct`` null, and an unavailable WITS leaves every value null.
    """
    if not want:
        for row in partners:
            row["tariff_pct"] = None
        return _wits_block("not_requested", "WITS was not requested.", None)
    iso3 = reporter.get("iso3")
    if not iso3:
        for row in partners:
            row["tariff_pct"] = None
        return _wits_block("unavailable", "the reporter has no ISO3 code for WITS.", None)
    try:
        rows = await wits.fetch_tariffs(iso3, year, "all", "all", wits.INDICATORS["mfn_simple"])
    except wits.WitsError as exc:
        for row in partners:
            row["tariff_pct"] = None
        return _wits_block("provider_unavailable", str(exc), None)
    if not rows:
        for row in partners:
            row["tariff_pct"] = None
        return _wits_block("no_data", f"WITS has no tariff rows for {iso3} in {year}.", None)
    by_partner: dict[str, float] = {}
    for row in rows:
        key = str(row.get("partner") or "").upper()
        if key and key not in by_partner:
            by_partner[key] = row["value"]
    matched = 0
    for row in partners:
        iso = str(row.get("iso3") or "").upper()
        row["tariff_pct"] = by_partner.get(iso) if iso else None
        if row["tariff_pct"] is not None:
            matched += 1
    listed = [{"partner_iso3": key, "tariff_pct": value} for key, value in sorted(by_partner.items())]
    if matched == 0:
        # WITS answered, but none of its partner keys is an ISO3 code the ranked partners carry
        # (or no ranked partner has a value). Say so instead of presenting a column of dashes as ok.
        return _wits_block(
            "no_data",
            f"WITS rows for {iso3} did not match any ranked partner by ISO3 code.",
            listed,
        )
    return _wits_block("ok", None, listed)


def _hs_chapter_names(rows: list[dict[str, Any]]) -> dict[str, str]:
    out: dict[str, str] = {}
    for row in rows:
        code = str(row.get("id") or "").strip()
        text = str(row.get("text") or "").strip()
        if len(code) == 2 and code.isdigit() and text:
            out[code] = text
    return out


@FunctionRegistry.register
class TRDFFunction(BaseFunction):
    code = "TRDF"
    name = "Trade Flows"
    category = "macro"
    description = (
        "Bilateral trade for a reporter country and year from UN Comtrade: partner table with exports, imports, "
        "balance, share and year-on-year change, the top partners for a chord view, and the HS chapter breakdown."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        now = datetime.now(UTC)
        ceiling = now.year
        flow_text = str(params.get("flow") or "both").strip().lower()
        flow = {"x": "exports", "m": "imports", "xm": "both", "mx": "both"}.get(flow_text, flow_text)
        top_n = parse_int(params.get("top_n"), default=DEFAULT_TOP_N, floor=1, ceiling=ALL_PARTNERS_TOP_N)
        year, year_error = _parse_year(params.get("year"), ceiling)
        commodity, commodity_error = _parse_commodity(params.get("commodity"))
        reporter_token = str(params.get("reporter") or DEFAULT_REPORTER)
        input_errors = [message for message in (
            None if flow in FLOW_CODES else f"Flow must be exports, imports or both, got '{flow_text}'.",
            year_error,
            commodity_error,
        ) if message]

        if input_errors:
            return self._result(
                status="input_error", reason=" ".join(input_errors), reporter=None, year=year,
                flow=flow, commodity=commodity, top_n=top_n, warnings=input_errors,
            )

        areas, areas_error = await comtrade.reference_rows(comtrade.PARTNER_AREAS_URL)
        by_iso3, names, iso_by_code = _partner_directory(areas or [])
        if areas is None and not reporter_token.strip().isdigit():
            reason = f"Country code table unavailable ({areas_error}). Pass the numeric UN M49 code instead."
            return self._result(
                status="provider_unavailable", reason=reason, reporter=None, year=year,
                flow=flow, commodity=commodity, top_n=top_n, warnings=[reason],
            )
        reporter, reporter_error = _resolve_reporter(reporter_token, by_iso3, names)
        if reporter_error is not None or reporter is None:
            return self._result(
                status="input_error", reason=reporter_error, reporter=None, year=year,
                flow=flow, commodity=commodity, top_n=top_n, warnings=[reporter_error],
            )
        reporter["iso3"] = reporter["iso3"] or iso_by_code.get(reporter["code"])
        reporter["name"] = reporter["name"] or names.get(reporter["code"])

        warnings: list[str] = []
        if areas is None:
            warnings.append(f"Partner names unavailable ({areas_error}); partners show codes.")

        # Always fetch both flows: the flow choice only ranks partners and picks the
        # chord side. Requesting a single flow would leave total, balance and YoY empty.
        flow_code = FETCH_FLOW_CODES
        current, error, current_cached = await comtrade.preview_rows(reporter["code"], year, flow_code, commodity)
        if error is not None:
            return self._result(
                status="provider_unavailable", reason=f"UN Comtrade did not answer: {error}.",
                reporter=reporter, year=year, flow=flow, commodity=commodity, top_n=top_n,
                warnings=[error], fetched_at=now,
            )
        if not current:
            return self._result(
                status="no_data",
                reason=(
                    f"UN Comtrade has no {commodity if commodity != 'TOTAL' else 'total'} trade rows for "
                    f"{reporter['name'] or reporter['code']} in {year}. The year may not be published yet."
                ),
                reporter=reporter, year=year, flow=flow, commodity=commodity, top_n=top_n,
                warnings=warnings, fetched_at=now,
            )

        prior, prior_error, prior_cached = await comtrade.preview_rows(
            reporter["code"], year - 1, flow_code, commodity,
        )
        if prior_error is not None or not prior:
            reason = prior_error or f"no rows for {year - 1}"
            warnings.append(f"Year-on-year change unavailable: {reason}.")
            prior = None
        partners, partner_count, totals = _build_partners(current, prior, flow, top_n)
        for row in partners:
            row["partner"] = names.get(row["partner_code"])
            row["iso3"] = iso_by_code.get(row["partner_code"])

        commodity_rows, commodity_error_text, commodity_cached = await comtrade.preview_rows(
            reporter["code"], year, "X,M", "AG2", partner_code=WORLD_CODE,
        )
        commodity_status = "ok"
        chapter_names: dict[str, str] = {}
        if commodity_error_text is not None:
            commodity_status = "unavailable"
            warnings.append(f"Commodity breakdown unavailable: {commodity_error_text}.")
            commodity_rows = []
        elif not commodity_rows:
            commodity_status = "no_data"
        else:
            hs_rows, hs_error = await comtrade.reference_rows(comtrade.HS_REFERENCE_URL)
            if hs_error is not None:
                warnings.append(f"HS chapter names unavailable ({hs_error}); chapters show codes.")
            else:
                chapter_names = _hs_chapter_names(hs_rows or [])
        commodities = _build_commodities(commodity_rows, chapter_names)

        wits_block = await _wits_tariffs(reporter, year, partners, want=str(params.get("wits") or "on").lower() != "off")
        if wits_block["status"] not in ("ok", "not_requested"):
            warnings.append(f"WITS tariffs: {wits_block['reason']}")

        return self._result(
            status="ok", reason=None, reporter=reporter, year=year, flow=flow,
            commodity=commodity, top_n=top_n, warnings=warnings, fetched_at=now,
            partners=partners, partner_count=partner_count, totals=totals,
            commodities=commodities, commodity_status=commodity_status, wits=wits_block,
            yoy_status="ok" if prior is not None else "unavailable",
            commodity_name=chapter_names.get(commodity) if commodity != "TOTAL" else "Total - all HS commodities",
            from_cache=current_cached and prior_cached and commodity_cached,
        )

    def _result(
        self,
        *,
        status: str,
        reason: str | None,
        reporter: dict[str, Any] | None,
        year: int | None,
        flow: str,
        commodity: str | None,
        top_n: int,
        warnings: list[str],
        fetched_at: datetime | None = None,
        partners: list[dict[str, Any]] | None = None,
        partner_count: int = 0,
        totals: dict[str, Any] | None = None,
        commodities: list[dict[str, Any]] | None = None,
        commodity_status: str = "unavailable",
        yoy_status: str = "unavailable",
        commodity_name: str | None = None,
        from_cache: bool = False,
        wits: dict[str, Any] | None = None,
    ) -> FunctionResult:
        has_data = status == "ok"
        data: dict[str, Any] = {
            "status": status,
            "reason": reason,
            "source": SOURCE_LABEL,
            "as_of": str(year) if has_data and year is not None else None,
            "fetched_at": fetched_at.isoformat() if fetched_at else None,
            "reporter": reporter,
            "year": year,
            "prior_year": year - 1 if year is not None else None,
            "flow": flow,
            "commodity": commodity,
            "commodity_name": commodity_name,
            "top_n": top_n,
            "partner_count": partner_count,
            "partners": (partners or [])[:top_n] if has_data else [],
            "totals": totals if has_data else None,
            "commodities": (commodities or []) if has_data else [],
            "wits": wits if (has_data and wits is not None) else _wits_block("not_requested", None, None),
            "commodity_status": commodity_status if has_data else "unavailable",
            "yoy_status": yoy_status if has_data else "unavailable",
            "cached": from_cache,
            "methodology": _METHODOLOGY,
            "field_dictionary": _FIELD_DICTIONARY,
        }
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=data,
            sources=[SOURCE_ID] if has_data else [],
            warnings=warnings,
            metadata={
                "live": has_data,
                "data_mode": "live_official" if has_data else (
                    "provider_unavailable" if status == "provider_unavailable" else status
                ),
                "as_of_year": year,
                "cache_hit": from_cache,
                "source": SOURCE_LABEL,
            },
        )

