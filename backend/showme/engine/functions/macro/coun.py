"""COUN — Country Guide (ekonomi + siyaset + mali, tek sayfada).

Every metric row is either a live provider observation (BTMM policy row or a
keyless FRED series through ECST) or an explicit unavailable row with a reason.
COUN serves no hard-coded or reference macro values (data policy: never invent
or template a number). Currency codes are facts and stay as a card.
"""

from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import date, datetime, timezone
from typing import Any, Callable

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.macro import cn_endpoint_adapter as _cn_endpoints
from showme.engine.data_sources.macro.explorer import ons_statcan_bcb_eia as national
from showme.engine.data_sources.macro.explorer import worldbank
from showme.engine.data_sources.macro.explorer.common import ProviderError
from showme.engine.functions.macro.btmm import BTMMFunction
from showme.engine.functions.macro.ecst import ECSTFunction


@FunctionRegistry.register
class COUNFunction(BaseFunction):
    code = "COUN"
    name = "Country Guide"
    category = "macro"

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        country = (params.get("country") or "US").upper()
        live = _live_flag(params)
        timeout = params.get("timeout", 4)
        country_is_known = country in _KNOWN_PROFILE_COUNTRIES
        requested, metric_warnings = _requested_metric_keys(params.get("metrics"))
        baseline_warnings: list[str] = list(metric_warnings)
        if not country_is_known:
            baseline_warnings.append(
                f"country '{country}' has no curated profile; no reference values are served"
            )

        provider_errors: list[str] = []
        policy_row: dict[str, Any] | None = None
        indicator_rows: list[dict[str, Any]] = []
        history: list[dict[str, Any]] = []
        indicator_warnings: list[str] = []
        series_ids = _routed_codes(country)
        if live:
            policy_row, btmm_error = await _fetch_policy(self.deps, country, timeout)
            if btmm_error:
                provider_errors.append(btmm_error)
            if country_is_known:
                indicator_rows, history = await _route_rows(
                    self.deps, country, timeout, provider_errors, indicator_warnings
                )

        live_indicator_rows = [row for row in indicator_rows if row["value"] is not None]
        fresh_indicator_rows = [row for row in live_indicator_rows if not row.get("stale")]
        has_live = bool(policy_row) or bool(fresh_indicator_rows)
        stale_only = bool(live_indicator_rows) and not has_live

        # A metric slot is covered when a provider row (value or explicit gap)
        # already exists for it. Only uncovered slots get a generic gap row.
        covered = {str(row["key"]) for row in indicator_rows}
        if policy_row:
            covered.add("policy_rate")
        gap_rows = _gap_rows(
            country,
            covered,
            _gap_reason_for(country, live, provider_errors),
        )
        rows = _country_rows(country, {"rows": gap_rows}, policy_row, indicator_rows)
        rows = _filter_by_key(rows, requested)

        live_sources: list[str] = []
        if policy_row:
            live_sources.append("btmm")
        live_sources.extend(str(row["source_mode"]) for row in live_indicator_rows)
        all_warnings = baseline_warnings + provider_errors + indicator_warnings

        if has_live:
            source_mode = "live_macro"
        elif stale_only:
            source_mode = "stale_macro"
        else:
            source_mode = "provider_unavailable"

        data: dict[str, Any] = {
            "country": country,
            "rows": rows,
            "history": _filter_by_key(history, requested)[-80:],
            "cards": _filter_by_key(
                _country_cards(country, policy_row, fresh_indicator_rows), requested
            ),
            "methodology": _METHODOLOGY,
            "field_dictionary": _FIELD_DICTIONARY,
            "source_mode": source_mode,
            "country_known": country_is_known,
        }
        if not country_is_known:
            # An unknown country gets needs_input as its status only when no
            # live row exists; with live rows the missing profile is disclosed
            # under profile_state so the top-level status does not contradict them.
            if has_live:
                data["profile_state"] = _unknown_country_state(country)
            else:
                data.update(_unknown_country_state(country))
        elif not has_live:
            data.update(_no_live_state(country, live, stale_only))

        return FunctionResult(
            code=self.code,
            instrument=None,
            data=data,
            sources=_unique(live_sources),
            warnings=all_warnings,
            metadata={
                "country": country,
                "live": live,
                "series": series_ids,
                "provider_errors": provider_errors,
                "country_known": country_is_known,
                "metrics_requested": sorted(requested),
            },
        )


# Curated countries: they get a metric workbook and a source route per metric.
_KNOWN_PROFILE_COUNTRIES = frozenset({"US", "EU", "GB", "TR", "CA", "BR", "CN"})

# Currency codes are facts, not statistics; they are the only reference value.
_CURRENCY = {"US": "USD", "EU": "EUR", "GB": "GBP", "TR": "TRY", "CA": "CAD", "BR": "BRL", "CN": "CNY"}

# ECST row modes that are real provider observations. Anything else (a
# constructed or unknown mode, or no rows at all) is not live data.
_LIVE_ECST_MODES = frozenset({"fred", "worldbank"})

_METRIC_OPTIONS = frozenset(
    {
        "policy_rate",
        "inflation",
        "unemployment",
        "gdp_growth",
        "debt_to_gdp",
        "fiscal_balance",
        "ten_year_yield",
        "currency",
    }
)


@dataclass(frozen=True)
class _Metric:
    """A standard workbook slot. Every curated country has one row per slot."""

    key: str
    section: str
    label: str
    unit: str


_STANDARD_METRICS: tuple[_Metric, ...] = (
    _Metric("policy_rate", "rates", "Policy rate", "%"),
    _Metric("inflation", "prices", "Inflation", "% y/y"),
    _Metric("unemployment", "labor", "Unemployment rate", "%"),
    _Metric("gdp_growth", "growth", "Real GDP growth", "% y/y"),
    _Metric("ten_year_yield", "rates", "10Y government yield", "%"),
    _Metric("fiscal_balance", "fiscal", "Fiscal balance", "% GDP"),
    _Metric("debt_to_gdp", "fiscal", "Debt to GDP", "% GDP"),
)


@dataclass(frozen=True)
class _Route:
    """One wired source for a country metric row.

    ``provider`` selects the adapter (fred, worldbank, ons, statcan, bcb,
    akshare_cn) and ``code`` is that provider's own id. ``transform`` is
    "level" (the observation itself) or "yoy_pct" (the change against the
    observation one year earlier). ``max_age_days`` is how old the latest
    observation may be before the row is flagged stale.
    """

    key: str
    section: str
    label: str
    unit: str
    provider: str
    code: str
    source: str
    transform: str = "level"
    max_age_days: int = 120
    note: str | None = None
    # Unit of the World Bank fallback when ECST serves the same concept from
    # the World Bank (e.g. GDPC1 -> NY.GDP.MKTP.KD, constant 2015 USD).
    worldbank_unit: str | None = None


_FRED_SOURCE = "FRED (St. Louis Fed, keyless CSV)"
_WORLDBANK_SOURCE = "World Bank Indicators API"
_ONS_SOURCE = "UK Office for National Statistics"
_STATCAN_SOURCE = "Statistics Canada (WDS)"
_BCB_SOURCE = "Banco Central do Brasil (SGS)"
_CN_SOURCE = "China NBS reports via Eastmoney datacenter (AkShare China)"

# Country source router. US rows come from FRED. GB, CA, BR and CN use their
# national statistics office, central bank or China reports where a series is
# wired. Every other metric of a curated country falls back to the World Bank
# (_WORLDBANK_DEFAULTS). A country-metric pair with no route is reported as
# "no source wired"; it is never estimated.
COUNTRY_SOURCE_ROUTER: dict[str, dict[str, _Route]] = {
    "US": {
        "gdp_level": _Route(
            "gdp_level", "growth", "Real GDP", "bn chained USD", "fred", "GDPC1", _FRED_SOURCE,
            max_age_days=270, worldbank_unit="bn constant 2015 USD",
        ),
        "gdp_growth": _Route(
            "gdp_growth", "growth", "Real GDP growth", "% y/y", "fred", "GDPC1", _FRED_SOURCE,
            transform="yoy_pct", max_age_days=270,
        ),
        "inflation": _Route(
            "inflation", "prices", "Inflation", "% y/y", "fred", "CPIAUCSL", _FRED_SOURCE,
            transform="yoy_pct",
        ),
        "unemployment": _Route(
            "unemployment", "labor", "Unemployment rate", "%", "fred", "UNRATE", _FRED_SOURCE,
        ),
        "ten_year_yield": _Route(
            "ten_year_yield", "rates", "10Y government yield", "%", "fred", "DGS10", _FRED_SOURCE,
            max_age_days=14,
        ),
    },
    "GB": {
        # ONS CPI annual rate (CDID D7BT, dataset MM23); ONS unemployment rate (CDID MGSX, dataset LMS).
        "inflation": _Route("inflation", "prices", "Inflation", "% y/y", "ons", "D7BT/MM23", _ONS_SOURCE),
        "unemployment": _Route("unemployment", "labor", "Unemployment rate", "%", "ons", "MGSX/LMS", _ONS_SOURCE),
    },
    "CA": {
        # StatCan CPI all-items index (v41690973, monthly; y/y computed); LFS unemployment rate (v2062815).
        "inflation": _Route(
            "inflation", "prices", "Inflation", "% y/y", "statcan", "v41690973", _STATCAN_SOURCE,
            transform="yoy_pct",
        ),
        "unemployment": _Route("unemployment", "labor", "Unemployment rate", "%", "statcan", "v2062815", _STATCAN_SOURCE),
    },
    "BR": {
        # BCB SGS 13522: IPCA, accumulated over 12 months (%).
        "inflation": _Route("inflation", "prices", "Inflation", "% y/y", "bcb", "13522", _BCB_SOURCE),
    },
    "CN": {
        "inflation": _Route(
            "inflation", "prices", "Inflation", "% y/y", "akshare_cn", "em_rpt_cn_cpi:NATIONAL_SAME", _CN_SOURCE,
        ),
        "gdp_growth": _Route(
            "gdp_growth", "growth", "Real GDP growth", "% y/y", "akshare_cn", "em_rpt_cn_gdp:SUM_SAME", _CN_SOURCE,
            max_age_days=270,
        ),
    },
}

# World Bank indicator used for every curated country where no explicit route exists.
_WORLDBANK_DEFAULTS: dict[str, tuple[str, str]] = {
    "inflation": ("FP.CPI.TOTL.ZG", "% y/y"),
    "unemployment": ("SL.UEM.TOTL.ZS", "%"),
    "gdp_growth": ("NY.GDP.MKTP.KD.ZG", "% y/y"),
    "debt_to_gdp": ("GC.DOD.TOTL.GD.ZS", "% GDP"),
    "fiscal_balance": ("GC.BAL.CASH.GD.ZS", "% GDP"),
}
_WORLDBANK_MAX_AGE_DAYS = 900  # annual series: a year-old observation is still the latest
# World Bank aggregate used for the euro area.
_WORLDBANK_COUNTRY_ALIAS = {"EU": "EMU"}

_METHODOLOGY = (
    "COUN combines the latest policy-rate row from BTMM with a per-country source router: "
    "FRED for US; ONS for GB; Statistics Canada for CA; BCB SGS for BR; China NBS reports "
    "(AkShare China, via the Eastmoney datacenter) for CN; World Bank indicators for every other "
    "metric of a curated country. Every row names its source and as-of date. A country-metric "
    "pair with no wired source reads 'no source wired' and is never estimated. Inflation and "
    "real GDP growth are year-over-year changes computed from level series where the provider "
    "publishes an index. An observation older than its series limit is flagged stale, keeps its "
    "as-of date and does not count as live."
)

_FIELD_DICTIONARY = {
    "metric": "Human-readable country metric.",
    "value": "Latest live value in the displayed unit; null when unavailable.",
    "as_of": "Latest provider observation date.",
    "source_mode": "Provider used for the row, or provider_unavailable.",
    "stale": "True when the latest observation is older than its series limit.",
    "reason": "Why a row has no value or is stale.",
}


async def _fetch_policy(deps: Any, country: str, timeout: Any) -> tuple[dict[str, Any] | None, str | None]:
    try:
        btmm = await BTMMFunction(deps).execute(country=country, timeout=timeout)
    except Exception as exc:
        return None, f"btmm: {str(exc) or type(exc).__name__}"
    rows = btmm.data.get("rows") if isinstance(btmm.data, dict) else None
    candidates = [
        row
        for row in (rows or [])
        if isinstance(row, dict) and row.get("policy_rate") is not None
    ]
    # COUN#4: only a fresh BIS row may drive the live policy rate. BTMM keeps
    # legacy (stale) and undated rows in its output, and rows[0] can be one.
    fresh = [row for row in candidates if row.get("freshness") == "fresh"]
    if fresh:
        return max(fresh, key=lambda row: str(row.get("as_of") or "")), None
    if candidates:
        newest = candidates[0]
        return None, (
            f"btmm: policy-rate row for {country} is not fresh "
            f"(freshness={newest.get('freshness')!r}, as_of={newest.get('as_of')!r}); "
            "not used as live"
        )
    return None, None


def _route_for(country: str, key: str) -> _Route | None:
    """The source for one metric of one country, or None when nothing is wired."""
    explicit = COUNTRY_SOURCE_ROUTER.get(country, {}).get(key)
    if explicit is not None:
        return explicit
    if country not in _KNOWN_PROFILE_COUNTRIES or key not in _WORLDBANK_DEFAULTS:
        return None
    indicator, unit = _WORLDBANK_DEFAULTS[key]
    metric = next(m for m in _STANDARD_METRICS if m.key == key)
    return _Route(
        key,
        metric.section,
        metric.label,
        unit,
        "worldbank",
        indicator,
        _WORLDBANK_SOURCE,
        max_age_days=_WORLDBANK_MAX_AGE_DAYS,
        note="annual series",
    )


def _slots(country: str) -> list[tuple[str, str, str, str, _Route | None]]:
    """Every metric row a curated country gets: (key, section, label, unit, route).

    The policy rate is not routed here; it comes from the BTMM policy row.
    """
    slots: list[tuple[str, str, str, str, _Route | None]] = []
    for metric in _STANDARD_METRICS:
        if metric.key == "policy_rate":
            continue
        slots.append((metric.key, metric.section, metric.label, metric.unit, _route_for(country, metric.key)))
    level = COUNTRY_SOURCE_ROUTER.get(country, {}).get("gdp_level")
    if level is not None:
        slots.append(("gdp_level", level.section, level.label, level.unit, level))
    return slots


def _routed_codes(country: str) -> list[str]:
    """``provider:code`` for every wired source of a curated country (metadata)."""
    if country not in _KNOWN_PROFILE_COUNTRIES:
        return []
    codes: list[str] = []
    for *_, route in _slots(country):
        if route is not None and f"{route.provider}:{route.code}" not in codes:
            codes.append(f"{route.provider}:{route.code}")
    return codes

def _today() -> date:
    return datetime.now(timezone.utc).date()


def _unknown_country_state(country: str) -> dict[str, Any]:
    """Explicit no-profile state for a country outside the curated set."""
    return {
        "status": "needs_input",
        "reason": (
            f"no curated reference profile for country {country!r}; "
            "no reference values are invented for it"
        ),
        "next_actions": [
            "Choose a curated country: US, EU, GB or TR.",
            "Use live=true for the live BTMM and FRED rows that exist for this country.",
        ],
    }


def _no_live_state(country: str, live: bool, stale_only: bool) -> dict[str, Any]:
    if not live:
        return {
            "status": "needs_input",
            "reason": "live overlay is off (live=false); COUN serves no reference values",
            "next_actions": ["Set live=true to fetch the live BTMM and FRED rows."],
        }
    if stale_only:
        return {
            "status": "stale",
            "reason": (
                f"the only provider observations for {country} are older than their series "
                "limit; they keep their as-of dates and are not treated as live"
            ),
            "next_actions": ["Check the stale rows' as-of dates before relying on them."],
        }
    return {
        "status": "provider_unavailable",
        "reason": (
            f"no live provider returned a value for {country}; COUN serves no reference values"
        ),
        "next_actions": ["Retry later; COUN does not substitute reference values for missing data."],
    }


def _live_flag(params: dict[str, Any]) -> bool:
    """Seed default is live=true; the handler agrees when the flag is omitted."""
    raw = params.get("live_macro")
    if raw is None:
        raw = params.get("live")
    if raw is None:
        return True
    return _truthy(raw)


def _requested_metric_keys(value: Any) -> tuple[set[str], list[str]]:
    if value is None:
        return set(), []
    if isinstance(value, str):
        items = [value]
    elif isinstance(value, (list, tuple, set)):
        items = [str(item) for item in value]
    else:
        items = []
    keys = {item.strip().lower() for item in items if item and item.strip()}
    warnings = [
        f"metric '{key}' is not a COUN metric; ignored"
        for key in sorted(keys)
        if key not in _METRIC_OPTIONS
    ]
    valid = {key for key in keys if key in _METRIC_OPTIONS}
    return valid, warnings


def _filter_by_key(items: list[dict[str, Any]], requested: set[str]) -> list[dict[str, Any]]:
    if not requested:
        return items
    return [item for item in items if item.get("key") in requested]


def _unavailable_row(
    key: str,
    section: str,
    label: str,
    unit: str,
    reason: str,
    series_id: str | None = None,
    source: str | None = None,
) -> dict[str, Any]:
    """Explicit no-data row: no value, no as-of, never a placeholder number."""
    return {
        "key": key,
        "section": section,
        "metric": label,
        "value": None,
        "unit": unit,
        "as_of": None,
        "series_id": series_id,
        "source": source,
        "source_mode": "provider_unavailable",
        "reason": reason,
    }


def _gap_reason_for(country: str, live: bool, provider_errors: list[str]) -> Callable[[str], str]:
    btmm_error = next((error for error in provider_errors if error.startswith("btmm:")), None)

    def reason_for(key: str) -> str:
        if not live:
            return "live overlay is off (live=false); COUN serves no reference values"
        if key == "policy_rate":
            return btmm_error or f"BTMM returned no policy-rate row for {country}"
        label = next((m.label for m in _STANDARD_METRICS if m.key == key), key)
        return f"no source wired for {label} in {country}"

    return reason_for


def _gap_rows(
    country: str,
    covered: set[str],
    reason_for: Callable[[str], str],
) -> list[dict[str, Any]]:
    """One explicit unavailable row per uncovered standard slot of a curated country."""
    if country not in _KNOWN_PROFILE_COUNTRIES:
        return []
    return [
        _unavailable_row(metric.key, metric.section, metric.label, metric.unit, reason_for(metric.key))
        for metric in _STANDARD_METRICS
        if metric.key not in covered
    ]


async def _route_rows(
    deps: Any,
    country: str,
    timeout: Any,
    provider_errors: list[str],
    indicator_warnings: list[str],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Serve every metric slot of a curated country through the source router.

    Each slot gets exactly one row: a live observation (with its source and
    as-of date), a stale observation (flagged), an explicit provider outage or
    "no source wired". One fetch serves every slot that shares a provider id.
    """
    today = _today()
    rows: list[dict[str, Any]] = []
    history: list[dict[str, Any]] = []
    fetched: dict[tuple[str, str], tuple[list[dict[str, Any]], str | None, str | None]] = {}
    for key, section, label, unit, route in _slots(country):
        if route is None:
            rows.append(_unavailable_row(key, section, label, unit, f"no source wired for {label} in {country}"))
            continue
        cache_key = (route.provider, route.code)
        if cache_key not in fetched:
            observations, source_mode, error = await _fetch_route(deps, country, route, timeout)
            if error is not None:
                provider_errors.append(f"{route.provider}.{route.code}: {error}")
            fetched[cache_key] = (observations, source_mode, error)
        observations, source_mode, error = fetched[cache_key]
        if error is not None:
            rows.append(
                _unavailable_row(key, section, label, unit, error, series_id=route.code, source=route.source)
            )
            indicator_warnings.append(f"{route.code}: {error}")
            continue
        row, points = _route_row(route, observations, source_mode or route.provider, today)
        rows.append(row)
        if route.transform == "level":
            history.extend(points)
        if row["value"] is None or row.get("stale"):
            indicator_warnings.append(f"{route.code}: {row['reason']}")
    return rows, history


async def _fetch_route(
    deps: Any, country: str, route: _Route, timeout: Any
) -> tuple[list[dict[str, Any]], str | None, str | None]:
    """Return ``(observations, source_mode, error)``; exactly one of the last two is set."""
    try:
        if route.provider == "fred":
            observations, mode = await _fetch_fred(deps, route.code, timeout)
        elif route.provider == "worldbank":
            iso = _WORLDBANK_COUNTRY_ALIAS.get(country, country)
            observations, mode = await _fetch_worldbank(iso, route.code), "worldbank"
        elif route.provider == "ons":
            observations, mode = await _fetch_ons(route.code), "ons"
        elif route.provider == "statcan":
            observations, mode = await _fetch_statcan(route.code), "statcan"
        elif route.provider == "bcb":
            observations, mode = await _fetch_bcb(route.code), "bcb"
        elif route.provider == "akshare_cn":
            observations, mode = await _fetch_akshare_cn(route.code), "akshare_cn"
        else:
            return [], None, f"no adapter for provider {route.provider!r}"
    except ProviderError as exc:
        return [], None, f"{exc.state}: {exc.message}"
    except Exception as exc:  # a provider failure is a named state, never a value
        return [], None, str(exc) or type(exc).__name__
    # A missing value is a gap: it is dropped here, never read as zero.
    observations = sorted(
        (
            obs
            for obs in observations
            if isinstance(obs, dict) and obs.get("date") and obs.get("value") is not None
        ),
        key=lambda obs: str(obs["date"]),
    )
    if not observations:
        return [], None, "no live observations returned"
    return observations, mode, None


async def _fetch_fred(deps: Any, series_id: str, timeout: Any) -> tuple[list[dict[str, Any]], str]:
    """US FRED series through ECST (its World Bank fallback keeps its own mode)."""
    result = await ECSTFunction(deps).execute(series_id=series_id, timeout=timeout)
    payload = result.data
    rows = payload.get("rows") if isinstance(payload, dict) else payload
    if not isinstance(rows, list):
        rows = []
    live = sorted(
        (
            row
            for row in rows
            if isinstance(row, dict)
            and row.get("source_mode") in _LIVE_ECST_MODES
            and row.get("date")
            and row.get("value") is not None
        ),
        key=lambda row: str(row["date"]),
    )
    if not live:
        # Keep the reason ECST gave (key missing, provider down) instead of a generic gap.
        reason = payload.get("reason") if isinstance(payload, dict) else None
        if not isinstance(reason, str) or not reason.strip():
            reason = "no live observations returned"
        raise ProviderError("provider_unavailable", reason.strip())
    observations = [{"date": str(row["date"])[:10], "value": float(row["value"])} for row in live]
    mode = str(live[-1].get("source_mode"))
    return observations, mode


async def _fetch_worldbank(iso: str, indicator: str) -> list[dict[str, Any]]:
    result = await worldbank.fetch_indicator(iso, indicator, start_year=None, end_year=None)
    return list(result.series["observations"])


async def _fetch_ons(series_id: str) -> list[dict[str, Any]]:
    result = await national.fetch_ons(series_id)
    return list(result.series["observations"])


async def _fetch_statcan(vector: str) -> list[dict[str, Any]]:
    result = await national.fetch_statcan(vector, latest_n=240)
    return list(result.series["observations"])


async def _fetch_bcb(code: str) -> list[dict[str, Any]]:
    result = await national.fetch_bcb(code, start=None)
    return list(result.series["observations"])


async def _fetch_akshare_cn(route_code: str) -> list[dict[str, Any]]:
    """AkShare-style China report rows: ``<endpoint id>:<report field>``."""
    endpoint_id, _, field_name = route_code.partition(":")
    endpoint = _cn_endpoints.ENDPOINTS_BY_ID.get(endpoint_id)
    if endpoint is None or not field_name:
        raise ProviderError("input_error", f"China report {route_code!r} is not in the endpoint catalogue")
    result = await _cn_endpoints.run_endpoint(endpoint, {"count": 60})
    if result.get("status") != "ok":
        raise ProviderError("provider_unavailable", str(result.get("reason") or result.get("status")))
    observations: list[dict[str, Any]] = []
    for raw in result.get("rows") or []:
        if not isinstance(raw, dict) or not raw.get("REPORT_DATE"):
            continue
        value = raw.get(field_name)
        try:
            number = float(value) if value is not None else None
        except (TypeError, ValueError):
            number = None
        if number is not None:
            observations.append({"date": str(raw["REPORT_DATE"])[:10], "value": number})
    observations.sort(key=lambda row: row["date"])
    return observations


def _route_row(
    route: _Route,
    observations: list[dict[str, Any]],
    source_mode: str,
    today: date,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Turn sorted observations into one metric row (and history points for level series)."""
    # ECST serves US series from its World Bank fallback too; name the provider that answered.
    route = replace(route, source=_source_for(route, source_mode))
    latest = observations[-1]
    as_of = str(latest["date"])[:10]
    try:
        as_of_date = date.fromisoformat(as_of)
    except ValueError:
        return (
            _unavailable_row(
                route.key, route.section, route.label, route.unit,
                f"unreadable observation date {as_of!r}", series_id=route.code, source=route.source,
            ),
            [],
        )

    if route.transform == "yoy_pct":
        prior = _observation_on(observations, _shift_years(as_of_date, -1))
        if prior is None or float(prior["value"]) == 0:
            return (
                _unavailable_row(
                    route.key, route.section, route.label, route.unit,
                    f"no live observation one year before {as_of} to compute a y/y change",
                    series_id=route.code, source=route.source,
                ),
                [],
            )
        value: Any = round((float(latest["value"]) / float(prior["value"]) - 1.0) * 100.0, 3)
        points: list[dict[str, Any]] = []
    else:
        value = float(latest["value"])
        points = [
            {
                "date": obs["date"],
                "key": route.key,
                "metric": route.label,
                "value": obs["value"],
                "unit": _unit_for(route, source_mode),
                "series_id": route.code,
                "source": route.source,
                "source_mode": source_mode,
            }
            for obs in observations
        ]

    age_days = (today - as_of_date).days
    row: dict[str, Any] = {
        "key": route.key,
        "section": route.section,
        "metric": route.label,
        "value": value,
        "unit": _unit_for(route, source_mode),
        "as_of": as_of,
        "series_id": route.code,
        "source": route.source,
        "source_mode": source_mode,
    }
    if route.note:
        row["note"] = route.note
    if age_days > route.max_age_days:
        row["stale"] = True
        row["reason"] = (
            f"latest observation {as_of} is {age_days} days old; the limit for this series is "
            f"{route.max_age_days} days. Shown with its as-of date; not treated as live."
        )
    return row, points


def _source_for(route: _Route, source_mode: Any) -> str:
    """The source named on a row: the provider that actually served it."""
    if source_mode == "worldbank":
        return _WORLDBANK_SOURCE
    return route.source


def _unit_for(route: _Route, source_mode: Any) -> str:
    """The unit of the provider that actually served the row."""
    if source_mode == "worldbank" and route.worldbank_unit:
        return route.worldbank_unit
    return route.unit


def _observation_on(rows: list[dict[str, Any]], target: date) -> dict[str, Any] | None:
    wanted = target.isoformat()
    for row in rows:
        if str(row.get("date"))[:10] == wanted:
            return row
    return None


def _shift_years(value: date, years: int) -> date:
    try:
        return value.replace(year=value.year + years)
    except ValueError:  # 29 Feb in a non-leap target year
        return value.replace(year=value.year + years, day=28)


def _country_rows(
    country: str,
    profile: dict[str, Any],
    policy_row: dict[str, Any] | None,
    indicators: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Merge the policy row, provider rows and gap rows into one deduped list.

    ``profile`` carries only explicit unavailable rows here (never values); the
    name is kept for the existing dedup contract.
    """
    # Bug #23 fix: previously this concatenated the reference-profile rows
    # (which always include a static "Policy rate") with a BTMM-sourced
    # "Policy rate" row inserted at position 0 AND with ECST indicator
    # rows. Solution: deduplicate by ``(section, metric)``, keeping the row
    # with the most recent ``as_of`` timestamp and preferring rows that carry
    # an ``as_of`` at all over rows that don't.
    candidates: list[dict[str, Any]] = []
    if policy_row:
        candidates.append({
            "key": "policy_rate",
            "section": "rates",
            "metric": "Policy rate",
            "value": policy_row.get("policy_rate"),
            "unit": "%",
            "as_of": policy_row.get("as_of"),
            "country": country,
            "source": policy_row.get("source") or "BTMM (BIS central-bank policy rates)",
            "source_mode": policy_row.get("source") or "BTMM",
        })
    candidates.extend(profile.get("rows") or [])
    candidates.extend(indicators)
    return _deduplicate_country_rows(candidates)


def _deduplicate_country_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Drop duplicate (section, metric) pairs, keeping the freshest row.

    "Freshest" = the row with the latest ``as_of`` ISO date; rows without
    an ``as_of`` are treated as oldest (an explicit gap only wins when
    no live row exists). First seen wins on ties so the BTMM-inserted row
    keeps its leading slot.
    """
    best: dict[tuple[str, str], int] = {}
    out: list[dict[str, Any]] = []
    out_index = 0
    for row in rows:
        if not isinstance(row, dict):
            continue
        key = (str(row.get("section") or ""), str(row.get("metric") or ""))
        if not key[1]:
            # Rows with no metric label can't collide — let them pass through.
            out.append(row)
            out_index += 1
            continue
        if key not in best:
            best[key] = out_index
            out.append(row)
            out_index += 1
            continue
        existing_idx = best[key]
        if _row_freshness(row) > _row_freshness(out[existing_idx]):
            out[existing_idx] = row
    return out


def _row_freshness(row: dict[str, Any]) -> str:
    """Sortable freshness key — empty string for rows with no ``as_of``."""
    as_of = row.get("as_of")
    if not as_of:
        return ""
    return str(as_of)


def _country_cards(
    country: str,
    policy_row: dict[str, Any] | None,
    indicators: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    cards: list[dict[str, Any]] = []
    currency = _CURRENCY.get(country)
    if currency:
        cards.append({"key": "currency", "label": "Currency", "value": currency})
    if policy_row:
        cards.append(
            {"key": "policy_rate", "label": "Policy rate", "value": policy_row.get("policy_rate")}
        )
    for row in indicators[:3]:
        cards.append({"key": row.get("key"), "label": row.get("metric"), "value": row.get("value")})
    return cards[:8]


def _unique(values: list[str]) -> list[str]:
    out: list[str] = []
    for value in values:
        if value and value not in out:
            out.append(value)
    return out


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return False
    return str(value).strip().lower() in {"1", "true", "yes", "on"}
