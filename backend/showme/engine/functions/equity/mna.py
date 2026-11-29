"""MNA — M&A Toolkit.

One handler, several analyses selected by ``analysis``:

  lbo, accretion, exchange_ratio, synergies, premium, football_field,
  monte_carlo, deal_scan

Deal terms come from the user in ``payload`` (a JSON object or a dict). Nothing
is defaulted silently: a missing rate, fee or tax input returns
``status="input_error"`` naming the field. ``deal_scan`` reuses the SEC EDGAR
full-text adapter (``deps.sec_efts``) and never infers a value the filing
snippet does not state.
"""

from __future__ import annotations

import asyncio
import json
import re
from datetime import datetime, timezone
from typing import Any

from showme.analytical import mna as m
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.equity.dcf import dcf_reverse_bounds
from showme.engine.functions.equity.fts import _normalise_hits

ANALYSES = ("lbo", "accretion", "exchange_ratio", "synergies", "premium",
            "football_field", "monte_carlo", "regression", "deal_scan")

DEFAULT_SCAN_FORMS = ["8-K", "S-4", "DEFM14A"]
DEFAULT_SCAN_QUERY = '"merger agreement"'

_ITEM_RE = re.compile(r"Item\s+(1\.01|2\.01)", re.IGNORECASE)
_MERGER_RE = re.compile(r"merger|acquisition|definitive agreement|business combination", re.IGNORECASE)

_METHODOLOGY = (
    "MNA computes deal analytics from user-entered terms: LBO (sources and uses, tranches, "
    "cash sweep, IRR/MOIC), accretion/dilution with breakeven synergies, exchange ratios and "
    "collars, synergy NPV, offer premium against reference prices, a football-field range "
    "summary and a seeded Monte Carlo simulation. Deal scanning reads SEC EDGAR full-text "
    "search hits; fields not stated in the hit snippet are returned as null."
)


def _payload(params: dict[str, Any]) -> dict[str, Any]:
    raw = params.get("payload")
    if raw in (None, ""):
        return {}
    if isinstance(raw, dict):
        return raw
    try:
        parsed = json.loads(str(raw))
    except json.JSONDecodeError as exc:
        raise m.InputError(f"'payload' is not valid JSON: {exc.msg}.") from None
    if not isinstance(parsed, dict):
        raise m.InputError("'payload' must be a JSON object.")
    return parsed


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _deal_row(hit: dict[str, Any]) -> dict[str, Any]:
    snippet = str(hit.get("snippet") or "")
    items = sorted({f"Item {g}" for g in _ITEM_RE.findall(snippet)})
    return {
        "company": hit.get("company"),
        "symbol": hit.get("symbol"),
        "form": hit.get("form"),
        "filing_date": hit.get("filing_date"),
        "url": hit.get("url"),
        "accession": hit.get("accession"),
        "snippet": snippet or None,
        "items_in_snippet": items,
        "merger_language_in_snippet": bool(_MERGER_RE.search(snippet)),
        # Terms are read from the filing body, which this scan does not open.
        # They are reported as null with an explicit status instead of a guess.
        "target": None,
        "acquirer": None,
        "deal_value": None,
        "offer_premium": None,
        "field_status": "not_in_snippet",
    }


def _reverse_bounds_block(raw: Any) -> dict[str, Any] | None:
    """Football-field reverse-DCF bound, valued through the DCF path.

    ``raw`` is ``{fcfe, years, terminal_growth, discount_rate, shares_outstanding, fade?}``
    (the DCFS assumptions). A missing or unusable block becomes a gap with its reason.
    """
    if raw is None:
        return None
    if not isinstance(raw, dict):
        return {"reason": "'reverse_dcf' must be an object with fcfe, years, terminal_growth, discount_rate and shares_outstanding."}
    try:
        fcfe = m.num(raw, "fcfe")
        years = int(m.num(raw, "years", lo=1, hi=15))
        g_term = m.num(raw, "terminal_growth", lo=-0.5, hi=1.0)
        wacc = m.num(raw, "discount_rate", lo=0.0, hi=1.0)
        shares = m.num(raw, "shares_outstanding", lo=0.0, allow_zero=False)
    except m.InputError as exc:
        return {"reason": f"reverse DCF input: {exc}"}
    if fcfe <= 0:
        return {"reason": "the starting FCFE is not positive, so the reverse DCF bound is not defined."}
    if wacc <= g_term:
        return {"reason": "the discount rate must exceed terminal growth for the reverse DCF bound."}
    bounds = dcf_reverse_bounds(fcfe=fcfe, years=years, g_terminal=g_term, wacc=wacc,
                                shares=shares, fade=bool(raw.get("fade")))
    return {"low_value": bounds["low_value"], "high_value": bounds["high_value"]}


def _lbo_range_block(raw: Any) -> dict[str, Any] | None:
    """Football-field LBO band: per-share price for the target sponsor IRRs on the LBO inputs."""
    if raw is None:
        return None
    if not isinstance(raw, dict):
        return {"status": "insufficient_input", "reason": "'lbo' must be an object with payload, shares_outstanding, existing_net_debt and the target IRRs."}
    try:
        payload = raw.get("payload")
        if not isinstance(payload, dict):
            raise m.InputError("'lbo.payload' must be the LBO deal terms object.")
        shares = m.num(raw, "shares_outstanding", lo=0.0, allow_zero=False)
        net_debt = m.num(raw, "existing_net_debt")
        irr_low = m.num(raw, "target_irr_low", lo=0.0, hi=5.0, allow_zero=False)
        irr_high = m.num(raw, "target_irr_high", lo=0.0, hi=5.0, allow_zero=False)
        return m.lbo_price_range(payload, shares=shares, net_debt=net_debt,
                                 irr_low=irr_low, irr_high=irr_high)
    except m.InputError as exc:
        return {"status": "insufficient_input", "reason": f"LBO range: {exc}"}


@FunctionRegistry.register
class MNAFunction(BaseFunction):
    code = "MNA"
    name = "M&A Toolkit"
    asset_classes = (AssetClass.EQUITY,)
    category = "equity"
    description = (
        "M&A toolkit: LBO returns with debt schedule, accretion/dilution, exchange ratio and collars, "
        "synergy NPV, offer premium, football field, seeded Monte Carlo and SEC merger-filing scan."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        analysis = str(params.get("analysis") or "lbo").strip().lower()
        if analysis not in ANALYSES:
            return self._error(analysis, instrument, f"analysis must be one of {', '.join(ANALYSES)}.")
        try:
            if analysis == "deal_scan":
                return await self._deal_scan(instrument, params)
            payload = _payload(params)
            result = self._dispatch(analysis, payload)
        except m.InputError as exc:
            return self._error(analysis, instrument, str(exc))
        except (ValueError, TypeError, ZeroDivisionError, KeyError) as exc:
            # Malformed values that slip past a typed check are reported as input errors,
            # never as a server failure with no reason.
            return self._error(analysis, instrument, f"invalid input: {exc or type(exc).__name__}")
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={
                "status": "ok",
                "analysis": analysis,
                "result": result,
                "as_of": _now(),
                "methodology": _METHODOLOGY,
                "field_dictionary": _FIELD_DICTIONARY,
            },
            sources=["user_input"],
            metadata={"analysis": analysis, "data_mode": "modeled", "input_source": "user_input"},
        )

    def _dispatch(self, analysis: str, p: dict[str, Any]) -> dict[str, Any]:
        if analysis == "lbo":
            entry = m.num(p, "entry_multiple", lo=0.0, allow_zero=False)
            exit_x = m.num(p, "exit_multiple", lo=0.0, allow_zero=False)
            base = m.lbo(p)
            grid_steps = (-1.0, -0.5, 0.0, 0.5, 1.0)
            sens = m.lbo_sensitivity(
                p,
                [round(entry + d, 2) for d in grid_steps],
                [round(exit_x + d, 2) for d in grid_steps],
            )
            return {**base, "sensitivity": sens,
                    "sensitivity_basis": "entry and exit multiples at +/-1.0x in 0.5x steps around the inputs"}
        if analysis == "accretion":
            base = m.accretion_dilution(p)
            years = int(m.num(p, "projection_years", lo=0, hi=10)) if p.get("projection_years") not in (None, "") else 0
            proj = m.accretion_projection(p, years) if years else []
            return {**base, "projection": proj}
        if analysis == "exchange_ratio":
            out: dict[str, Any] = {"exchange": m.exchange_ratio(p)}
            ratio = out["exchange"]["exchange_ratio_at_reference"]
            if p.get("acquirer_shares") not in (None, "") and p.get("target_shares") not in (None, ""):
                out["ownership"] = m.ownership_split(p, ratio)
            if p.get("acquirer_revenue") not in (None, "") or p.get("acquirer_equity_value") not in (None, ""):
                out["contribution"] = m.contribution(p)
            if p.get("contingent") not in (None, ""):
                out["contingent"] = m.contingent_value(p.get("contingent"))
            return out
        if analysis == "synergies":
            return m.synergies(p)
        if analysis == "premium":
            out = {"premium": m.offer_premium(p)}
            if p.get("process") not in (None, ""):
                out["process"] = m.process_scorecard(p)
            return out
        if analysis == "football_field":
            return m.football_field(
                p,
                reverse_bounds=_reverse_bounds_block(p.get("reverse_dcf")),
                lbo_range=_lbo_range_block(p.get("lbo")),
            )
        if analysis == "regression":
            return m.deal_regression(p)
        # monte_carlo
        return m.monte_carlo_valuation(p)

    async def _deal_scan(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        payload = _payload(params)
        query = str(params.get("query") or payload.get("query") or DEFAULT_SCAN_QUERY).strip()
        forms_raw = params.get("forms") or payload.get("forms") or DEFAULT_SCAN_FORMS
        forms = [str(f).strip() for f in (forms_raw if isinstance(forms_raw, list) else str(forms_raw).split(",")) if str(f).strip()]
        date_from = params.get("date_from") or payload.get("date_from") or None
        date_to = params.get("date_to") or payload.get("date_to") or None
        try:
            limit = max(1, min(int(params.get("limit") or payload.get("limit") or 50), 100))
        except (TypeError, ValueError):
            return self._error("deal_scan", instrument, "'limit' must be an integer.")
        sec = getattr(self.deps, "sec_efts", None)
        base = {"analysis": "deal_scan", "query": query, "forms": forms, "date_from": date_from,
                "date_to": date_to, "as_of": _now(), "methodology": _METHODOLOGY}
        if sec is None:
            return FunctionResult(code=self.code, instrument=instrument, sources=["no_live_source"],
                                  data={**base, "status": "provider_unavailable", "rows": [], "total_hits": None,
                                        "reason": "SEC EDGAR full-text adapter (sec_efts) is not configured."},
                                  metadata={"data_mode": "provider_unavailable"})
        try:
            hits = await asyncio.wait_for(
                sec.search(query, forms=forms, start=date_from, end=date_to, limit=limit), timeout=8.0)
        except Exception as exc:  # provider outage is reported, not hidden
            return FunctionResult(code=self.code, instrument=instrument, sources=["no_live_source"],
                                  data={**base, "status": "provider_unavailable", "rows": [], "total_hits": None,
                                        "reason": f"sec_efts raised: {str(exc) or type(exc).__name__}"},
                                  metadata={"data_mode": "provider_unavailable"})
        rows = [_deal_row(h) for h in _normalise_hits(hits, None)][:limit]
        counts: dict[str, int] = {}
        for r in rows:
            counts[str(r["form"])] = counts.get(str(r["form"]), 0) + 1
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={
                **base,
                "status": "ok" if rows else "empty",
                "rows": rows,
                "returned": len(rows),
                "count_by_form": counts,
                "item_1_01_or_2_01_hits": sum(1 for r in rows if r["items_in_snippet"]),
                "premium_median": None,
                "premium_median_status": "not_computed: premiums need filing bodies, which this scan does not open",
            },
            sources=["sec_efts"],
            metadata={"query": query, "forms": forms, "count": len(rows), "live": True,
                      "data_mode": "live_official"},
        )

    def _error(self, analysis: str, instrument: Instrument | None, reason: str) -> FunctionResult:
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={"status": "input_error", "analysis": analysis, "reason": reason, "as_of": _now(),
                  "methodology": _METHODOLOGY},
            sources=["user_input"],
            warnings=[reason],
            metadata={"analysis": analysis, "data_mode": "modeled", "input_source": "user_input"},
        )


_FIELD_DICTIONARY = {
    "irr": "Annualised return on sponsor equity; -1.0 means the equity is wiped out.",
    "moic_x": "Exit equity divided by equity invested at close.",
    "accretion_dilution_pct": "Pro forma EPS divided by standalone EPS, minus one.",
    "breakeven_synergies_pre_tax": "Pre-tax synergies needed for pro forma EPS to equal standalone EPS; 0 when already accretive.",
    "value_per_target_share": "Value received per target share at the given acquirer price.",
    "npv_total": "Probability-adjusted, after-tax synergy NPV including any terminal value.",
    "percentile": "Simulated value per share at that percentile (Monte Carlo simulation, not a forecast).",
    "status": "ok, input_error (names the missing or invalid field), provider_unavailable, or empty.",
}
