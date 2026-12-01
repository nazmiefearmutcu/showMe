"""DEXP: Data Explorer. One normalised macro series from many official providers.

Modes (``mode``):
  fetch      one series: a preset key, or provider + series id (default)
  presets    the curated starting points, grouped by provider
  providers  provider list with the state of each optional key
  search     free-text series search (DBnomics, World Bank, FRED)
  datasets   DBnomics browser: providers, then datasets, then series
  countries  World Bank country list (ISO3, name, region, income level), searchable
  rank       rank of one World Bank country on one indicator in its latest year

Honesty rules this handler keeps: a provider failure is a named state
(key_missing, rate_limited, not_found, provider_unavailable, empty,
input_error) with a next action; a missing observation is ``None`` (a gap),
never zero; every result names its source and the date of its last
observation.
"""

from __future__ import annotations

import datetime as _dt
import re
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.macro import explorer
from showme.engine.data_sources.macro.explorer import dbnomics, worldbank
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError
from showme.engine.functions._fred_csv import fred_with_keyless_fallback
from showme.engine.functions.macro.ecst_overlays import fetch_recessions

MODES = ("fetch", "presets", "providers", "search", "datasets", "countries", "rank")
DATE_RANGE_YEARS = {"1Y": 1, "3Y": 3, "5Y": 5, "10Y": 10, "20Y": 20, "50Y": 50}
_FULL_NAME_YEARS = re.compile(r"^(\d{1,2})Y$")
_SEARCH_MIN_CHARS = 2
_DEFAULT_LIMIT = 30
_SERIES_BROWSE_LIMIT = 100
_COUNTRY_LIMIT = 300
_MAX_LIMIT = 300
_RECESSION_TIMEOUT_S = 10.0


def window_start(date_range: Any, today: _dt.date) -> str | None:
    """ISO start date for ``1Y``..``50Y`` (any whole number of years up to 100) ending today; None for ``MAX``.

    Anything else raises ``ValueError`` so the caller reports an input error
    instead of silently choosing a window.
    """
    text = str(date_range or "10Y").strip().upper()
    if text == "MAX":
        return None
    match = _FULL_NAME_YEARS.match(text)
    if not match or not 1 <= int(match[1]) <= 100:
        raise ValueError(f"unsupported date_range {date_range!r}: use 1Y, 3Y, 5Y, 10Y, 20Y, 50Y or MAX")
    years = int(match[1])
    try:
        return today.replace(year=today.year - years).isoformat()
    except ValueError:  # 29 February in a non-leap target year
        return today.replace(year=today.year - years, day=28).isoformat()


def _bypass(params: dict[str, Any]) -> bool:
    """``bypass_cache`` asks for a fresh provider call instead of the disk cache."""
    raw = params.get("bypass_cache")
    if isinstance(raw, bool):
        return raw
    return str(raw or "").strip().lower() in {"1", "true", "yes", "on"}


def _recessions_wanted(params: dict[str, Any]) -> bool:
    """Recession shading is on unless the caller sends ``recessions=off``."""
    raw = params.get("recessions", "on")
    if isinstance(raw, bool):
        return raw
    return str(raw if raw is not None else "on").strip().lower() not in {"0", "false", "no", "off"}


async def _recession_dates(start: str | None) -> dict[str, Any]:
    """NBER-dated recession periods from keyless FRED USREC, or a named unavailable state."""
    return await fetch_recessions(
        fred_with_keyless_fallback(None), start_date=start, timeout=_RECESSION_TIMEOUT_S
    )


def _limit(value: Any) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return _DEFAULT_LIMIT
    return min(max(number, 1), _MAX_LIMIT)


def _cards(observations: list[dict[str, Any]], unit: str | None) -> list[dict[str, Any]]:
    """Latest value, change on the previous value, and change over a year.

    Gaps are skipped when looking for the previous value. The year-earlier
    value must fall within 45 days of the same calendar day one year back;
    otherwise the card is null, never estimated.
    """
    present = [item for item in observations if item["value"] is not None]
    if not present:
        return [{"key": "latest", "label": "Latest", "value": None, "unit": unit, "as_of": None}]
    latest = present[-1]
    previous = present[-2] if len(present) > 1 else None
    latest_day = _dt.date.fromisoformat(latest["date"])
    target = latest_day - _dt.timedelta(days=365)
    year_earlier = None
    best_gap = 46
    for item in present[:-1]:
        gap = abs((_dt.date.fromisoformat(item["date"]) - target).days)
        if gap < best_gap:
            best_gap = gap
            year_earlier = item
    change = None if previous is None else latest["value"] - previous["value"]
    yoy_abs = None if year_earlier is None else latest["value"] - year_earlier["value"]
    yoy_pct = None
    if year_earlier is not None and year_earlier["value"]:
        # Divide by the magnitude of the base so a rise from -2 to -1 reads as +50%.
        yoy_pct = (latest["value"] - year_earlier["value"]) / abs(year_earlier["value"]) * 100.0
    return [
        {"key": "latest", "label": "Latest", "value": latest["value"], "unit": unit, "as_of": latest["date"]},
        {"key": "change", "label": "Change vs previous",
         "value": change, "unit": unit,
         "as_of": None if previous is None else previous["date"]},
        {"key": "yoy", "label": "Change vs year earlier",
         "value": yoy_abs, "pct": yoy_pct, "unit": unit,
         "as_of": None if year_earlier is None else year_earlier["date"]},
    ]


@FunctionRegistry.register
class DEXPFunction(BaseFunction):
    code = "DEXP"
    name = "Data Explorer"
    asset_classes = (AssetClass.MACRO,)
    category = "macro"
    description = (
        "Macro data explorer over fourteen official sources (DBnomics, ECB, World Bank, Eurostat, "
        "BLS, FRED, ONS, Statistics Canada, BCB, EIA, ILOSTAT, UNESCO UIS, OWID, WTO): presets, search, one normalised series."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        mode = str(params.get("mode") or "fetch").strip().lower()
        if mode not in MODES:
            return self._state(
                "fetch", instrument, "input_error",
                f"unknown mode {mode!r}", next_action=f"Use one of: {', '.join(MODES)}.",
            )
        if mode == "presets":
            return self._presets(instrument)
        if mode == "providers":
            return self._providers(instrument)
        if mode == "search":
            return await self._search(instrument, params)
        if mode == "datasets":
            return await self._datasets(instrument, params)
        if mode == "countries":
            return await self._countries(instrument, params)
        if mode == "rank":
            return await self._rank(instrument, params)
        return await self._fetch(instrument, params)

    # ------------------------------------------------------------ modes

    def _presets(self, instrument: Instrument | None) -> FunctionResult:
        presets = [
            {
                "key": item["key"],
                "group": item["group"],
                "label": item["label"],
                "provider": item["provider"],
                "series_id": item["series_id"],
                "unit": item.get("unit"),
                "options": dict(item.get("options") or {}),
            }
            for item in explorer.PRESETS
        ]
        data = {
            "mode": "presets", "status": "ok", "data_state": "ok",
            "presets": presets, "count": len(presets), "next_actions": [],
        }
        return self._result("presets", instrument, data, sources=[], warnings=[])

    def _providers(self, instrument: Instrument | None) -> FunctionResult:
        providers = explorer.provider_status()
        missing = [item["key_env"] for item in providers if item["key_required"] and not item["key_present"]]
        data = {
            "mode": "providers", "status": "ok", "data_state": "ok",
            "providers": providers,
            "next_actions": [f"Set {name} to enable this source." for name in missing],
        }
        return self._result("providers", instrument, data, sources=[], warnings=[])

    async def _search(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        query = explorer.normalise_query(str(params.get("query") or ""))
        provider = str(params.get("provider") or "dbnomics").strip().lower()
        if len(query) < _SEARCH_MIN_CHARS:
            return self._state(
                "search", instrument, "input_error",
                f"enter at least {_SEARCH_MIN_CHARS} characters to search",
                next_action="Type a topic, for example 'unemployment' or 'Selic'.",
                provider=provider,
            )
        limit = _limit(params.get("limit"))
        try:
            rows, source, notes = await explorer.search(
                provider, query, limit=limit,
                dbn_provider=str(params.get("dbn_provider") or "").strip() or None,
                bypass_cache=_bypass(params),
            )
        except ProviderError as exc:
            return self._error("search", instrument, exc, provider=provider)
        data = {
            "mode": "search", "status": "ok" if rows else "empty",
            "data_state": "ok" if rows else "empty",
            "provider": provider, "query": query, "results": rows, "count": len(rows),
            "truncated": len(rows) >= limit, "note": " ".join(notes) or None,
            "source": source, "next_actions": [] if rows else ["Try a broader word or a preset."],
            "reason": None if rows else f"no series matched {query!r}",
        }
        return self._result("search", instrument, data, sources=[source], warnings=notes)

    async def _countries(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        query = explorer.normalise_query(str(params.get("query") or ""))
        limit = _limit(params.get("limit", _COUNTRY_LIMIT))
        try:
            rows, source, _ = await explorer.search("worldbank-countries", query, limit=limit)
        except ProviderError as exc:
            return self._error("countries", instrument, exc, provider="worldbank")
        data = {
            "mode": "countries", "status": "ok" if rows else "empty",
            "data_state": "ok" if rows else "empty",
            "provider": "worldbank", "query": query, "results": rows, "count": len(rows),
            "truncated": len(rows) >= limit, "source": source, "next_actions": [],
            "reason": None if rows else f"no country matched {query!r}",
        }
        return self._result("countries", instrument, data, sources=[source], warnings=[])

    async def _rank(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        indicator = str(params.get("series_id") or "").strip()
        country = str(params.get("country") or "").strip().upper()
        if not indicator or not country:
            return self._state(
                "rank", instrument, "input_error", "rank needs a World Bank indicator and a country",
                provider="worldbank", series_id=indicator or None,
                next_action="Pick a World Bank series and a country ISO3 code.",
            )
        try:
            window = window_start(params.get("date_range"), _dt.date.today())
        except ValueError as exc:
            return self._state("rank", instrument, "input_error", str(exc), provider="worldbank",
                               series_id=indicator, next_action="Use a date range such as 5Y or 20Y.")
        start_year = int(window[:4]) if window else None
        try:
            ranked = await worldbank.rank_latest(
                indicator, country, start_year=start_year, end_year=_dt.date.today().year,
            )
        except ProviderError as exc:
            return self._error("rank", instrument, exc, provider="worldbank", series_id=indicator)
        as_of = f"{ranked['year']}-01-01"
        data = {
            "mode": "rank", "status": "ok", "data_state": "ok", "reason": None,
            "provider": "worldbank", "series_id": indicator, "country": ranked["country"],
            "latest": {"date": as_of, "year": ranked["year"], "value": ranked["value"], "unit": ranked["unit"]},
            "rank": ranked["rank"], "of": ranked["of"], "order": "highest value is rank 1",
            "as_of": as_of, "source": ranked["source"], "endpoint": ranked["endpoint"],
            "source_mode": "cache" if ranked["from_cache"] else "live",
            "window_start": window, "next_actions": [],
        }
        return self._result("rank", instrument, data, sources=[ranked["source"]], warnings=[])

    async def _datasets(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        provider_code = str(params.get("dbn_provider") or "").strip()
        dataset_code = str(params.get("dbn_dataset") or "").strip()
        limit = _limit(params.get("limit", _SERIES_BROWSE_LIMIT))
        try:
            if not provider_code:
                rows = await dbnomics.list_providers(bypass_cache=_bypass(params))
                level = "providers"
            elif not dataset_code:
                rows = await dbnomics.list_datasets(provider_code, bypass_cache=_bypass(params))
                level = "datasets"
            else:
                rows = await dbnomics.list_series(
                    provider_code, dataset_code, limit=limit, bypass_cache=_bypass(params),
                )
                level = "series"
        except ProviderError as exc:
            return self._error("datasets", instrument, exc, provider="dbnomics")
        data = {
            "mode": "datasets", "status": "ok" if rows else "empty",
            "data_state": "ok" if rows else "empty", "level": level,
            "provider": "dbnomics", "dbn_provider": provider_code or None,
            "dbn_dataset": dataset_code or None, "rows": rows, "count": len(rows),
            "truncated": level == "series" and len(rows) >= limit,
            "source": dbnomics.SOURCE, "next_actions": [],
            "reason": None if rows else f"DBnomics returned no {level}",
        }
        return self._result("datasets", instrument, data, sources=[dbnomics.SOURCE], warnings=[])

    async def _fetch(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        today = _dt.date.today()
        preset_key = str(params.get("preset") or "").strip()
        provider = str(params.get("provider") or "").strip().lower()
        series_id = str(params.get("series_id") or "").strip()
        options: dict[str, Any] = {}
        label: str | None = None
        unit_hint: str | None = None
        if preset_key:
            preset = explorer.find(preset_key)
            if preset is None:
                return self._state(
                    "fetch", instrument, "input_error", f"unknown preset {preset_key!r}",
                    next_action="Pick a preset from the list or enter provider and series id.",
                )
            provider = preset["provider"]
            series_id = preset["series_id"]
            options = dict(preset.get("options") or {})
            label = preset["label"]
            unit_hint = preset.get("unit")
        overrides = {
            "country": str(params.get("country") or "").strip(),
            "filters": str(params.get("filters") or "").strip(),
        }
        options.update({key: value for key, value in overrides.items() if value})
        if provider not in explorer.PROVIDER_CODES:
            return self._state(
                "fetch", instrument, "input_error", f"unknown provider {provider!r}",
                next_action=f"Use one of: {', '.join(explorer.PROVIDER_CODES)}.",
            )
        if not series_id:
            return self._state(
                "fetch", instrument, "input_error", "no series id given",
                next_action="Enter a series id for this provider, or pick a preset.", provider=provider,
            )
        try:
            start = window_start(params.get("date_range"), today)
        except ValueError as exc:
            return self._state("fetch", instrument, "input_error", str(exc), provider=provider,
                               series_id=series_id,
                               next_action="Use a date range such as 1Y, 5Y, 10Y, 20Y or MAX.")
        try:
            result: FetchResult = await explorer.fetch(
                provider, series_id, start=start, options=options, today=today,
                bypass_cache=_bypass(params),
            )
        except ProviderError as exc:
            return self._error("fetch", instrument, exc, provider=provider, series_id=series_id)
        fetched = self._fetch_result(
            instrument, result, provider=provider, series_id=series_id, start=start,
            label=label, unit_hint=unit_hint,
        )
        if _recessions_wanted(params) and isinstance(fetched.data, dict) and fetched.data.get("status") == "ok":
            # Shading rides on the same response, so the chart never needs a second round trip.
            fetched.data["recessions"] = await _recession_dates(start)
        return fetched

    def _fetch_result(
        self,
        instrument: Instrument | None,
        result: FetchResult,
        *,
        provider: str,
        series_id: str,
        start: str | None,
        label: str | None,
        unit_hint: str | None,
    ) -> FunctionResult:
        series = dict(result.series)
        if label:
            series["title"] = label
        if unit_hint and not series.get("unit"):
            series["unit"] = unit_hint
        full_observations = list(series["observations"])
        if start:
            series["observations"] = [item for item in series["observations"] if item["date"] >= start]
        observations = series["observations"]
        # Cards use the whole fetched history, so a short window still shows a year-earlier value.
        cards = _cards(full_observations, series.get("unit") or None)
        warnings = list(result.notes)
        if result.dropped_rows:
            warnings.append(f"{result.dropped_rows} row(s) had an unreadable date and were dropped")
        if not any(item["value"] is not None for item in observations):
            return self._state(
                "fetch", instrument, "empty", "no numeric observations in this window",
                provider=provider, series_id=series_id, sources=[result.source],
                next_action="Widen the date range, or check the series in its provider.",
            )
        latest_present = next((item for item in reversed(observations) if item["value"] is not None), None)
        data = {
            "mode": "fetch",
            "status": "ok",
            "data_state": "ok",
            "source_mode": "cache" if result.from_cache else "live",
            "provider": provider,
            "series_id": series_id,
            "series": series,
            "rows": list(reversed(observations)),
            "cards": cards,
            "as_of": latest_present["date"] if latest_present else None,
            "source": result.source,
            "endpoint": result.endpoint,
            "dropped_rows": result.dropped_rows,
            "window_start": start,
            "next_actions": [],
            "reason": None,
        }
        return self._result("fetch", instrument, data, sources=[result.source], warnings=warnings)

    # ------------------------------------------------------------ envelopes

    def _error(
        self,
        mode: str,
        instrument: Instrument | None,
        exc: ProviderError,
        *,
        provider: str | None = None,
        series_id: str | None = None,
    ) -> FunctionResult:
        return self._state(
            mode, instrument, exc.state, exc.message,
            next_action=exc.next_action, provider=provider, series_id=series_id,
        )

    def _state(
        self,
        mode: str,
        instrument: Instrument | None,
        state: str,
        reason: str,
        *,
        next_action: str = "",
        provider: str | None = None,
        series_id: str | None = None,
        sources: list[str] | None = None,
    ) -> FunctionResult:
        """A named non-data outcome. ``status`` uses the shared envelope vocabulary;
        ``data_state`` keeps the finer reason (key_missing, rate_limited, ...)."""
        status = {
            "input_error": "input_error",
            "empty": "empty",
        }.get(state, "provider_unavailable")
        data = {
            "mode": mode,
            "status": status,
            "data_state": state,
            "reason": reason,
            "provider": provider,
            "series_id": series_id,
            "series": None,
            "rows": [],
            "cards": [],
            "as_of": None,
            "source": (sources or [None])[0],
            "next_actions": [next_action] if next_action else [],
        }
        return self._result(mode, instrument, data, sources=sources or [], warnings=[f"DEXP: {reason}"])

    def _result(
        self,
        mode: str,
        instrument: Instrument | None,
        data: dict[str, Any],
        *,
        sources: list[str],
        warnings: list[str],
    ) -> FunctionResult:
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=data,
            metadata={"mode": mode, "as_of": data.get("as_of")},
            sources=sources,
            warnings=warnings,
        )


__all__ = ["DATE_RANGE_YEARS", "DEXPFunction", "MODES", "window_start"]
