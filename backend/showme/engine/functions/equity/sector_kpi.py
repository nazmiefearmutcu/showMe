"""SECTOR — sector-specific valuation KPIs.

One handler, one KPI per call, selected by ``kpi``:

  p_tbv, efficiency_ratio (banks), insurer_pb (insurers), rule_of_40 and ltv_cac
  (software), biotech_pipeline (biotech)

The issuer's sector and industry come from the yfinance reference snapshot unless
the caller passes ``sector`` / ``industry`` overrides. A KPI outside its sector
returns ``not_applicable`` naming the sector; an issuer whose sector cannot be
determined returns ``sector_unknown`` (no KPI is guessed). Money and share inputs
the user enters are used as given; price, share count, revenue growth and margin
are sourced from the provider snapshot only when the user leaves them blank, and
each input's source is reported.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any

from showme.analytical import sector_kpi as k
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.equity.des_overview import sector_kind as _des_sector_kind

_METHODOLOGY = (
    "SECTOR computes one sector-specific valuation KPI from the inputs shown. Banks: price to "
    "tangible book and efficiency ratio. Insurers: price to book. Software: Rule of 40 and LTV/CAC. "
    "Biotech: risk-adjusted pipeline value. The issuer's sector comes from the provider snapshot "
    "or an explicit override; a KPI outside its sector is not_applicable, and a sector that cannot "
    "be determined is sector_unknown. A missing input is named, never estimated as zero."
)

_FIELD_DICTIONARY = {
    "value": "The KPI value in its unit (x for multiples, a fraction for ratios, the reporting currency for pipeline value).",
    "status": "ok, not_meaningful, insufficient_input, not_applicable, sector_unknown or input_error.",
    "input_sources": "Where each input came from: user (entered) or yfinance (provider snapshot).",
    "sector": "Sector and industry used, with the source of the classification.",
}


def _kind_for(sector: str | None, industry: str | None) -> str | None:
    """Sector kind used by the KPIs: the des_overview classification plus biotech."""
    kind = _des_sector_kind(sector, industry)
    if kind is not None:
        return kind
    ind = (industry or "").lower()
    if "biotech" in ind or "biopharma" in ind:
        return "biotech"
    return None


def _clean_text(value: Any) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _assets(raw: Any) -> list[dict[str, Any]]:
    if raw in (None, ""):
        return []
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise ValueError(f"'assets' is not valid JSON: {exc.msg}.") from None
    if not isinstance(raw, list):
        raise ValueError("'assets' must be a list of {name, risk_adjusted_npv}.")
    out = []
    for item in raw:
        if not isinstance(item, dict):
            raise ValueError("each pipeline asset must be an object with name and risk_adjusted_npv.")
        out.append(item)
    return out


def _pick(params: dict[str, Any], key: str, sourced: dict[str, Any] | None, source_key: str | None) -> tuple[Any, str]:
    """A user value when given, else the provider value (labelled), else None (labelled missing)."""
    value = params.get(key)
    if value not in (None, ""):
        return value, "user"
    if sourced is not None and source_key is not None and sourced.get(source_key) not in (None, ""):
        return sourced[source_key], "yfinance"
    return None, "missing"


@FunctionRegistry.register
class SectorKPIFunction(BaseFunction):
    code = "SECTOR"
    name = "Sector KPIs"
    asset_classes = (AssetClass.EQUITY,)
    category = "equity"
    description = (
        "Sector-specific valuation KPIs: bank price to tangible book and efficiency ratio, insurer price to book, "
        "software Rule of 40 and LTV/CAC, biotech risk-adjusted pipeline value. Not applicable outside each sector."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        if instrument is None:
            raise ValueError("SECTOR requires instrument")
        kpi = str(params.get("kpi") or "").strip().lower()
        symbol = getattr(instrument, "symbol", None)
        raw, provider_reason = await self._refdata(instrument)
        sector_override = _clean_text(params.get("sector"))
        industry_override = _clean_text(params.get("industry"))
        sector = sector_override or _clean_text(raw.get("sector"))
        industry = industry_override or _clean_text(raw.get("industry"))
        classification_source = (
            "user_override" if (sector_override or industry_override)
            else ("yfinance" if (sector or industry) else None)
        )
        kind = _kind_for(sector, industry)
        sector_info = {
            "sector": sector,
            "industry": industry,
            "kind": kind,
            "kind_label": k.KIND_LABELS.get(kind or "", None),
            "source": classification_source,
        }
        sources = ["yfinance"] if raw else []
        base = {
            "symbol": symbol,
            "kpi": kpi or None,
            "as_of": datetime.now(timezone.utc).isoformat(),
            "sector": sector_info,
            "methodology": _METHODOLOGY,
            "field_dictionary": _FIELD_DICTIONARY,
            "applicable_kpis": sorted(name for name, need in k.KPI_KINDS.items() if need == kind),
        }
        if kpi not in k.KPI_KINDS:
            return self._envelope(instrument, base, sources, status="input_error",
                                  reason=f"kpi must be one of {', '.join(sorted(k.KPI_KINDS))}.")
        needed = k.KPI_KINDS[kpi]
        label = k.KPI_LABELS[kpi]
        if kind is None:
            reason = (
                f"The sector could not be determined for {symbol or 'this issuer'}"
                + (f" ({provider_reason})" if provider_reason else "")
                + ". Pass sector or industry to classify it, so no KPI is guessed."
            )
            return self._envelope(instrument, {**base, "label": label}, sources, status="sector_unknown",
                                  reason=reason, warnings=[reason])
        if kind != needed:
            reason = (
                f"{label} applies to {k.KIND_LABELS[needed]} issuers; "
                f"{symbol or 'this issuer'} is classified as {k.KIND_LABELS.get(kind, kind)}."
            )
            return self._envelope(instrument, {**base, "label": label}, sources, status="not_applicable",
                                  reason=reason)

        sources_used: dict[str, str] = {}
        try:
            result = self._compute(kpi, params, raw, sources_used)
        except ValueError as exc:
            return self._envelope(instrument, {**base, "label": label}, sources, status="input_error",
                                  reason=str(exc))
        status = result["status"]
        data = {
            **base,
            "label": label,
            "status": status,
            "value": result["value"],
            "unit": result["unit"],
            "reason": result["reason"],
            "formula": result["formula"],
            "inputs": result["inputs"],
            "missing": result["missing"],
            "input_sources": sources_used,
        }
        if "yfinance" in sources_used.values() and "yfinance" not in sources:
            sources.append("yfinance")
        if "user" in sources_used.values():
            sources.append("user_input")
        warnings = [result["reason"]] if result["reason"] and status != "ok" else []
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=data,
            sources=sources,
            warnings=warnings,
            metadata={"kpi": kpi, "sector_kind": kind,
                      "data_mode": "delayed_reference" if "yfinance" in sources_used.values() else "modeled"},
        )

    def _compute(self, kpi: str, params: dict[str, Any], raw: dict[str, Any], used: dict[str, str]) -> dict[str, Any]:
        def take(name: str, source_key: str | None = None) -> Any:
            value, origin = _pick(params, name, raw, source_key)
            if origin != "missing":
                used[name] = origin
            return value

        def user(name: str) -> Any:
            value = params.get(name)
            if value not in (None, ""):
                used[name] = "user"
                return value
            return None

        if kpi == "p_tbv":
            return k.p_tbv(price=take("price", "currentPrice"), book_equity=user("book_equity"),
                           intangibles=user("intangibles"), shares=take("shares_outstanding", "sharesOutstanding"))
        if kpi == "insurer_pb":
            return k.insurer_pb(price=take("price", "currentPrice"), book_equity=user("book_equity"),
                                shares=take("shares_outstanding", "sharesOutstanding"))
        if kpi == "efficiency_ratio":
            return k.efficiency_ratio(non_interest_expense=user("non_interest_expense"),
                                      revenue=user("revenue"))
        if kpi == "rule_of_40":
            growth = take("revenue_growth", "revenueGrowth")
            margin = take("margin", "ebitdaMargins")
            return k.rule_of_40(revenue_growth=growth, margin=margin)
        if kpi == "ltv_cac":
            return k.ltv_cac(arr=user("arr"), customers=user("customers"),
                             churn=user("annual_churn"), gross_margin=user("gross_margin"),
                             sm_spend=user("sm_spend"), new_customers=user("new_customers"))
        # biotech_pipeline
        assets = _assets(params.get("assets"))
        shares = take("shares_outstanding", "sharesOutstanding")
        return k.biotech_pipeline(assets=assets, shares=shares)

    async def _refdata(self, instrument: Instrument) -> tuple[dict[str, Any], str | None]:
        if not self.deps.yfinance:
            return {}, "the yfinance reference adapter is not configured"
        try:
            from showme.engine.core.base_data_source import DataKind, DataRequest

            rd = await self.deps.yfinance.fetch(DataRequest(kind=DataKind.REFDATA, instrument=instrument))
            raw = (rd.extras or {}).get("raw", {}) if hasattr(rd, "extras") else {}
        except Exception as exc:  # provider outage is reported as the reason, not hidden
            return {}, f"yfinance: {str(exc) or type(exc).__name__}"
        if not isinstance(raw, dict) or not raw or raw.get("info_error"):
            return {}, "yfinance returned no reference data"
        return raw, None

    def _envelope(
        self,
        instrument: Instrument | None,
        base: dict[str, Any],
        sources: list[str],
        *,
        status: str,
        reason: str,
        warnings: list[str] | None = None,
    ) -> FunctionResult:
        data = {**base, "status": status, "value": None, "unit": None, "reason": reason,
                "inputs": {}, "missing": [], "input_sources": {}, "formula": None}
        return FunctionResult(code=self.code, instrument=instrument, data=data, sources=list(sources),
                              warnings=warnings or [reason])


__all__ = ["SectorKPIFunction"]
