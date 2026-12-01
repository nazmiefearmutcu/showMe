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
import math
import re
from datetime import datetime, timezone
from typing import Any

from showme.analytical import deal_parser as dp
from showme.analytical import deal_store as store_mod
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
    "search hits; the matched filing document is read and its merger terms are extracted only where the text states them (other fields are null). The deal store keeps the scanned deals and medians are computed from it."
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


_INDUSTRY_BASIS = "SIC description of the filing's EDGAR filer (the filer may be the acquirer)"
_SCAN_REGRESSION_BASIS = (
    "OLS of stated premium on the stated EV/EBITDA multiple and the filing year, over every deal in the "
    "local deal store. Each term is read from the filing text (never computed); a deal missing one is excluded and counted."
)
_BODY_CONCURRENCY = 3
_BODY_TIMEOUT_S = 15.0
_SCAN_BUDGET_S = 45.0
_SIC_TIMEOUT_S = 6.0
_SIC_BUDGET_S = 20.0
UNCLASSIFIED = store_mod.UNCLASSIFIED

_SCAN_FIELD_DICTIONARY = {
    "field_status": "parsed (the document states the term), not_stated (the document does not state it), or not_fetched (the document was not read: reader missing, timed out or errored; see fetch_status).",
    "offer_premium": "Premium stated in the filing text as a decimal fraction (0.32 = 32%). Null unless stated; never computed from prices.",
    "fields": "Per-field extraction: value, status, source_url of the document it came from, and a short quote of the stated sentence.",
    "premium_median": "Median of stated premiums across all deals in the local deal store (not just this scan).",
    "industry_medians": "Deals grouped by filer SIC description, with premium median and consideration mix.",
    "consideration_mix": "Count of stored deals by consideration type: cash, stock, mixed, or not_stated.",
}


def _apply_terms(row: dict[str, Any]) -> None:
    """Copy parsed terms onto the row's headline columns and set its overall field status."""
    fields = row.get("fields")
    row["target"] = _field_value(fields, "target")
    row["acquirer"] = _field_value(fields, "acquirer")
    row["offer_premium"] = _field_value(fields, "premium")
    row["ev_ebitda_multiple"] = _field_value(fields, "ev_multiple")
    row["field_status"] = dp.field_summary(fields) if fields else "not_fetched"


def median_or_none(values: list[float]) -> float | None:
    return store_mod.median(values)


def _deal_row(hit: dict[str, Any]) -> dict[str, Any]:
    snippet = str(hit.get("snippet") or "")
    items = sorted({f"Item {g}" for g in _ITEM_RE.findall(snippet)})
    return {
        "company": hit.get("company"),
        "symbol": hit.get("symbol"),
        "cik": hit.get("cik"),
        "form": hit.get("form"),
        "file_type": hit.get("file_type"),
        "document": hit.get("document"),
        "document_url": hit.get("document_url"),
        "filing_date": hit.get("filing_date"),
        "url": hit.get("url"),
        "accession": hit.get("accession"),
        "snippet": snippet or None,
        "items_in_snippet": items,
        "merger_language_in_snippet": bool(_MERGER_RE.search(snippet)),
        # Terms are read from the matched filing document (see _read_terms). Until a
        # document is read they are null; a term the text does not state stays null.
        "target": None,
        "acquirer": None,
        "deal_value": None,
        "offer_premium": None,
        "fields": None,
        "fetch_status": "not_requested",
        "industry": None,
        "field_status": "not_fetched",
    }


def _field_value(fields: dict[str, Any] | None, name: str) -> Any:
    field = (fields or {}).get(name) or {}
    return field.get("value") if field.get("status") == "parsed" else None


def _truthy(value: Any, default: bool) -> bool:
    if value is None or value == "":
        return default
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in ("1", "true", "yes", "on")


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


def _lbo_range_block(raw: Any, reverse_raw: Any = None) -> dict[str, Any] | None:
    """Football-field LBO band: per-share price for the target sponsor IRRs on the LBO inputs.

    The band needs the user's deal terms (``payload``). When the front end sends a
    ``reason`` instead of a payload (the LBO tab still holds placeholder terms), the
    band is a gap that names that reason. Shares and existing net debt fall back to
    the reverse-DCF inputs when the user left them blank: DCFS shares are a raw count
    and the provider net debt is in reporting currency, both converted to millions.
    """
    if raw is None:
        return None
    if not isinstance(raw, dict):
        return {"status": "insufficient_input", "reason": "'lbo' must be an object with payload, shares_outstanding, existing_net_debt and the target IRRs."}
    payload = raw.get("payload")
    if not isinstance(payload, dict):
        given = str(raw.get("reason") or "").strip()
        return {"status": "insufficient_input",
                "reason": f"LBO range: {given or 'enter the LBO deal terms on the LBO tab.'}"}
    fallback = _lbo_fallbacks(reverse_raw)
    merged = dict(raw)
    sources: dict[str, str] = {"shares_outstanding": "user input", "existing_net_debt": "user input"}
    if merged.get("shares_outstanding") in (None, "") and "shares_outstanding" in fallback:
        merged["shares_outstanding"] = fallback["shares_outstanding"]
        sources["shares_outstanding"] = "reverse DCF share count (DCFS raw count, in millions)"
    if merged.get("existing_net_debt") in (None, "") and "existing_net_debt" in fallback:
        merged["existing_net_debt"] = fallback["existing_net_debt"]
        sources["existing_net_debt"] = "provider total debt less total cash (DCFS, in millions)"
    try:
        shares = m.num(merged, "shares_outstanding", lo=0.0, allow_zero=False)
        net_debt = m.num(merged, "existing_net_debt")
        irr_low = m.num(raw, "target_irr_low", lo=0.0, hi=5.0, allow_zero=False)
        irr_high = m.num(raw, "target_irr_high", lo=0.0, hi=5.0, allow_zero=False)
        out = m.lbo_price_range(payload, shares=shares, net_debt=net_debt,
                                irr_low=irr_low, irr_high=irr_high)
    except m.InputError as exc:
        return {"status": "insufficient_input", "reason": f"LBO range: {exc}"}
    return {**out, "inputs": {"shares_outstanding_m": shares, "existing_net_debt_m": net_debt,
                              "sources": sources}}


def _lbo_fallbacks(reverse_raw: Any) -> dict[str, float]:
    """Shares (millions) and net debt (millions) that the reverse-DCF inputs supply, when finite."""
    if not isinstance(reverse_raw, dict):
        return {}
    out: dict[str, float] = {}
    shares = reverse_raw.get("shares_outstanding")
    if isinstance(shares, (int, float)) and not isinstance(shares, bool) and shares > 0:
        out["shares_outstanding"] = float(shares) / 1e6
    net_debt = reverse_raw.get("net_debt")
    if isinstance(net_debt, (int, float)) and not isinstance(net_debt, bool) and math.isfinite(net_debt):
        out["existing_net_debt"] = float(net_debt)
    return out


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
                lbo_range=_lbo_range_block(p.get("lbo"), p.get("reverse_dcf")),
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
        fetch_terms = _truthy(params.get("fetch_terms", payload.get("fetch_terms")), True)
        try:
            limit = max(1, min(int(params.get("limit") or payload.get("limit") or 50), 100))
        except (TypeError, ValueError):
            return self._error("deal_scan", instrument, "'limit' must be an integer.")
        sec = getattr(self.deps, "sec_efts", None)
        base = {"analysis": "deal_scan", "query": query, "forms": forms, "date_from": date_from,
                "date_to": date_to, "as_of": _now(), "methodology": _METHODOLOGY,
                "field_dictionary": _SCAN_FIELD_DICTIONARY}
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
        raw_hits = [h for h in (hits or []) if isinstance(h, dict)][:limit]
        rows: list[dict[str, Any]] = []
        for hit in raw_hits:
            normal = _normalise_hits([hit], None)
            if not normal:
                continue
            merged = {**normal[0], "document": hit.get("document"), "document_url": hit.get("document_url"),
                      "file_type": hit.get("file_type")}
            rows.append(_deal_row(merged))
        await self._read_terms(rows, fetch_terms)
        industries = await self._industries(rows)
        for row in rows:
            row["industry"] = industries.get(str(row.get("cik") or ""), (UNCLASSIFIED, "no CIK on the hit"))[0]
            _apply_terms(row)

        store_block, premium_summary = self._update_store(rows, as_of=base["as_of"])
        regression = m.deal_regression({"rows": premium_summary["regression_rows"], "target": "premium"})
        scan_premiums = [r["offer_premium"] for r in rows if isinstance(r.get("offer_premium"), (int, float))]
        counts = {"parsed": 0, "not_stated": 0, "not_fetched": 0}
        for r in rows:
            counts[r["field_status"] if r["field_status"] in counts else "not_fetched"] += 1
        counts_by_form: dict[str, int] = {}
        for r in rows:
            counts_by_form[str(r["form"])] = counts_by_form.get(str(r["form"]), 0) + 1
        store_premium = premium_summary["premium"]
        premium_status = (
            f"median of {store_premium['n']} stated premiums in the deal store ({premium_summary['deal_count']} deals)"
            if store_premium["median"] is not None
            else "not_computed: no stored deal states a premium yet"
        )
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={
                **base,
                "status": "ok" if rows else "empty",
                "rows": rows,
                "returned": len(rows),
                "total_hits": getattr(hits, "total", None),
                "count_by_form": counts_by_form,
                "item_1_01_or_2_01_hits": sum(1 for r in rows if r["items_in_snippet"]),
                "terms": {
                    "fetch_requested": fetch_terms,
                    "parsed_rows": counts["parsed"],
                    "not_stated_rows": counts["not_stated"],
                    "not_fetched_rows": counts["not_fetched"],
                    "scan_premium_median": median_or_none(scan_premiums),
                },
                "premium_median": store_premium["median"],
                "premium_median_status": premium_status,
                "premium_basis": "premium stated in filing text, across the deal store",
                "consideration_mix": premium_summary["consideration_mix"],
                "industry_medians": premium_summary["by_industry"],
                "regression": regression,
                "regression_basis": _SCAN_REGRESSION_BASIS,
                "store": store_block,
                "industry_basis": _INDUSTRY_BASIS,
            },
            sources=["sec_efts", "sec_filing_bodies"] if fetch_terms else ["sec_efts"],
            metadata={"query": query, "forms": forms, "count": len(rows), "live": True,
                      "data_mode": "live_official"},
        )

    async def _read_terms(self, rows: list[dict[str, Any]], enabled: bool) -> None:
        """Read each matched document and extract its terms. Failures stay on the row."""
        if not enabled:
            for row in rows:
                row["fetch_status"] = "not_requested"
            return
        bodies = getattr(self.deps, "sec_filing_bodies", None)
        if bodies is None:
            for row in rows:
                row["fetch_status"] = "not_fetched: the SEC filing-body reader is not configured"
            return
        sem = asyncio.Semaphore(_BODY_CONCURRENCY)

        async def one(row: dict[str, Any]) -> None:
            url = row.get("document_url")
            if not url:
                row["fetch_status"] = "not_fetched: EDGAR did not name a document for this hit"
                return
            try:
                async with sem:
                    doc = await asyncio.wait_for(bodies.document(url), timeout=_BODY_TIMEOUT_S)
            except Exception as exc:  # one document failing never fails the scan
                row["fetch_status"] = f"error: {str(exc) or type(exc).__name__}"
                return
            label = str(row.get("file_type") or row.get("form") or "document")
            row["fields"] = dp.parse_deal_document(str(doc.get("text") or ""), url=url, label=label)
            row["fetch_status"] = "truncated" if doc.get("truncated") else "fetched"

        for row in rows:
            row["fetch_status"] = "pending"
        try:
            await asyncio.wait_for(asyncio.gather(*(one(r) for r in rows)), timeout=_SCAN_BUDGET_S)
        except asyncio.TimeoutError:
            pass
        for row in rows:
            if row["fetch_status"] == "pending":
                row["fetch_status"] = "not_fetched: scan time budget used up before this document"

    async def _industries(self, rows: list[dict[str, Any]]) -> dict[str, tuple[str, str]]:
        """SIC description of each filer CIK that produced parsed terms. Unknown stays unclassified."""
        sec = getattr(self.deps, "sec_edgar", None)
        ciks = sorted({str(r.get("cik")) for r in rows if r.get("fields") and r.get("cik")})
        if sec is None:
            return {cik: (store_mod.UNCLASSIFIED, "EDGAR submissions adapter is not configured") for cik in ciks}
        out: dict[str, tuple[str, str]] = {}
        sem = asyncio.Semaphore(_BODY_CONCURRENCY)

        async def one(cik: str) -> None:
            try:
                async with sem:
                    body = await asyncio.wait_for(sec.submissions(cik), timeout=_SIC_TIMEOUT_S)
                desc = str((body or {}).get("sicDescription") or "").strip()
                out[cik] = (desc or store_mod.UNCLASSIFIED, _INDUSTRY_BASIS if desc else "EDGAR gave no SIC code")
            except Exception as exc:
                out[cik] = (store_mod.UNCLASSIFIED, f"EDGAR submissions did not answer: {str(exc) or type(exc).__name__}")

        # Filer lookups run in parallel under one budget, so a slow EDGAR cannot stall the scan.
        try:
            await asyncio.wait_for(asyncio.gather(*(one(c) for c in ciks)), timeout=_SIC_BUDGET_S)
        except asyncio.TimeoutError:
            pass
        for cik in ciks:
            out.setdefault(cik, (store_mod.UNCLASSIFIED, "EDGAR submissions did not answer within the scan budget"))
        return out

    def _update_store(self, rows: list[dict[str, Any]], *, as_of: str) -> tuple[dict[str, Any], dict[str, Any]]:
        """Write scanned deals to the local store and return its block and summary."""
        path = store_mod.store_path()
        store = store_mod.load_store(path)
        block: dict[str, Any] = {"path": "state/mna/deal_store.json", "updated": None}
        if store.get("load_error"):
            # A file that could not be read is never overwritten: the scan reports the problem instead.
            block["load_error"] = store["load_error"]
            block["write_skipped"] = "the existing deal store was left unchanged"
            summary = store_mod.summarise(store.get("deals", {}).values())
            block["deal_count"] = summary["deal_count"]
            return block, summary
        changed = False
        for row in rows:
            if not row.get("fields"):
                continue
            target = _field_value(row["fields"], "target")
            if not (target or row.get("accession")):
                continue  # nothing to key the deal on; never merge unrelated documents
            industry, basis = row.get("industry") or store_mod.UNCLASSIFIED, _INDUSTRY_BASIS
            store_mod.upsert_deal(
                store,
                target=target,
                accession=row.get("accession"),
                fields=row["fields"],
                filing={"accession": row.get("accession"), "form": row.get("form"),
                        "file_type": row.get("file_type"), "filing_date": row.get("filing_date"),
                        "url": row.get("url"), "document_url": row.get("document_url")},
                industry=industry,
                industry_basis=basis,
                now=as_of,
            )
            changed = True
        if changed:
            try:
                store_mod.save_store(path, store)
                block["updated"] = as_of
            except OSError as exc:
                block["save_error"] = f"deal store could not be written: {str(exc) or type(exc).__name__}"
        summary = store_mod.summarise(store.get("deals", {}).values())
        block["deal_count"] = summary["deal_count"]
        return block, summary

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
