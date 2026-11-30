"""ECBS: ECB Data Portal series browser (SDMX, keyless).

Two ways in: a labelled preset (deposit facility rate, main refinancing rate,
euro-area HICP, euro-area real GDP growth, euro-area unemployment) or any
FLOW/KEY series the ECB publishes, typed by hand. Both go through the same SDMX
adapter as the Data Explorer, so a key that matches several series is refused
with its candidate keys rather than answered with the first one.

Policy-rate presets also carry the rate changes: each date where the level of
the rate moved, with the move in basis points, read from the full history.
ECB meeting-probability curves are not in any keyless source, so the answer
says so instead of implying them.
"""

from __future__ import annotations

import datetime as _dt
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.macro import explorer
from showme.engine.data_sources.macro.explorer import sdmx_ecb
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError
from showme.engine.functions.macro.dexp import _cards, window_start

# Presets whose level is a policy rate: their rate changes are listed.
POLICY_RATE_PRESETS = frozenset({"ecb-dfr", "ecb-mro"})
ECB_GROUP = "ECB"
WIRP_NOTE = (
    "ECB meeting-probability curves (market-implied rate paths) are not in any keyless "
    "source showMe reads, so they are not shown. WIRP covers the Federal Reserve only."
)


def ecb_presets() -> list[dict[str, Any]]:
    """The ECB presets from the Data Explorer catalogue, in catalogue order."""
    return [
        {"key": item["key"], "label": item["label"], "unit": item.get("unit"),
         "series_id": item["series_id"]}
        for item in explorer.PRESETS if item.get("group") == ECB_GROUP
    ]


def _level_carried(full: list[dict[str, Any]], start: str | None) -> dict[str, Any] | None:
    """The last numeric observation before ``start`` (the level in force at the window start), or None."""
    if start is None:
        return None
    prior = [item for item in full if item["value"] is not None and item["date"] < start]
    return prior[-1] if prior else None


def held_levels(full: list[dict[str, Any]], start: str | None, today: str) -> list[dict[str, Any]]:
    """Step points for a sparse policy-rate series: the level in force at the window start, then every move.

    ECB publishes a policy rate only on the days it moves, so the level in force at the window
    start is the last move before it, and the last level holds until the next move (none yet,
    so it holds to today). Both anchors are real observed levels, never estimates. A gap inside
    the window stays a gap.
    """
    in_window = [item for item in full if start is None or item["date"] >= start]
    rows: list[dict[str, Any]] = []
    carried = _level_carried(full, start)
    if carried is not None and (not in_window or in_window[0]["date"] > start):
        rows.append({"date": start, "value": carried["value"]})
    rows.extend(in_window)
    last = rows[-1] if rows else None
    if last is not None and last["value"] is not None and last["date"] < today:
        rows.append({"date": today, "value": last["value"]})
    return rows


def rate_changes(observations: list[dict[str, Any]], start: str | None) -> list[dict[str, Any]]:
    """Dates where the level moved between two consecutive numeric observations.

    A gap is skipped, never read as a move. The change is in basis points, and
    only changes on or after ``start`` are listed.
    """
    changes: list[dict[str, Any]] = []
    previous: dict[str, Any] | None = None
    for item in observations:
        if item["value"] is None:
            continue
        if previous is not None and item["value"] != previous["value"]:
            if start is None or item["date"] >= start:
                changes.append({
                    "date": item["date"],
                    "from": previous["value"],
                    "to": item["value"],
                    "change_bp": round((item["value"] - previous["value"]) * 100.0, 1),
                })
        previous = item
    return changes


@FunctionRegistry.register
class ECBSFunction(BaseFunction):
    code = "ECBS"
    name = "ECB Data Portal"
    asset_classes = (AssetClass.MACRO,)
    category = "macro"
    description = (
        "ECB Data Portal (SDMX) series browser: policy rates, euro-area HICP, GDP and unemployment "
        "presets, or any FLOW/KEY series, with the SDMX key shown and the policy-rate change history."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        preset_key = str(params.get("preset") or "").strip().lower()
        series_id = str(params.get("series_id") or "").strip()
        today = _dt.date.today()
        if preset_key:
            preset = explorer.find(preset_key)
            if preset is None or preset.get("group") != ECB_GROUP:
                return self._state(
                    "input_error", f"unknown ECB preset {preset_key!r}",
                    "Pick one of the ECB presets, or enter a FLOW/KEY series id.",
                    instrument=instrument,
                )
            series_id = preset["series_id"]
            preset_label = preset["label"]
            unit_hint = preset.get("unit")
        else:
            preset_key = None
            preset_label = None
            unit_hint = None
        if not series_id:
            return self._state(
                "input_error", "no ECB series chosen",
                "Pick a preset, or enter a FLOW/KEY series id such as FM/B.U2.EUR.4F.KR.DFR.LEV.",
                instrument=instrument,
            )
        try:
            start = window_start(params.get("date_range"), today)
        except ValueError as exc:
            return self._state("input_error", str(exc), "Use a date range such as 1Y, 5Y, 10Y or MAX.",
                               instrument=instrument)
        try:
            result: FetchResult = await sdmx_ecb.fetch_series(series_id)
        except ProviderError as exc:
            return self._error(exc, instrument, series_id)
        return self._result(
            instrument, result, series_id=series_id, start=start, preset_key=preset_key,
            preset_label=preset_label, unit_hint=unit_hint,
        )

    def _result(
        self, instrument: Instrument | None, result: FetchResult, *, series_id: str, start: str | None,
        preset_key: str | None, preset_label: str | None, unit_hint: str | None,
    ) -> FunctionResult:
        series = dict(result.series)
        if preset_label:
            series["title"] = preset_label
        if unit_hint and not series.get("unit"):
            series["unit"] = unit_hint
        full = list(series["observations"])
        observations = [item for item in full if start is None or item["date"] >= start]
        present = [item for item in observations if item["value"] is not None]
        flow, _, key = series_id.partition("/")
        # ECB key rates carry the KR dimension (FM/B.U2.EUR.4F.KR.*); Euribor and other market rates do not.
        is_key_rate = flow == "FM" and "KR" in key.split(".") and series.get("unit") == "%"
        is_policy_rate = bool(preset_key in POLICY_RATE_PRESETS or is_key_rate)
        carried = _level_carried(full, start) if is_policy_rate else None
        if not present and carried is None:
            return self._state(
                "empty", "no numeric observations in this window", "Widen the date range.",
                instrument=instrument, series_id=series_id,
            )
        changes = rate_changes(full, start) if is_policy_rate else []
        chart_rows = held_levels(full, start, _dt.date.today().isoformat()) if is_policy_rate else observations
        latest = present[-1] if present else carried
        warnings = list(result.notes)
        if result.dropped_rows:
            warnings.append(f"{result.dropped_rows} row(s) had an unreadable date and were dropped")
        data = {
            "mode": "series",
            "status": "ok",
            "data_state": "ok",
            "reason": None,
            "preset": preset_key,
            "series_id": series_id,
            "flow": flow,
            "sdmx_key": key,
            "label": series.get("title"),
            "unit": series.get("unit"),
            "series": dict(series, observations=chart_rows),
            "chart_kind": "step" if is_policy_rate else "line",
            "level_carried_from": carried["date"] if carried is not None else None,
            "rows": list(reversed(observations)),
            "cards": _cards(full, series.get("unit") or None),
            "rate_changes": changes,
            "rate_changes_note": (
                "Policy-rate moves in basis points, read from the full history; gaps are not moves."
                if is_policy_rate else None
            ),
            "seasonal_adjustment": "not applicable" if is_policy_rate else "not stated in the SDMX key",
            "wirp_pairing": {"available": False, "note": WIRP_NOTE},
            "presets": ecb_presets(),
            "as_of": latest["date"],
            "source": result.source,
            "endpoint": result.endpoint,
            "source_mode": "cache" if result.from_cache else "live",
            "dropped_rows": result.dropped_rows,
            "window_start": start,
            "next_actions": [],
        }
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=data,
            metadata={"mode": "series", "as_of": latest["date"], "series_id": series_id},
            sources=[result.source],
            warnings=warnings,
        )

    def _error(self, exc: ProviderError, instrument: Instrument | None, series_id: str) -> FunctionResult:
        return self._state(
            exc.state, exc.message, exc.next_action, instrument=instrument, series_id=series_id,
            details=exc.details,
        )

    def _state(
        self, state: str, reason: str, next_action: str = "", *, instrument: Instrument | None,
        series_id: str | None = None, details: dict[str, Any] | None = None,
    ) -> FunctionResult:
        status = {"input_error": "input_error", "empty": "empty"}.get(state, "provider_unavailable")
        data = {
            "mode": "series", "status": status, "data_state": state, "reason": reason,
            "preset": None, "series_id": series_id, "series": None, "rows": [], "cards": [],
            "rate_changes": [], "rate_changes_note": None, "seasonal_adjustment": None,
            "wirp_pairing": {"available": False, "note": WIRP_NOTE},
            "presets": ecb_presets(), "as_of": None, "source": sdmx_ecb.SOURCE,
            "candidates": list((details or {}).get("candidates", [])),
            "next_actions": [next_action] if next_action else [],
        }
        return FunctionResult(
            code=self.code, instrument=instrument, data=data,
            metadata={"mode": "series", "as_of": None}, sources=[],
            warnings=[f"ECBS: {reason}"],
        )


__all__ = ["ECBSFunction", "ECB_GROUP", "POLICY_RATE_PRESETS", "ecb_presets", "rate_changes"]
