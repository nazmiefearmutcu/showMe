"""EUST: Eurostat indicators by country (JSON-stat dissemination API, keyless).

One indicator (GDP growth, unemployment, HICP inflation, population), one
frequency where Eurostat publishes it, and up to five countries or aggregates
at once. Each country is its own Eurostat request, fetched concurrently: one
failing or empty country never hides the others, and a country that failed is
reported with its named state rather than as a zero.

Every answer names the Eurostat dataset code and the exact filter string used,
so the user can reproduce the number in Eurostat's own tables.
"""

from __future__ import annotations

import asyncio
import datetime as _dt
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.macro.explorer import eurostat
from showme.engine.data_sources.macro.explorer.common import FetchResult, ProviderError
from showme.engine.functions.macro.dexp import window_start

MAX_GEOS = 5
DEFAULT_GEOS = "EU27_2020,DE"
# HICP is published for the euro area as EA20 (the HICP aggregate); the other
# euro-area datasets use EA21 (the current 21-member aggregate).
EURO_AREA_21 = "EA21"
EURO_AREA_HICP = "EA20"
_GEO_SPLIT = ","

# Each indicator lists its Eurostat dataset and fixed filters per frequency.
# The geo filter is appended per country; every other dimension is fixed here,
# so each dataset answers one series per country.
INDICATORS: dict[str, dict[str, Any]] = {
    "gdp_growth": {
        "label": "GDP growth, chain-linked volumes",
        "unit": "% change on previous period",
        "default_freq": "Q",
        "frequencies": {
            "Q": ("namq_10_gdp", "s_adj=SCA,unit=CLV_PCH_PRE,na_item=B1GQ"),
            "A": ("nama_10_gdp", "unit=CLV_PCH_PRE,na_item=B1GQ"),
        },
    },
    "unemployment": {
        "label": "Unemployment rate, 15-74 (share of the labour force)",
        "unit": "%",
        "default_freq": "M",
        "frequencies": {
            "M": ("une_rt_m", "s_adj=SA,age=TOTAL,sex=T,unit=PC_ACT"),
            "Q": ("une_rt_q", "s_adj=SA,age=Y15-74,sex=T,unit=PC_ACT"),
            "A": ("une_rt_a", "age=Y15-74,sex=T,unit=PC_ACT"),
        },
    },
    "hicp": {
        "label": "HICP inflation, all items",
        "unit": "%",
        "default_freq": "M",
        "frequencies": {
            "M": ("prc_hicp_manr", "coicop=CP00,unit=RCH_A"),
            "A": ("prc_hicp_aind", "coicop=CP00,unit=RCH_A_AVG"),
        },
    },
    "population": {
        "label": "Population on 1 January",
        "unit": "persons",
        "default_freq": "A",
        "frequencies": {
            "A": ("demo_pjan", "freq=A,unit=NR,sex=T,age=TOTAL"),
        },
    },
}
FREQ_LABELS = {"A": "annual", "Q": "quarterly", "M": "monthly"}


def parse_geos(raw: Any) -> list[str]:
    """Comma-separated geo codes (or a list), de-duplicated in order, upper-cased."""
    if isinstance(raw, (list, tuple)):
        parts = [str(item) for item in raw]
    else:
        parts = str(raw or "").split(_GEO_SPLIT)
    seen: list[str] = []
    for part in parts:
        code = part.strip().upper()
        if code and code not in seen:
            seen.append(code)
    return seen


def dataset_filter(indicator: str, freq: str, geo: str) -> tuple[str, str]:
    """``(dataset, filter_string)`` for one country. HICP uses the EA20 aggregate for the euro area."""
    spec = INDICATORS[indicator]
    dataset, base = spec["frequencies"][freq]
    geo_code = geo
    if indicator == "hicp" and geo == EURO_AREA_21:
        geo_code = EURO_AREA_HICP
    return dataset, f"{base},geo={geo_code}"


_SEASONAL_LABELS = {
    "SCA": "seasonally and calendar adjusted",
    "SA": "seasonally adjusted",
    "NSA": "not seasonally adjusted",
    "CA": "calendar adjusted",
}


def seasonal_adjustment(indicator: str, filter_string: str) -> str:
    """The seasonal-adjustment status of one series, read from its Eurostat s_adj filter.

    Population and HICP carry no s_adj dimension; they are reported as not applicable
    rather than given a guessed status.
    """
    if indicator in ("population", "hicp"):
        return "not applicable"
    for part in filter_string.split(","):
        key, _, value = part.partition("=")
        if key.strip() == "s_adj":
            return _SEASONAL_LABELS.get(value.strip(), f"s_adj={value.strip()}")
    return "not stated in the filter"


def _observations_in_window(observations: list[dict[str, Any]], start: str | None) -> list[dict[str, Any]]:
    if not start:
        return list(observations)
    return [item for item in observations if item["date"] >= start]


@FunctionRegistry.register
class EUSTFunction(BaseFunction):
    code = "EUST"
    name = "Eurostat Indicators"
    asset_classes = (AssetClass.MACRO,)
    category = "macro"
    description = (
        "Eurostat GDP growth, unemployment, HICP inflation and population by country, "
        "with frequency choice, up to five countries side by side and the dataset filter string."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        indicator = str(params.get("indicator") or "gdp_growth").strip().lower()
        if indicator not in INDICATORS:
            return self._state(
                "input_error", f"unknown indicator {indicator!r}",
                f"Use one of: {', '.join(INDICATORS)}.", instrument=instrument,
            )
        spec = INDICATORS[indicator]
        freq = str(params.get("freq") or spec["default_freq"]).strip().upper()
        if freq not in spec["frequencies"]:
            offered = ", ".join(FREQ_LABELS[code] for code in spec["frequencies"])
            return self._state(
                "input_error", f"{spec['label']} is published {offered} by Eurostat, not {freq!r}",
                "Pick one of the frequencies offered for this indicator.", instrument=instrument,
                indicator=indicator,
            )
        geos = parse_geos(params.get("geos") or params.get("geo") or DEFAULT_GEOS)
        if not geos:
            return self._state(
                "input_error", "no country given", "Enter at least one Eurostat geo code, for example DE.",
                instrument=instrument, indicator=indicator,
            )
        if len(geos) > MAX_GEOS:
            return self._state(
                "input_error", f"compare mode takes at most {MAX_GEOS} countries (got {len(geos)})",
                f"Remove {len(geos) - MAX_GEOS} country code(s).", instrument=instrument, indicator=indicator,
            )
        today = _dt.date.today()
        try:
            start = window_start(params.get("date_range"), today)
        except ValueError as exc:
            return self._state("input_error", str(exc), "Use a date range such as 5Y, 10Y or MAX.",
                               instrument=instrument, indicator=indicator)

        results = await asyncio.gather(
            *(self._one_geo(indicator, freq, geo, start) for geo in geos)
        )
        return self._result(instrument, indicator, freq, start, results)

    async def _one_geo(self, indicator: str, freq: str, geo: str, start: str | None) -> dict[str, Any]:
        spec = INDICATORS[indicator]
        dataset, filter_string = dataset_filter(indicator, freq, geo)
        base = {
            "geo": geo,
            "dataset": dataset,
            "filter_string": filter_string,
            "seasonal_adjustment": seasonal_adjustment(indicator, filter_string),
            "endpoint": f"{eurostat.BASE}/{dataset}",
            "hicp_aggregate": EURO_AREA_HICP if (indicator == "hicp" and geo == EURO_AREA_21) else None,
        }
        try:
            filters = eurostat.parse_filters(filter_string)
            fetched: FetchResult = await eurostat.fetch_dataset(dataset, filters)
        except ProviderError as exc:
            return {**base, "state": exc.state, "reason": exc.message,
                    "next_action": exc.next_action, "observations": [], "as_of": None,
                    "eurostat_unit": None, "from_cache": False, "dropped_rows": 0}
        full = list(fetched.series["observations"])
        observations = _observations_in_window(full, start)
        present = [item for item in observations if item["value"] is not None]
        if not present:
            return {**base, "state": "empty",
                    "reason": f"no numeric values for {geo} in this window",
                    "next_action": "Widen the date range.", "observations": observations,
                    "as_of": None, "eurostat_unit": fetched.series.get("unit"),
                    "from_cache": fetched.from_cache, "dropped_rows": fetched.dropped_rows}
        notes = list(fetched.notes)
        if base["hicp_aggregate"]:
            notes.append(f"HICP euro-area aggregate is {EURO_AREA_HICP} in Eurostat; {EURO_AREA_21} is shown as {EURO_AREA_HICP}.")
        return {**base, "state": "ok", "reason": None, "next_action": "",
                "observations": observations, "as_of": present[-1]["date"],
                "eurostat_unit": fetched.series.get("unit"), "from_cache": fetched.from_cache,
                "dropped_rows": fetched.dropped_rows, "notes": notes,
                "label": f"{spec['label']} · {geo}", "source": fetched.source}

    def _result(
        self, instrument: Instrument | None, indicator: str, freq: str, start: str | None,
        results: list[dict[str, Any]],
    ) -> FunctionResult:
        spec = INDICATORS[indicator]
        ok = [item for item in results if item["state"] == "ok"]
        as_of = max((item["as_of"] for item in ok), default=None)
        warnings: list[str] = []
        for item in results:
            warnings.extend(item.get("notes", []))
            if item["state"] != "ok":
                warnings.append(f"EUST {item['geo']}: {item['reason']}")
        if ok:
            status, data_state = "ok", "ok"
            reason = None
        else:
            states = {item["state"] for item in results}
            data_state = states.pop() if len(states) == 1 else "provider_unavailable"
            status = "input_error" if data_state == "input_error" else (
                "empty" if data_state == "empty" else "provider_unavailable")
            reason = results[0]["reason"] if results else "no country answered"
        next_actions = sorted({item["next_action"] for item in results if item.get("next_action")})
        series = [
            {
                "geo": item["geo"],
                "state": item["state"],
                "reason": item["reason"],
                "observations": item["observations"],
                "as_of": item["as_of"],
                "dataset": item["dataset"],
                "filter_string": item["filter_string"],
                "seasonal_adjustment": item["seasonal_adjustment"],
                "endpoint": item["endpoint"],
                "eurostat_unit": item["eurostat_unit"],
                "from_cache": item["from_cache"],
                "dropped_rows": item["dropped_rows"],
            }
            for item in results
        ]
        data = {
            "mode": "series",
            "status": status,
            "data_state": data_state,
            "reason": reason,
            "indicator": indicator,
            "label": spec["label"],
            "unit": spec["unit"],
            "freq": freq,
            "freq_label": FREQ_LABELS[freq],
            "available_freqs": [{"code": code, "label": FREQ_LABELS[code]} for code in spec["frequencies"]],
            "window_start": start,
            "series": series,
            "as_of": as_of,
            "source": eurostat.SOURCE,
            "next_actions": next_actions,
        }
        sources = [eurostat.SOURCE] if ok else []
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=data,
            metadata={"mode": "series", "as_of": as_of, "indicator": indicator, "freq": freq},
            sources=sources,
            warnings=warnings,
        )

    def _state(
        self, state: str, reason: str, next_action: str, *, instrument: Instrument | None,
        indicator: str | None = None,
    ) -> FunctionResult:
        status = "input_error" if state == "input_error" else "provider_unavailable"
        data = {
            "mode": "series", "status": status, "data_state": state, "reason": reason,
            "indicator": indicator, "series": [], "as_of": None, "source": eurostat.SOURCE,
            "next_actions": [next_action] if next_action else [],
        }
        return FunctionResult(
            code=self.code, instrument=instrument, data=data,
            metadata={"mode": "series", "as_of": None}, sources=[], warnings=[f"EUST: {reason}"],
        )


__all__ = ["DEFAULT_GEOS", "EUSTFunction", "INDICATORS", "MAX_GEOS", "dataset_filter", "parse_geos", "seasonal_adjustment"]
