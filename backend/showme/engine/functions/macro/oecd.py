"""OECD: SDMX dataflow browser and observations with frequency and country controls.

Modes (``mode``):
  search  dataflow catalogue (OECD SDMX), filtered by ``query``; cached for a week
  data    one dataflow with an SDMX key built from frequency, countries and the
          remaining dimensions (or an exact ``key``)

The key is shown exactly as it was sent. For most OECD flows the first two
dimensions are FREQ and REF_AREA, so the frequency and country controls fill
those and ``rest`` fills the others. A key that matches several series is an
input_error that lists the candidate keys; the handler never picks one.
Missing observations stay null (gaps); the unit comes from the SDMX attribute
UNIT_MEASURE and is null when the message does not state it.
"""

from __future__ import annotations

import datetime as _dt
import re
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.macro import oecd_adapter
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError
from showme.engine.functions.macro.dexp import _cards

MODES = ("search", "data")
FREQUENCY_CODES = ("A", "Q", "M")
FREQUENCY_LABELS = {"A": "annual", "Q": "quarterly", "M": "monthly"}
MAX_COUNTRIES = 10
_SEARCH_LIMIT = 40
_COUNTRY = re.compile(r"[A-Za-z]{3}")
_REST = re.compile(r"[A-Za-z0-9_.+\-*]{0,160}")
_PAIR = re.compile(r"([A-Z][A-Z0-9_]{0,40})=([A-Za-z0-9_+\-*]{0,60})")


def parse_dimension_values(rest: str) -> dict[str, str] | None:
    """``DIM=VALUE`` pairs (comma separated) as a map, or None when ``rest`` is not in that form."""
    text = rest.strip()
    if "=" not in text:
        return None
    values: dict[str, str] = {}
    for chunk in [c.strip() for c in text.split(",") if c.strip()]:
        name, sep, value = chunk.partition("=")
        candidate = f"{name.strip().upper()}={value.strip()}"
        match = _PAIR.fullmatch(candidate) if sep else None
        if not match:
            raise ValueError(f"{chunk!r} is not DIMENSION=VALUE (for example TRANSACTION=B1GQ)")
        values[match.group(1)] = match.group(2)
    return values


def parse_countries(raw: Any) -> list[str]:
    """Country codes (ISO3, as the OECD REF_AREA uses them) joined later with '+'."""
    parts = [part for part in re.split(r"[\s,;+]+", str(raw or "").strip()) if part]
    codes: list[str] = []
    for part in parts:
        if not _COUNTRY.fullmatch(part):
            raise ValueError(f"{part!r} is not a country code (for example USA, GBR or DEU)")
        code = part.upper()
        if code not in codes:
            codes.append(code)
    if len(codes) > MAX_COUNTRIES:
        raise ValueError(f"choose at most {MAX_COUNTRIES} countries per request")
    return codes


def window_years(raw_start: Any, raw_end: Any) -> tuple[int | None, int | None]:
    """Optional start and end years; a non-year text is a ValueError the caller reports."""
    def one(raw: Any, label: str) -> int | None:
        if raw is None or str(raw).strip() == "":
            return None
        try:
            year = int(str(raw).strip())
        except ValueError as exc:
            raise ValueError(f"{label} must be a year") from exc
        if not 1950 <= year <= _dt.date.today().year + 1:
            raise ValueError(f"{label} is outside the supported range")
        return year

    start = one(raw_start, "start year")
    end = one(raw_end, "end year")
    if start is not None and end is not None and start > end:
        raise ValueError("the start year is after the end year")
    return start, end


def key_frequency(sdmx_key: str) -> str | None:
    """The frequency the SDMX key names in its first position (A, Q or M), as a label, or None."""
    return FREQUENCY_LABELS.get(sdmx_key.split(".")[0].strip().upper())


def build_key(frequency: str, countries: list[str], rest: str) -> str:
    """The SDMX key: FREQ, then REF_AREA (several countries joined with '+'), then the rest."""
    head = frequency
    if countries:
        head = f"{frequency}.{'+'.join(countries)}"
    return f"{head}.{rest}" if rest else head


@FunctionRegistry.register
class OECDFunction(BaseFunction):
    code = "OECD"
    name = "OECD Dataset Explorer"
    asset_classes = (AssetClass.MACRO,)
    category = "macro"
    description = (
        "OECD SDMX dataflows with a searchable catalogue, frequency and country controls, "
        "the SDMX key shown, and candidate keys when a key is ambiguous."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        mode = str(params.get("mode") or "data").strip().lower()
        if mode not in MODES:
            return self._state(
                mode, instrument, "input_error", f"unknown mode {mode!r}",
                next_action=f"Use one of: {', '.join(MODES)}.",
            )
        try:
            if mode == "search":
                return await self._search(instrument, params)
            return await self._data(instrument, params)
        except ProviderError as exc:
            return self._state(mode, instrument, exc.state, exc.message, next_action=exc.next_action,
                               extra=exc.details)

    async def _search(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        query = re.sub(r"\s+", " ", str(params.get("query") or "").strip())
        rows = await oecd_adapter.search_dataflows(query, limit=_SEARCH_LIMIT)
        data = {
            "mode": "search", "status": "ok" if rows else "empty",
            "data_state": "ok" if rows else "empty", "query": query,
            "results": rows, "count": len(rows), "truncated": len(rows) >= _SEARCH_LIMIT,
            "source": oecd_adapter.SOURCE, "next_actions": [] if rows else ["Try a broader word, for example prices or GDP."],
            "reason": None if rows else f"no OECD dataflow matched {query!r}",
        }
        return self._result("search", instrument, data, sources=[oecd_adapter.SOURCE], warnings=[])

    async def _data(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        flow = str(params.get("dataflow") or "").strip()
        if not flow:
            return self._state(
                "data", instrument, "input_error", "choose an OECD dataset first",
                next_action="Search the dataset list and pick a dataflow.",
            )
        frequency = str(params.get("frequency") or "Q").strip().upper()
        if frequency not in FREQUENCY_CODES:
            return self._state(
                "data", instrument, "input_error", f"unknown frequency {frequency!r}",
                series_id=flow, next_action="Use annual (A), quarterly (Q) or monthly (M).",
            )
        try:
            countries = parse_countries(params.get("countries"))
            start, end = window_years(params.get("start_year"), params.get("end_year"))
        except ValueError as exc:
            return self._state("data", instrument, "input_error", str(exc), series_id=flow,
                               next_action="Fix the country codes or years and try again.")
        rest = str(params.get("rest") or "").strip().strip(".")
        exact = str(params.get("key") or "").strip()
        try:
            pairs = parse_dimension_values(rest)
        except ValueError as exc:
            return self._state("data", instrument, "input_error", str(exc), series_id=flow,
                               next_action="Write the other dimensions as DIMENSION=VALUE, separated by commas.")
        if pairs is None and not _REST.fullmatch(rest):
            return self._state("data", instrument, "input_error", "the remaining key has characters SDMX does not allow",
                               series_id=flow, next_action="Use letters, digits, dots, plus, minus or wildcards.")
        notes: list[str] = []
        # A bare id (for example QNA) is resolved to the full AGENCY,ID,VERSION reference.
        try:
            resolved, structure_ref, flow_candidates = await oecd_adapter.resolve_flow(flow)
        except ProviderError:
            resolved, structure_ref, flow_candidates = flow, (flow if flow.count(",") == 2 else ""), []
        if resolved != flow:
            notes.append(f"Dataset {flow} resolved to {resolved}.")
            flow = resolved
        elif flow_candidates:
            return self._state(
                "data", instrument, "input_error",
                f"{flow!r} matches {len(flow_candidates)} OECD datasets; choose one",
                series_id=flow, next_action="Pick a dataset from the search results.",
                extra={"flow_candidates": flow_candidates},
            )
        dimensions: list[str] = []
        if not exact:
            try:
                dimensions = await oecd_adapter.flow_dimensions(structure_ref) if structure_ref else []
            except ProviderError as exc:
                notes.append(f"The dataset structure could not be read ({exc.message}); the key assumes FREQ.REF_AREA first.")
        if exact:
            sdmx_key = exact
        elif dimensions and "FREQ" in dimensions:
            values = pairs or {}
            unknown = sorted(set(values) - set(dimensions))
            if unknown:
                return self._state(
                    "data", instrument, "input_error",
                    f"{', '.join(unknown)} is not a dimension of this dataset",
                    series_id=flow, next_action=f"Dimensions: {'.'.join(dimensions)}.",
                    extra={"dimensions": dimensions},
                )
            if pairs is None and rest:
                # Positional values fill the dimensions after FREQ and REF_AREA, in order.
                others = [d for d in dimensions if d not in ("FREQ", "REF_AREA")]
                values = dict(zip(others, rest.split("."), strict=False))
            sdmx_key = oecd_adapter.compose_key_for(dimensions, frequency, countries, values)
        else:
            legacy_rest = ".".join((pairs or {}).values()) if pairs is not None else rest
            sdmx_key = build_key(frequency, countries, legacy_rest)
        try:
            result: FetchResult = await oecd_adapter.fetch_series(flow, sdmx_key)
        except ProviderError as exc:
            candidates = list(exc.details.get("candidates") or [])
            return self._state(
                "data", instrument, exc.state, exc.message, next_action=exc.next_action,
                series_id=flow, extra={"sdmx_key": sdmx_key, "candidates": candidates,
                                       "series_count": exc.details.get("series_count"),
                                       "dimensions": dimensions},
            )
        out = self._fetch_result(instrument, result, flow=flow, sdmx_key=sdmx_key,
                                 frequency=frequency, start=start, end=end)
        if isinstance(out.data, dict):
            out.data["dimensions"] = dimensions
        out.warnings = [*notes, *list(out.warnings or [])]
        return out

    def _fetch_result(
        self,
        instrument: Instrument | None,
        result: FetchResult,
        *,
        flow: str,
        sdmx_key: str,
        frequency: str,
        start: int | None,
        end: int | None,
    ) -> FunctionResult:
        series = dict(result.series)
        full = list(series["observations"])
        window = [
            item for item in full
            if (start is None or int(item["date"][:4]) >= start)
            and (end is None or int(item["date"][:4]) <= end)
        ]
        series["observations"] = window
        warnings = list(result.notes)
        if result.dropped_rows:
            warnings.append(f"{result.dropped_rows} row(s) had an unreadable period and were dropped")
        present = [item for item in window if item["value"] is not None]
        if not present:
            return self._state(
                "data", instrument, "empty", "no numeric observations in this window",
                series_id=flow, extra={"sdmx_key": sdmx_key}, sources=[result.source],
                next_action="Widen the year range or change the key.",
            )
        cards = _cards(full, series.get("unit") or None)
        as_of = present[-1]["date"]
        # The label follows the key that was actually requested (an exact key may
        # name another frequency than the control); the observations are the check.
        declared = key_frequency(sdmx_key)
        inferred = series.get("frequency")
        shown_frequency = declared or inferred or FREQUENCY_LABELS[frequency]
        if declared and inferred and declared != inferred:
            warnings.append(f"The key asks for {declared} data but the observations look {inferred}; check the key")
        data = {
            "mode": "data", "status": "ok", "data_state": "ok", "reason": None,
            "source_mode": "cache" if result.from_cache else "live",
            "dataflow": flow,
            "sdmx_key": sdmx_key,
            "frequency": shown_frequency,
            "series": series,
            "rows": list(reversed(window)),
            "cards": cards,
            "as_of": as_of,
            "source": result.source,
            "endpoint": result.endpoint,
            "dropped_rows": result.dropped_rows,
            "window": {"start_year": start, "end_year": end},
            "candidates": [],
            "next_actions": [],
        }
        return self._result("data", instrument, data, sources=[result.source], warnings=warnings)

    def _state(
        self,
        mode: str,
        instrument: Instrument | None,
        state: str,
        reason: str,
        *,
        next_action: str = "",
        series_id: str | None = None,
        sources: list[str] | None = None,
        extra: dict[str, Any] | None = None,
    ) -> FunctionResult:
        status = {"input_error": "input_error", "empty": "empty"}.get(state, "provider_unavailable")
        extra = dict(extra or {})
        data = {
            "mode": mode,
            "status": status,
            "data_state": state,
            "reason": reason,
            "dataflow": series_id,
            "sdmx_key": extra.get("sdmx_key"),
            "series": None,
            "rows": [],
            "cards": [],
            "as_of": None,
            "candidates": list(extra.get("candidates") or []),
            "series_count": extra.get("series_count"),
            "dimensions": list(extra.get("dimensions") or []),
            "flow_candidates": list(extra.get("flow_candidates") or []),
            "source": (sources or [oecd_adapter.SOURCE])[0],
            "next_actions": [next_action] if next_action else [],
        }
        return self._result(mode, instrument, data, sources=sources or [], warnings=[f"OECD: {reason}"])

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


__all__ = ["FREQUENCY_CODES", "MODES", "OECDFunction", "build_key", "parse_countries", "window_years"]
