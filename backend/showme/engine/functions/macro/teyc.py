"""TEYC: Trading Economics country indicators and government yield curve (API key required).

Two datasets, both behind a Trading Economics key:

  country      latest and previous value, date and change of each indicator for one
               country (TE country name). Each row names the TE country and the TE
               indicator it came from.
  yield_curve  the government bond curve for one country, by tenor, with the latest
               yield and the previous close (TE ``Last`` and ``Previous``) for an overlay.

Without a key the answer is ``not_configured`` with the variable to set; nothing is
fetched and no value is shown. A missing observation is a null gap, never zero.
The key is resolved by the adapter (environment first, then the OS vault) and is never
placed in a response, a cache key or an error message.
"""

from __future__ import annotations

import re
from datetime import UTC, datetime
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.tradingeconomics_adapter import TradingEconomicsAdapter

SOURCE_LABEL = "Trading Economics API (key required)"
SOURCE_ID = "tradingeconomics:api"
KEY_ENV = TradingEconomicsAdapter.api_key_env
DATASETS = ("country", "yield_curve")
DEFAULT_COUNTRY = "united states"
DEFAULT_INDICATORS = ("gdp growth rate", "inflation rate", "interest rate", "unemployment rate")
TTL_S = 3600
_TENOR = re.compile(r"(\d+(?:\.\d+)?)\s*(y|yr|yrs|year|years|m|mo|mos|month|months)\b", re.IGNORECASE)
_METHODOLOGY = (
    "TEYC reads Trading Economics with the account key. Country rows take the latest non-null value of an "
    "indicator and the value before it; change is their difference, null when either is missing. Yield curve "
    "points come from the government bond list for the chosen country: tenor is parsed from the bond name, "
    "latest is TE Last, previous is TE Previous (the previous close). Gaps are null, never zero. Without "
    f"{KEY_ENV} nothing is fetched and the state is not_configured."
)
_FIELD_DICTIONARY = {
    "rows[].latest": "Latest non-null TE value of the indicator (null when TE has none).",
    "rows[].previous": "The non-null value before the latest one.",
    "rows[].change": "latest minus previous; null when either is missing.",
    "rows[].te_country": "Country name as Trading Economics reports it.",
    "rows[].te_indicator": "Indicator name as Trading Economics reports it.",
    "curve[].latest": "Latest yield for this tenor, percent.",
    "curve[].previous": "Previous close yield for this tenor, percent.",
}


def _adapter() -> TradingEconomicsAdapter:
    """A fresh adapter per call; the key is read on use (env, then vault)."""
    return TradingEconomicsAdapter()


def _number(value: Any) -> float | None:
    return common.to_number(value)


def _tenor_years(name: str) -> tuple[str, float] | None:
    """Parse a bond name such as ``United States 10Y`` into ``("10Y", 10.0)``."""
    match = _TENOR.search(name or "")
    if not match:
        return None
    amount = float(match[1])
    unit = match[2].lower()
    if unit.startswith("m"):
        years = amount / 12.0
        label = f"{match[1]}M"
    else:
        years = amount
        label = f"{match[1]}Y"
    return label, years


def _country_row(country: str, indicator: str, history: list[dict[str, Any]]) -> dict[str, Any]:
    """Latest and previous non-null values of one indicator (TE rows, sorted by date)."""
    dated = []
    for row in history:
        value = _number(row.get("Value"))
        date_text = str(row.get("Date") or "")[:10]
        if value is None or not date_text:
            continue
        dated.append((date_text, value, row))
    dated.sort(key=lambda item: item[0])
    te_country = next((str(r.get("Country")) for r in history if r.get("Country")), country.title())
    te_indicator = next((str(r.get("Category")) for r in history if r.get("Category")), indicator)
    base = {
        "te_country": te_country,
        "te_indicator": te_indicator,
        "indicator_query": indicator,
        "frequency": next((str(r.get("Frequency")) for r in history if r.get("Frequency")), None),
        "unit": next((str(r.get("Unit")) for r in history if r.get("Unit")), None),
    }
    if not dated:
        return {**base, "latest": None, "as_of": None, "previous": None, "previous_as_of": None,
                "change": None, "reason": "no numeric value from Trading Economics"}
    latest_date, latest_value, _ = dated[-1]
    previous = dated[-2] if len(dated) > 1 else None
    change = None if previous is None else latest_value - previous[1]
    return {
        **base,
        "latest": latest_value,
        "as_of": latest_date,
        "previous": None if previous is None else previous[1],
        "previous_as_of": None if previous is None else previous[0],
        "change": change,
        "reason": None,
    }


def _curve_points(rows: list[dict[str, Any]], country: str) -> list[dict[str, Any]]:
    target = country.strip().lower()
    points: list[dict[str, Any]] = []
    for row in rows:
        if str(row.get("Country") or "").strip().lower() != target:
            continue
        name = str(row.get("Name") or row.get("Symbol") or "")
        tenor = _tenor_years(name)
        if tenor is None:
            continue
        label, years = tenor
        points.append({
            "tenor": label,
            "tenor_years": years,
            "te_country": str(row.get("Country")),
            "te_indicator": name,
            "symbol": str(row.get("Symbol") or "") or None,
            "latest": _number(row.get("Last")),
            "latest_as_of": str(row.get("Date") or "")[:10] or None,
            "previous": _number(row.get("Previous")),
        })
    points.sort(key=lambda item: item["tenor_years"])
    return points


@FunctionRegistry.register
class TEYCFunction(BaseFunction):
    code = "TEYC"
    name = "Trading Economics Country Data"
    category = "macro"
    description = (
        "Trading Economics country indicators and the government yield curve by country. Needs a "
        "Trading Economics API key; without one it names the variable instead of showing numbers."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        adapter = _adapter()
        try:
            return await self._run(adapter, params)
        finally:
            await adapter.aclose()

    async def _run(self, adapter: TradingEconomicsAdapter, params: dict[str, Any]) -> FunctionResult:
        dataset = str(params.get("dataset") or "country").strip().lower()
        if dataset not in DATASETS:
            return self._result(
                status="input_error", reason=f"Dataset must be one of: {', '.join(DATASETS)}.",
                dataset=dataset, country=None, indicators=[], rows=[], curve=[],
            )
        country = " ".join(str(params.get("country") or "").strip().lower().split())
        if dataset == "yield_curve" and not country:
            return self._result(
                status="input_error", reason="The yield curve needs a country.",
                next_action="Choose a country for the yield curve.",
                dataset=dataset, country=None, indicators=[], rows=[], curve=[],
            )
        if not adapter.has_key():
            return self._result(
                status="not_configured",
                reason=f"Trading Economics needs an API key in {KEY_ENV}.",
                next_action=f"Set {KEY_ENV} to an account key from Trading Economics to load this view.",
                dataset=dataset, country=country or None, indicators=[], rows=[], curve=[],
            )
        if dataset == "country":
            indicators = _parse_indicators(params.get("indicator"))
            target = country or DEFAULT_COUNTRY
            try:
                rows = []
                for indicator in indicators:
                    history, from_cache = await common.cached(
                        "teyc-history", {"country": target, "indicator": indicator}, TTL_S,
                        lambda c=target, i=indicator: adapter.country_history(c, i),
                        usable=lambda value: isinstance(value, list),
                    )
                    rows.append(_country_row(target, indicator, history))
            except Exception as exc:  # noqa: BLE001 - reported as a named provider state
                return self._provider_error(exc, dataset, target, indicators)
            has_data = any(row["latest"] is not None for row in rows)
            as_of = max((row["as_of"] for row in rows if row["as_of"]), default=None)
            note = [] if country else [f"no country given: showing {DEFAULT_COUNTRY}"]
            return self._result(
                status="ok" if has_data else "empty",
                reason=None if has_data else "Trading Economics returned no numeric values for these indicators.",
                dataset=dataset, country=target, indicators=indicators, rows=rows, curve=[],
                as_of=as_of, warnings=note,
            )
        try:
            bonds, _ = await common.cached(
                "teyc-bonds", {}, TTL_S,
                lambda: adapter.bond_yields(),
                usable=lambda value: isinstance(value, list),
            )
        except Exception as exc:  # noqa: BLE001
            return self._provider_error(exc, dataset, country, [])
        curve = _curve_points(bonds, country)
        if not curve:
            return self._result(
                status="empty",
                reason=f"Trading Economics has no government bond tenors for {country}.",
                next_action="Try another country name as Trading Economics writes it.",
                dataset=dataset, country=country, indicators=[], rows=[], curve=[],
            )
        as_of = max((item["latest_as_of"] for item in curve if item["latest_as_of"]), default=None)
        return self._result(
            status="ok", reason=None, dataset=dataset, country=country, indicators=[],
            rows=[], curve=curve, as_of=as_of,
        )

    def _provider_error(self, exc: Exception, dataset: str, country: str | None, indicators: list[str]) -> FunctionResult:
        # The message names the failure class only: a transport error may echo the URL.
        return self._result(
            status="provider_unavailable",
            reason=f"Trading Economics did not answer ({type(exc).__name__}).",
            next_action="Check the key in your account and try again later.",
            dataset=dataset, country=country, indicators=indicators, rows=[], curve=[],
        )

    def _result(
        self,
        *,
        status: str,
        reason: str | None,
        dataset: str,
        country: str | None,
        indicators: list[str],
        rows: list[dict[str, Any]],
        curve: list[dict[str, Any]],
        as_of: str | None = None,
        next_action: str | None = None,
        warnings: list[str] | None = None,
    ) -> FunctionResult:
        live = status == "ok"
        data: dict[str, Any] = {
            "status": status,
            "data_state": {"not_configured": "key_required"}.get(status, status),
            "reason": reason,
            "dataset": dataset,
            "country": country,
            "indicators": indicators,
            "rows": rows,
            "curve": curve,
            "key_env": KEY_ENV,
            "source": SOURCE_LABEL,
            "as_of": as_of if live else None,
            "fetched_at": datetime.now(UTC).isoformat(),
            "next_actions": [next_action] if next_action else [],
            "methodology": _METHODOLOGY,
            "field_dictionary": _FIELD_DICTIONARY,
        }
        all_warnings = list(warnings or [])
        if reason and not live:
            all_warnings.append(f"TEYC: {reason}")
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=data,
            sources=[SOURCE_ID] if live else [],
            warnings=all_warnings,
            metadata={"live": live, "as_of": as_of if live else None, "dataset": dataset},
        )


def _parse_indicators(raw: Any) -> list[str]:
    text = str(raw or "").strip().lower()
    if not text:
        return list(DEFAULT_INDICATORS)
    items = [" ".join(part.split()) for part in text.split(",")]
    return [item for item in items if item][:12] or list(DEFAULT_INDICATORS)


__all__ = ["DATASETS", "DEFAULT_INDICATORS", "KEY_ENV", "SOURCE_ID", "TEYCFunction", "_curve_points", "_country_row", "_tenor_years"]
