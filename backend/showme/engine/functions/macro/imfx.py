"""IMFX: IMF indicator explorer over the keyless DataMapper API.

Modes (``mode``):
  indicators  the indicator catalogue, filtered by ``query`` (code, label, description)
  countries   the ISO3 country catalogue, for the multi-select
  data        one indicator for up to 12 countries, within a year range

Honesty rules: a year without a published value is a gap (null), never zero;
the unit and scale come from the DataMapper catalogue and are null when it
does not state them; every answer names its source and the latest date it
carries; a provider failure is a named state with a next action.
"""

from __future__ import annotations

import datetime as _dt
import re
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.macro import imf_adapter
from showme.engine.data_sources.macro.explorer.common import ProviderError

MODES = ("data", "indicators", "countries")
DEFAULT_YEARS_BACK = 20
MIN_YEAR = 1950
MAX_YEAR = 2100
_LIMIT = 60
_ISO3_LIST = re.compile(r"[A-Za-z]{3}")
_INDICATOR = re.compile(r"[A-Za-z0-9_]{2,40}")


def parse_countries(raw: Any) -> list[str]:
    """ISO3 codes from a comma- or space-separated text, in order, without duplicates."""
    parts = re.split(r"[\s,;]+", str(raw or "").strip())
    seen: list[str] = []
    for part in parts:
        if not part:
            continue
        code = part.upper()
        if not _ISO3_LIST.fullmatch(part):
            raise ValueError(f"{part!r} is not an ISO3 country code (for example USA, GBR, DEU)")
        if code not in seen:
            seen.append(code)
    return seen


def parse_year(raw: Any, label: str, default: int | None) -> int | None:
    if raw is None or str(raw).strip() == "":
        return default
    try:
        year = int(str(raw).strip())
    except ValueError as exc:
        raise ValueError(f"{label} must be a year, for example {_dt.date.today().year - 10}") from exc
    if not MIN_YEAR <= year <= MAX_YEAR:
        raise ValueError(f"{label} must be between {MIN_YEAR} and {MAX_YEAR}")
    return year


def latest_present(observations: list[dict[str, Any]]) -> dict[str, Any] | None:
    for item in reversed(observations):
        if item["value"] is not None:
            return item
    return None


@FunctionRegistry.register
class IMFXFunction(BaseFunction):
    code = "IMFX"
    name = "IMF Indicator Explorer"
    asset_classes = (AssetClass.MACRO,)
    category = "macro"
    description = (
        "IMF DataMapper indicators for up to twelve countries over a year range; "
        "unit and scale as the catalogue states them, gaps kept as gaps."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        mode = str(params.get("mode") or "data").strip().lower()
        if mode not in MODES:
            return self._state(
                mode, instrument, "input_error", f"unknown mode {mode!r}",
                next_action=f"Use one of: {', '.join(MODES)}.",
            )
        try:
            if mode == "indicators":
                return await self._indicators(instrument, params)
            if mode == "countries":
                return await self._countries(instrument)
            return await self._data(instrument, params)
        except ProviderError as exc:
            return self._state(mode, instrument, exc.state, exc.message, next_action=exc.next_action)

    async def _indicators(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        query = re.sub(r"\s+", " ", str(params.get("query") or "").strip())
        rows = await imf_adapter.search_indicators(query, limit=_LIMIT)
        data = {
            "mode": "indicators", "status": "ok" if rows else "empty",
            "data_state": "ok" if rows else "empty", "query": query,
            "results": rows, "count": len(rows), "truncated": len(rows) >= _LIMIT,
            "source": imf_adapter.SOURCE, "next_actions": [] if rows else ["Try a broader word, for example inflation."],
            "reason": None if rows else f"no indicator matched {query!r}",
        }
        return self._result("indicators", instrument, data, sources=[imf_adapter.SOURCE], warnings=[])

    async def _countries(self, instrument: Instrument | None) -> FunctionResult:
        rows = await imf_adapter.list_countries()
        rows.sort(key=lambda row: row["name"].lower())
        data = {
            "mode": "countries", "status": "ok" if rows else "empty",
            "data_state": "ok" if rows else "empty", "results": rows, "count": len(rows),
            "source": imf_adapter.SOURCE, "next_actions": [], "reason": None if rows else "the country list is empty",
        }
        return self._result("countries", instrument, data, sources=[imf_adapter.SOURCE], warnings=[])

    async def _data(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        indicator = str(params.get("indicator") or "").strip()
        if not _INDICATOR.fullmatch(indicator):
            return self._state(
                "data", instrument, "input_error", "choose an IMF indicator code, for example NGDP_RPCH",
                next_action="Search the indicator list and pick one.",
            )
        try:
            countries = parse_countries(params.get("countries"))
            current = _dt.date.today().year
            start_year = parse_year(params.get("start_year"), "start year", current - DEFAULT_YEARS_BACK)
            end_year = parse_year(params.get("end_year"), "end year", None)
        except ValueError as exc:
            return self._state(
                "data", instrument, "input_error", str(exc), series_id=indicator,
                next_action="Fix the country codes or the year range and try again.",
            )
        if not countries:
            return self._state(
                "data", instrument, "input_error", "choose at least one country",
                series_id=indicator, next_action="Add ISO3 codes such as USA, GBR or DEU.",
            )
        if start_year is not None and end_year is not None and start_year > end_year:
            return self._state(
                "data", instrument, "input_error", "the start year is after the end year",
                series_id=indicator, next_action="Swap the two years.",
            )
        result = await imf_adapter.fetch_values(
            indicator, countries, start_year=start_year, end_year=end_year,
        )
        rows = []
        for entry in result["series"]:
            latest = latest_present(entry["observations"])
            rows.append({
                "iso3": entry["iso3"],
                "name": entry["name"],
                "observations": entry["observations"],
                "has_values": entry["has_values"],
                "dropped_rows": entry["dropped_rows"],
                "latest": latest,
                "state": "ok" if entry["has_values"] else "empty",
            })
        drawn = [row for row in rows if row["has_values"]]
        as_of = max((row["latest"]["date"] for row in drawn if row["latest"]), default=None)
        if not drawn:
            return self._state(
                "data", instrument, "empty",
                f"IMF has no published {indicator} values for {', '.join(countries)} in this window",
                series_id=indicator, sources=[imf_adapter.SOURCE],
                next_action="Widen the year range or try other countries.",
            )
        warnings = []
        empty = [row["iso3"] for row in rows if not row["has_values"]]
        if empty:
            warnings.append(f"No published values for {', '.join(empty)} in this window")
        data = {
            "mode": "data", "status": "ok", "data_state": "ok", "reason": None,
            "source_mode": "cache" if result["from_cache"] else "live",
            "indicator": result["indicator"],
            "series_id": indicator,
            "countries": rows,
            "unit": result["indicator"]["unit"],
            "scale": result["indicator"]["scale"],
            "window": {"start_year": start_year, "end_year": end_year},
            "as_of": as_of,
            "source": imf_adapter.SOURCE,
            "endpoint": result["endpoint"],
            "next_actions": [],
            "note": "Recent years can be IMF projections; DataMapper does not mark them.",
        }
        return self._result("data", instrument, data, sources=[imf_adapter.SOURCE], warnings=warnings)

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
    ) -> FunctionResult:
        status = {"input_error": "input_error", "empty": "empty"}.get(state, "provider_unavailable")
        data = {
            "mode": mode,
            "status": status,
            "data_state": state,
            "reason": reason,
            "series_id": series_id,
            "countries": [],
            "as_of": None,
            "source": (sources or [imf_adapter.SOURCE])[0],
            "next_actions": [next_action] if next_action else [],
        }
        return self._result(mode, instrument, data, sources=sources or [], warnings=[f"IMFX: {reason}"])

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


__all__ = ["IMFXFunction", "MODES", "latest_present", "parse_countries", "parse_year"]
