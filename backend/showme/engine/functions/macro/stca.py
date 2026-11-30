"""STCA: Statistics Canada. Official national and provincial series from the keyless WDS.

Modes (``mode``):
  series    one vector: a preset (GDP, CPI, labour force, housing starts) with an
            optional province, or a vector id typed by hand. Returns the series,
            the table number and cube coordinate the vector belongs to, the
            member names behind the coordinate, and the latest-value cards.
  find      vector finder: a table number plus member words (for example
            "36-10-0104 Ontario") searches that table's dimension members and
            resolves each match to a vector. Candidates the WDS cannot resolve are
            left out and counted, never guessed.
  presets   the curated Statistics Canada starting points and their province vectors.

Honesty rules this handler keeps: a provider failure is a named state with a
next action; a missing observation is ``None`` (a gap), never zero; every result
names its source and the date of its last observation.
"""

from __future__ import annotations

import datetime as _dt
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.macro import explorer
from showme.engine.data_sources.macro.explorer import ons_statcan_bcb_eia as national
from showme.engine.data_sources.macro.explorer import statcan_finder, statcan_vector_info
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError
from showme.engine.functions.macro.dexp import _cards, window_start

MODES = ("series", "find", "presets")
DEFAULT_PRESET = "statcan-gdp"
NATIONAL = "Canada"
# Monthly vectors: 600 periods is 50 years, the longest window the explorer offers.
LATEST_N = 600
_FIND_LIMIT = 30
_QUERY_MIN_CHARS = 3
_VECTOR_PREFIX = "v"


def statcan_presets() -> list[dict[str, Any]]:
    """Statistics Canada presets from the shared catalogue (no values, only pointers)."""
    return [item for item in explorer.PRESETS if item.get("provider") == "statcan"]


def _province_map(preset: dict[str, Any]) -> dict[str, str]:
    return dict((preset.get("options") or {}).get("province_vectors") or {})


def _parse_vector(raw: str) -> int | None:
    text = raw.strip().lower()
    if text.startswith(_VECTOR_PREFIX):
        text = text[len(_VECTOR_PREFIX):]
    return int(text) if text.isdigit() and len(text) <= 12 else None


@FunctionRegistry.register
class STCAFunction(BaseFunction):
    code = "STCA"
    name = "Statistics Canada"
    asset_classes = (AssetClass.MACRO,)
    category = "macro"
    description = (
        "Statistics Canada WDS: GDP, CPI, labour force and housing starts by province, "
        "with table and vector ids, and a vector finder over table dimensions (keyless)."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        mode = str(params.get("mode") or "series").strip().lower()
        if mode not in MODES:
            return self._state(
                mode, instrument, "input_error", f"unknown mode {mode!r}",
                next_action=f"Use one of: {', '.join(MODES)}.",
            )
        if mode == "presets":
            return self._presets(instrument)
        if mode == "find":
            return await self._find(instrument, params)
        return await self._series(instrument, params)

    # ------------------------------------------------------------ modes

    def _presets(self, instrument: Instrument | None) -> FunctionResult:
        presets = [
            {
                "key": item["key"],
                "label": item["label"],
                "unit": item.get("unit"),
                "vector": item["series_id"],
                "provinces": list(_province_map(item)),
            }
            for item in statcan_presets()
        ]
        data = {
            "mode": "presets", "status": "ok", "data_state": "ok", "presets": presets,
            "count": len(presets), "source": statcan_finder.SOURCE, "next_actions": [], "reason": None,
        }
        return self._result("presets", instrument, data, sources=[statcan_finder.SOURCE], warnings=[])

    async def _find(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        query = explorer.normalise_query(str(params.get("query") or ""))
        if len(query) < _QUERY_MIN_CHARS:
            return self._state(
                "find", instrument, "input_error", f"enter at least {_QUERY_MIN_CHARS} characters",
                next_action="Type a table number and a member, for example '36-10-0104 Ontario'.",
                provider="statcan",
            )
        try:
            rows, notes = await statcan_finder.find_vectors(query, limit=_FIND_LIMIT)
        except ProviderError as exc:
            return self._error("find", instrument, exc)
        data = {
            "mode": "find", "status": "ok" if rows else "empty", "data_state": "ok" if rows else "empty",
            "query": query, "results": rows, "count": len(rows), "source": statcan_finder.SOURCE,
            "note": " ".join(notes) or None, "next_actions": [] if rows else ["Try another member word."],
            "reason": None if rows else f"no vector matched {query!r}",
        }
        return self._result("find", instrument, data, sources=[statcan_finder.SOURCE], warnings=notes)

    async def _series(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        today = _dt.date.today()
        preset_key = str(params.get("preset") or "").strip() or DEFAULT_PRESET
        vector_text = str(params.get("vector") or "").strip()
        province = str(params.get("province") or "").strip() or NATIONAL
        label: str | None = None
        unit_hint: str | None = None
        province_names: list[str] = []
        if vector_text:
            vector_id = _parse_vector(vector_text)
            if vector_id is None:
                return self._state(
                    "series", instrument, "input_error", f"{vector_text!r} is not a vector id",
                    next_action="Enter a vector number such as v41690973, or pick a preset.", provider="statcan",
                )
            vector = f"v{vector_id}"
        else:
            preset = explorer.find(preset_key)
            if preset is None or preset.get("provider") != "statcan":
                return self._state(
                    "series", instrument, "input_error", f"unknown Statistics Canada preset {preset_key!r}",
                    next_action="Pick a preset from the list, or enter a vector id.", provider="statcan",
                )
            label = preset["label"]
            unit_hint = preset.get("unit")
            provinces = _province_map(preset)
            province_names = list(provinces)
            if provinces:
                if province not in provinces:
                    return self._state(
                        "series", instrument, "input_error", f"{province!r} is not in this series",
                        next_action=f"Pick one of: {', '.join(province_names)}.", provider="statcan",
                        series_id=preset["series_id"],
                    )
                vector = provinces[province]
            else:
                if province != NATIONAL:
                    return self._state(
                        "series", instrument, "input_error", "this series is national only",
                        next_action="Pick the annual provincial GDP preset for a province.", provider="statcan",
                        series_id=preset["series_id"],
                    )
                vector = preset["series_id"]
            vector_id = _parse_vector(vector) or 0
        try:
            start = window_start(params.get("date_range"), today)
        except ValueError as exc:
            return self._state(
                "series", instrument, "input_error", str(exc), provider="statcan", series_id=vector,
                next_action="Use a date range such as 5Y, 10Y, 20Y or MAX.",
            )
        try:
            result: FetchResult = await national.fetch_statcan(vector, latest_n=LATEST_N)
        except ProviderError as exc:
            return self._error("series", instrument, exc, series_id=vector)
        try:
            info = await statcan_vector_info.describe_vector(vector_id)
        except ProviderError as exc:
            info = {"known": None, "table": None, "coordinate": None, "cube_title": None, "members": [],
                    "notes": [f"table lookup unavailable: {exc.message}"], "product_id": None, "vector_id": vector_id,
                    "from_cache": False}
        return self._series_result(
            instrument, result, vector=vector, label=label, unit_hint=unit_hint, start=start,
            preset_key=preset_key if not vector_text else None, province=province if province_names else None,
            province_names=province_names, info=info,
        )

    def _series_result(
        self,
        instrument: Instrument | None,
        result: FetchResult,
        *,
        vector: str,
        label: str | None,
        unit_hint: str | None,
        start: str | None,
        preset_key: str | None,
        province: str | None,
        province_names: list[str],
        info: dict[str, Any],
    ) -> FunctionResult:
        series = dict(result.series)
        series["title"] = label or series.get("title") or vector
        if unit_hint and not series.get("unit"):
            series["unit"] = unit_hint
        full = list(series["observations"])
        observations = [item for item in full if not start or item["date"] >= start]
        series["observations"] = observations
        cards = _cards(full, series.get("unit") or None)
        warnings = list(result.notes) + list(info.get("notes") or [])
        if result.dropped_rows:
            warnings.append(f"{result.dropped_rows} row(s) had an unreadable date and were dropped")
        latest_present = next((item for item in reversed(observations) if item["value"] is not None), None)
        if latest_present is None:
            return self._state(
                "series", instrument, "empty", "no numeric observations in this window",
                provider="statcan", series_id=vector, sources=[result.source],
                next_action="Widen the date range, or check the vector in the Statistics Canada table.",
            )
        data = {
            "mode": "series",
            "status": "ok",
            "data_state": "ok",
            "source_mode": "cache" if result.from_cache else "live",
            "provider": "statcan",
            "preset": preset_key,
            "province": province,
            "province_options": province_names,
            "vector": vector,
            "table": info.get("table"),
            "product_id": info.get("product_id"),
            "coordinate": info.get("coordinate"),
            "cube_title": info.get("cube_title"),
            "members": info.get("members") or [],
            "series": series,
            "rows": list(reversed(observations)),
            "cards": cards,
            "as_of": latest_present["date"],
            "source": result.source,
            "endpoint": result.endpoint,
            "dropped_rows": result.dropped_rows,
            "window_start": start,
            "next_actions": [],
            "reason": None,
        }
        return self._result("series", instrument, data, sources=[result.source], warnings=warnings)

    # ------------------------------------------------------------ envelopes

    def _error(
        self,
        mode: str,
        instrument: Instrument | None,
        exc: ProviderError,
        *,
        series_id: str | None = None,
    ) -> FunctionResult:
        return self._state(
            mode, instrument, exc.state, exc.message,
            next_action=exc.next_action, provider="statcan", series_id=series_id,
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
        """A named non-data outcome; ``data_state`` keeps the finer reason."""
        status = {"input_error": "input_error", "empty": "empty"}.get(state, "provider_unavailable")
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
            "source": (sources or [statcan_finder.SOURCE])[0],
            "next_actions": [next_action] if next_action else [],
        }
        return self._result(mode, instrument, data, sources=sources or [], warnings=[f"STCA: {reason}"])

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


__all__ = ["DEFAULT_PRESET", "LATEST_N", "MODES", "STCAFunction", "statcan_presets"]
