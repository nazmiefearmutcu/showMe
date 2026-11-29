"""TPCL — Trade Policy Calculator: tariff cost and benefit with barrier removal and a sensitivity grid.

The calculator is pure arithmetic over the inputs the user sets (import value, tariff, import
demand elasticity, pass-through). Formulas are returned with the numbers. No elasticity default
is assumed; a missing input returns ``needs_input``.
"""

from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.macro.worldbank_adapter import WorldBankAdapter
from showme.engine.services import trade_policy as tp
from showme.engine.services import trade_policy_calcs as calcs

TRADE_SHARE_INDICATOR = "NE.TRD.GNFS.ZS"
TRADE_SHARE_SOURCE = f"worldbank:{TRADE_SHARE_INDICATOR}"
TRADE_SHARE_LOOKBACK_YEARS = 10
_ISO3 = re.compile(r"^[A-Za-z]{3}$")

MODES = ("tariff", "trade_gdp", "viner", "quota", "subsidy", "ntb")
MODEL_BY_MODE = {
    "tariff": "small_country_partial_equilibrium",
    "trade_gdp": "trade_openness_ratio",
    "viner": "viner_one_partner",
    "quota": "quota_linear_demand",
    "subsidy": "production_subsidy_linear_supply",
    "ntb": "ad_valorem_equivalent",
}


def _run_mode(mode: str, params: dict[str, Any]) -> dict[str, Any]:
    if mode == "tariff":
        return tp.calculate(
            params.get("import_value_usd"),
            params.get("tariff_pct"),
            params.get("elasticity"),
            params.get("pass_through"),
        )
    if mode == "trade_gdp":
        return calcs.trade_openness(params.get("trade_usd"), params.get("gdp_usd"))
    if mode == "viner":
        return calcs.viner(
            params.get("nonmember_imports_usd"),
            params.get("cost_ratio"),
            params.get("tariff_pct"),
            params.get("creation_volume_usd"),
            params.get("domestic_premium_pct"),
        )
    if mode == "quota":
        return calcs.quota(
            params.get("import_value_usd"),
            params.get("elasticity"),
            params.get("cut_pct"),
            params.get("pass_through"),
        )
    if mode == "subsidy":
        return calcs.subsidy(
            params.get("output_value_usd"),
            params.get("supply_elasticity"),
            params.get("subsidy_pct"),
        )
    return calcs.ntb(
        params.get("import_value_usd"),
        params.get("elasticity"),
        params.get("ave_pct"),
        params.get("pass_through"),
    )


@FunctionRegistry.register
class TPCLFunction(BaseFunction):
    code = "TPCL"
    name = "Trade Policy Calculator"
    category = "trade"
    description = (
        "Trade policy calculators on user-set inputs: tariff cost and barrier removal, trade-to-GDP openness, "
        "Viner creation and diversion, quota equivalent and rent, production subsidy and non-tariff barrier, "
        "each with formulas shown."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        now = datetime.now(timezone.utc)
        mode = str(params.get("mode") or "tariff").strip().lower()
        if mode not in MODES:
            data: dict[str, Any] = {
                "status": "input_error",
                "reason": f"mode must be one of {', '.join(MODES)} (got {mode!r})",
            }
        elif mode == "trade_gdp" and str(params.get("country") or "").strip():
            data = await _trade_share(params, getattr(self.deps, "worldbank", None))
        else:
            data = _run_mode(mode, params)
        data.setdefault("reason", None)
        data["mode"] = mode
        fetched = data.get("source") == "data"
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={"as_of_fetch": now.isoformat(), **data},
            sources=[TRADE_SHARE_SOURCE] if fetched else ["user_inputs"],
            metadata={
                "model": MODEL_BY_MODE.get(mode, "unknown"),
                "mode": mode,
                "data_mode": "live_official" if fetched else "modeled",
                "live": fetched,
            },
        )


async def _fetch_trade_share(
    country: str, adapter: Any | None
) -> tuple[float | None, int | None, str | None]:
    """Latest NE.TRD.GNFS.ZS value for a country as (percent, year, error). A gap is never zero."""
    owned = adapter is None
    client = adapter if adapter is not None else WorldBankAdapter()
    now_year = datetime.now(timezone.utc).year
    try:
        frame = await client.indicator(
            country,
            TRADE_SHARE_INDICATOR,
            start=now_year - TRADE_SHARE_LOOKBACK_YEARS,
            end=now_year,
        )
    except Exception as exc:  # network, HTTP or parse failure: the caller shows the reason
        return None, None, f"World Bank did not answer ({type(exc).__name__})."
    finally:
        if owned:
            http = getattr(client, "_client", None)
            if http is not None:
                await http.aclose()
    if frame is None or getattr(frame, "empty", True):
        return None, None, (
            f"World Bank has no {TRADE_SHARE_INDICATOR} value for {country} in the last "
            f"{TRADE_SHARE_LOOKBACK_YEARS} years."
        )
    return float(frame["value"].iloc[-1]), int(frame.index[-1]), None


async def _trade_share(params: dict[str, Any], adapter: Any | None) -> dict[str, Any]:
    """Trade-to-GDP from the World Bank series, tagged data. A failed fetch keeps the user path as fallback.

    The user's trade and GDP (when both are typed) give a ``user``-tagged value. If the fetch fails,
    ``reason`` names the failure and ``trade_to_gdp_pct`` is the user value or null.
    """
    country = str(params.get("country") or "").strip().upper()
    if not _ISO3.match(country):
        return {
            "status": "input_error",
            "reason": f"Country must be an ISO3 code such as USA or DEU, got {country!r}.",
            "trade_to_gdp_pct": None,
            "source": None,
        }
    typed = params.get("trade_usd") not in (None, "") and params.get("gdp_usd") not in (None, "")
    user = calcs.trade_openness(params.get("trade_usd"), params.get("gdp_usd")) if typed else None
    user_pct = user.get("trade_to_gdp_pct") if user and user.get("status") == "ok" else None

    value, year, error = await _fetch_trade_share(country, adapter)
    if value is not None:
        pct = round(value, 4)
        return {
            "status": "ok",
            "reason": None,
            "country": country,
            "trade_to_gdp_pct": pct,
            "source": "data",
            "year": year,
            "inputs": [{
                "key": "trade_to_gdp_pct",
                "value": pct,
                "source": "data",
                "year": year,
                "series": TRADE_SHARE_INDICATOR,
            }],
            "formulas": [
                "Trade openness: trade-to-GDP = (exports + imports) / GDP x 100, the World Bank "
                f"{TRADE_SHARE_INDICATOR} series for {country} in {year}",
            ],
            "notes": [
                "Value fetched from the World Bank for the latest year it reports. Type trade and GDP "
                "for the same year to compare with your own numbers.",
            ],
        }
    fallback = user_pct is not None
    return {
        "status": "ok" if fallback else "provider_unavailable",
        "reason": error,
        "country": country,
        "trade_to_gdp_pct": user_pct,
        "source": "user" if fallback else None,
        "year": None,
        "inputs": (user or {}).get("inputs", []),
        "formulas": ["Trade openness: trade-to-GDP = T / Y * 100 (your typed trade and GDP)"] if fallback else [],
        "notes": [
            "The World Bank value is unavailable, so the number shown is from the trade and GDP you typed."
            if fallback else "Type total trade and GDP to compute the ratio by hand while the fetch is unavailable.",
        ],
    }
