"""WBDA: World Bank indicator explorer. Any indicator, any countries, a year window.

Modes (``mode``):
  series       one indicator for up to six countries over a year window (a 5, 10,
               20 or 50 year preset, or a custom start and end year). Returns each
               country's observations, a shared-year table with gaps as null, the
               latest value and its rank among countries in that year.
  indicators   searchable indicator catalogue (code, name, unit, source).
  countries    searchable country and aggregate list (ISO3, name, region, income level).

Honesty rules this handler keeps: a missing observation is ``None`` (a gap),
never zero or an estimate; a country the provider cannot answer is a named
state for that country only; the rank counts real countries with a value in the
same year and names how many were compared; every result names its source and
the year of its latest observation.
"""

from __future__ import annotations

import asyncio
import datetime as _dt
import re
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.macro import explorer
from showme.engine.data_sources.macro.explorer import worldbank
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError
from showme.engine.functions._fred_csv import fred_with_keyless_fallback
from showme.engine.functions.macro.ecst_overlays import (
    fetch_recessions,
    recessions_skipped,
    recessions_wanted,
)

MODES = ("series", "indicators", "countries")
YEAR_PRESETS = ("5", "10", "20", "50", "custom")
DEFAULT_INDICATOR = "NY.GDP.MKTP.CD"
DEFAULT_COUNTRIES = "USA"
MAX_COUNTRIES = 6
MAX_SPAN_YEARS = 100
RECESSION_TIMEOUT_S = 15.0
FIRST_YEAR = 1960
_QUERY_MIN_CHARS = 2
_INDICATOR_RE = re.compile(r"[A-Za-z0-9_.]{3,60}")
_ISO_RE = re.compile(r"[A-Za-z]{2,3}")
_SPLIT_RE = re.compile(r"[\s,;]+")


def parse_countries(raw: Any) -> list[str]:
    """ISO3-like codes from a comma or space separated string; duplicates dropped, order kept."""
    seen: list[str] = []
    for token in _SPLIT_RE.split(str(raw or "").strip()):
        if not token:
            continue
        code = token.upper()
        if not _ISO_RE.fullmatch(code):
            raise ValueError(f"{token!r} is not a country code (use ISO3, for example USA or DEU)")
        if code not in seen:
            seen.append(code)
    if not seen:
        raise ValueError("choose at least one country")
    if len(seen) > MAX_COUNTRIES:
        raise ValueError(f"compare at most {MAX_COUNTRIES} countries (got {len(seen)})")
    return seen


def year_window(years: Any, start_year: Any, end_year: Any, today: _dt.date) -> tuple[int, int]:
    """``(start, end)`` years. A preset N gives N calendar years ending this year (the current year and the N-1 before it).

    A custom window needs both years, ``FIRST_YEAR <= start <= end <= today.year`` and at most
    ``MAX_SPAN_YEARS`` years. Anything else raises ``ValueError`` so no window is chosen silently.
    """
    text = str(years if years is not None else "10").strip().lower()
    if text in ("5", "10", "20", "50"):
        end = today.year
        return end - int(text) + 1, end
    if text != "custom":
        raise ValueError(f"unsupported year preset {years!r}: use 5, 10, 20, 50 or custom")
    try:
        start = int(str(start_year).strip())
        end = int(str(end_year).strip())
    except (TypeError, ValueError):
        raise ValueError("a custom window needs a start year and an end year") from None
    if not FIRST_YEAR <= start <= end <= today.year:
        raise ValueError(f"custom window must run from {FIRST_YEAR} to {today.year}, start not after end")
    if end - start + 1 > MAX_SPAN_YEARS:
        raise ValueError(f"a custom window can span at most {MAX_SPAN_YEARS} years")
    return start, end


def _indicator_title(series: dict[str, Any], iso: str) -> str:
    title = str(series.get("title") or "")
    suffix = f" ({iso})"
    return title[: -len(suffix)] if title.endswith(suffix) else title


@FunctionRegistry.register
class WBDAFunction(BaseFunction):
    code = "WBDA"
    name = "World Bank Explorer"
    asset_classes = (AssetClass.MACRO,)
    category = "macro"
    description = (
        "World Bank indicator explorer: searchable indicators and countries, up to six countries "
        "over a 5-50 year or custom window, with latest value and rank (keyless)."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        mode = str(params.get("mode") or "series").strip().lower()
        if mode not in MODES:
            return self._state(
                mode, instrument, "input_error", f"unknown mode {mode!r}",
                next_action=f"Use one of: {', '.join(MODES)}.",
            )
        if mode == "indicators":
            return await self._indicators(instrument, params)
        if mode == "countries":
            return await self._countries(instrument, params)
        return await self._series(instrument, params)

    # ------------------------------------------------------------ catalogues

    async def _indicators(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        query = explorer.normalise_query(str(params.get("query") or ""))
        if len(query) < _QUERY_MIN_CHARS:
            return self._state(
                "indicators", instrument, "input_error", f"enter at least {_QUERY_MIN_CHARS} characters",
                provider="worldbank", next_action="Type a topic, for example 'population' or 'inflation'.",
            )
        try:
            rows = await worldbank.search_indicators(query, limit=_limit(params.get("limit"), 30))
        except ProviderError as exc:
            return self._error("indicators", instrument, exc)
        data = {
            "mode": "indicators", "status": "ok" if rows else "empty",
            "data_state": "ok" if rows else "empty", "provider": "worldbank", "query": query,
            "results": rows, "count": len(rows), "source": worldbank.SOURCE,
            "next_actions": [] if rows else ["Try a broader word."],
            "reason": None if rows else f"no World Bank indicator matched {query!r}",
        }
        return self._result("indicators", instrument, data, sources=[worldbank.SOURCE], warnings=[])

    async def _countries(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        query = explorer.normalise_query(str(params.get("query") or ""))
        try:
            rows = await worldbank.search_countries(query, limit=_limit(params.get("limit"), 300))
        except ProviderError as exc:
            return self._error("countries", instrument, exc)
        data = {
            "mode": "countries", "status": "ok" if rows else "empty",
            "data_state": "ok" if rows else "empty", "provider": "worldbank", "query": query,
            "results": rows, "count": len(rows), "source": worldbank.SOURCE,
            "next_actions": [] if rows else ["Try a country name or ISO3 code."],
            "reason": None if rows else f"no country matched {query!r}",
        }
        return self._result("countries", instrument, data, sources=[worldbank.SOURCE], warnings=[])

    # ------------------------------------------------------------ series

    async def _series(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        raw_code = str(params.get("indicator") or DEFAULT_INDICATOR).strip()
        if not _INDICATOR_RE.fullmatch(raw_code):
            return self._state(
                "series", instrument, "input_error", f"{raw_code!r} is not a World Bank indicator code",
                provider="worldbank", next_action="Search the indicator list, or use a code such as NY.GDP.MKTP.CD.",
            )
        try:
            countries = parse_countries(params.get("countries") or DEFAULT_COUNTRIES)
        except ValueError as exc:
            return self._state(
                "series", instrument, "input_error", str(exc), provider="worldbank", series_id=raw_code,
                next_action=f"Choose up to {MAX_COUNTRIES} countries by ISO3 code.",
            )
        today = _dt.date.today()
        try:
            start, end = year_window(params.get("years"), params.get("start_year"), params.get("end_year"), today)
        except ValueError as exc:
            return self._state(
                "series", instrument, "input_error", str(exc), provider="worldbank", series_id=raw_code,
                next_action="Pick 5, 10, 20 or 50 years, or a custom start and end year.",
            )
        results = await asyncio.gather(
            *(worldbank.fetch_indicator(iso, raw_code, start_year=start, end_year=end) for iso in countries),
            return_exceptions=True,
        )
        names = await self._names()
        blocks: list[dict[str, Any]] = []
        for iso, outcome in zip(countries, results):
            if isinstance(outcome, ProviderError):
                blocks.append({"iso3": iso, "name": names.get(iso, iso), "data_state": outcome.state,
                               "reason": outcome.message, "result": None})
            elif isinstance(outcome, BaseException):
                raise outcome
            else:
                blocks.append({"iso3": iso, "name": names.get(iso, iso), "data_state": "ok",
                               "reason": None, "result": outcome})
        await self._add_ranks(blocks, raw_code, start, end)
        # Read here so the pane-parameter audit sees it; the shared helper interprets the value.
        if recessions_wanted({"recessions": params.get("recessions", "on")}):
            recessions = await fetch_recessions(
                fred_with_keyless_fallback(None),
                start_date=f"{start}-01-01",
                timeout=RECESSION_TIMEOUT_S,
            )
        else:
            recessions = recessions_skipped()
        return self._series_result(instrument, raw_code, blocks, start, end, params, recessions)

    async def _names(self) -> dict[str, str]:
        try:
            return {row["iso3"]: row["name"] for row in await worldbank.list_countries()}
        except ProviderError:
            return {}

    async def _add_ranks(self, blocks: list[dict[str, Any]], code: str, start: int, end: int) -> None:
        """Rank each answered country among real countries in its latest year.

        Sequential on purpose: the first call fills the disk cache of every country's
        values, so the rest read it instead of paging the whole indicator again.
        """
        for block in blocks:
            block["rank"] = None
            if block["result"] is None:
                continue
            try:
                ranked = await worldbank.rank_latest(code, block["iso3"], start_year=start, end_year=end)
            except ProviderError as exc:
                block["rank_reason"] = exc.message
                continue
            block["rank"] = {"rank": ranked["rank"], "of": ranked["of"], "year": ranked["year"],
                             "value": ranked["value"], "unit": ranked["unit"]}

    def _series_result(
        self,
        instrument: Instrument | None,
        code: str,
        blocks: list[dict[str, Any]],
        start: int,
        end: int,
        params: dict[str, Any],
        recessions: dict[str, Any],
    ) -> FunctionResult:
        answered = [b for b in blocks if b["result"] is not None]
        if not answered:
            # Every requested country failed: one named state when they agree, otherwise a provider outage.
            states = {b["data_state"] for b in blocks}
            state = states.pop() if len(states) == 1 else "provider_unavailable"
            reason = blocks[0]["reason"] or "no World Bank observations in this window"
            return self._state(
                "series", instrument, state, reason, provider="worldbank", series_id=code,
                next_action="Widen the year window or try another country or indicator.",
                sources=[worldbank.SOURCE],
            )
        first_series = answered[0]["result"].series
        unit = next((b["result"].series.get("unit") for b in answered if b["result"].series.get("unit")), None)
        series_out: list[dict[str, Any]] = []
        countries_out: list[dict[str, Any]] = []
        warnings: list[str] = []
        for block in blocks:
            entry: dict[str, Any] = {
                "iso3": block["iso3"], "name": block["name"], "data_state": block["data_state"],
                "reason": block["reason"], "latest": None, "rank": block.get("rank"),
            }
            if block["result"] is not None:
                result: FetchResult = block["result"]
                obs = result.series["observations"]
                present = [item for item in obs if item["value"] is not None]
                if present:
                    entry["latest"] = {"date": present[-1]["date"], "year": int(present[-1]["date"][:4]),
                                       "value": present[-1]["value"]}
                if result.dropped_rows:
                    warnings.append(f"{block['iso3']}: {result.dropped_rows} row(s) had an unreadable date")
                series_out.append({
                    "id": block["iso3"], "label": block["name"], "unit": result.series.get("unit"),
                    "observations": obs, "rank": block.get("rank"),
                })
                if not present:
                    entry["data_state"] = "empty"
                    entry["reason"] = f"World Bank has no value for {block['iso3']} in {start}-{end}"
            if block.get("rank_reason"):
                warnings.append(f"{block['iso3']} rank unavailable: {block['rank_reason']}")
            countries_out.append(entry)
        rows = _rows(series_out)
        focus = next((c for c in countries_out if c["latest"] is not None), None)
        as_of = max((c["latest"]["date"] for c in countries_out if c["latest"]), default=None)
        cards: list[dict[str, Any]] = []
        if focus is not None:
            cards.append({"key": "latest", "label": f"Latest, {focus['iso3']}",
                          "value": focus["latest"]["value"], "unit": unit,
                          "as_of": focus["latest"]["date"]})
            rank = focus.get("rank")
            if rank:
                cards.append({"key": "rank", "label": f"Rank, {focus['iso3']}", "value": rank["rank"],
                              "of": rank["of"], "unit": None, "as_of": f"{rank['year']}-01-01"})
        years_preset = str(params.get("years") or "10").strip().lower()
        if recessions.get("status") not in ("ok", "off"):
            warnings.append(f"recession dates unavailable: {recessions.get('reason') or 'no USREC data'}")
        data = {
            "mode": "series",
            "status": "ok",
            "data_state": "ok",
            "provider": "worldbank",
            "indicator": {"id": code, "title": _indicator_title(first_series, answered[0]["iso3"]), "unit": unit,
                          "source": worldbank.SOURCE},
            "years": years_preset,
            "start_year": start,
            "end_year": end,
            "window_start": f"{start}-01-01",
            "countries": countries_out,
            "series": series_out,
            "rows": rows,
            "cards": cards,
            "as_of": as_of,
            "recessions": recessions,
            "source": worldbank.SOURCE,
            "endpoint": f"{worldbank.BASE}/country/{{iso}}/indicator/{code}",
            "source_mode": "cache" if all(b["result"].from_cache for b in answered) else "live",
            "next_actions": [],
            "reason": None,
        }
        return self._result("series", instrument, data, sources=[worldbank.SOURCE], warnings=warnings)

    # ------------------------------------------------------------ envelopes

    def _error(self, mode: str, instrument: Instrument | None, exc: ProviderError) -> FunctionResult:
        return self._state(mode, instrument, exc.state, exc.message,
                           next_action=exc.next_action, provider="worldbank")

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
        """A named non-data outcome; ``data_state`` keeps the finer reason."""
        status = {"input_error": "input_error", "empty": "empty"}.get(state, "provider_unavailable")
        data = {
            "mode": mode,
            "status": status,
            "data_state": state,
            "reason": reason,
            "provider": provider,
            "series_id": series_id,
            "series": [],
            "countries": [],
            "rows": [],
            "cards": [],
            "as_of": None,
            "source": worldbank.SOURCE,
            "next_actions": [next_action] if next_action else [],
        }
        return self._result(mode, instrument, data, sources=sources or [], warnings=[f"WBDA: {reason}"])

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


def _limit(value: Any, default: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return min(max(number, 1), 300)


def _rows(series_out: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """One row per year (newest first); each country's value or null for a gap."""
    by_date: dict[str, dict[str, float | None]] = {}
    for item in series_out:
        for obs in item["observations"]:
            by_date.setdefault(obs["date"], {})[item["id"]] = obs["value"]
    rows: list[dict[str, Any]] = []
    for date in sorted(by_date, reverse=True):
        values = {item["id"]: by_date[date].get(item["id"]) for item in series_out}
        rows.append({"date": date, "year": int(date[:4]), "values": values})
    return rows


__all__ = [
    "DEFAULT_COUNTRIES",
    "DEFAULT_INDICATOR",
    "MAX_COUNTRIES",
    "MODES",
    "WBDAFunction",
    "YEAR_PRESETS",
    "parse_countries",
    "year_window",
]
