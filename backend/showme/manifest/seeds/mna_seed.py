"""MNA — M&A Toolkit.

Deal analytics on user-entered terms (LBO, accretion/dilution, exchange ratio and
collars, synergies, offer premium, football field, seeded Monte Carlo) plus a
scan of SEC EDGAR full-text hits for merger filings. Nothing is defaulted
silently: a missing rate, fee or tax input returns status input_error naming it.
"""
from __future__ import annotations

from ..enums import (
    AssetClass,
    Category,
    ControlKind,
    DataMode,
)
from ..registry import manifest
from ..spec import (
    CachingPolicy,
    CardSchema,
    CardSlot,
    FieldDef,
    FunctionManifest,
    InputSpec,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
)


@manifest()
def mna() -> FunctionManifest:
    return FunctionManifest(
        code="MNA",
        name="M&A Toolkit",
        category=Category.EQUITIES,
        intent=(
            "Model a deal: leveraged buyout returns, accretion or dilution, exchange ratios and collars, "
            "synergy value, offer premium against reference prices, a football-field range and a seeded "
            "Monte Carlo, or scan SEC EDGAR for merger filings. Every term is entered by the user."
        ),
        asset_classes=[AssetClass.EQUITY],
        inputs=[
            InputSpec(
                name="analysis",
                label="Analysis",
                control=ControlKind.SELECT,
                required=True,
                description="Which deal analysis to run.",
                options=["lbo", "accretion", "exchange_ratio", "synergies", "premium",
                         "football_field", "monte_carlo", "regression", "deal_scan"],
            ),
            InputSpec(
                name="payload",
                label="Deal terms (JSON)",
                control=ControlKind.TEXT,
                required=False,
                description="JSON object with the terms for the chosen analysis. Required fields are named in input_error responses.",
            ),
            InputSpec(
                name="query",
                label="Filing query",
                control=ControlKind.TEXT,
                required=False,
                description="deal_scan only: EDGAR full-text query. Defaults to the merger-agreement phrase.",
            ),
            InputSpec(
                name="forms",
                label="Form types",
                control=ControlKind.TEXT,
                required=False,
                description="deal_scan only: comma-separated form types. Defaults to 8-K, S-4, DEFM14A.",
            ),
            InputSpec(
                name="date_from",
                label="From",
                control=ControlKind.DATE_RANGE,
                required=False,
                description="deal_scan only: lower bound for filing date.",
            ),
            InputSpec(
                name="date_to",
                label="To",
                control=ControlKind.DATE_RANGE,
                required=False,
                description="deal_scan only: upper bound for filing date.",
            ),
            InputSpec(
                name="limit",
                label="Max filings",
                control=ControlKind.NUMBER,
                required=False,
                description="deal_scan only: maximum filings returned (1-100).",
            ),
            InputSpec(
                name="fetch_terms",
                label="Read filing text",
                control=ControlKind.BOOLEAN,
                required=False,
                description="deal_scan only: open each matched filing document and extract the terms the text states (target, acquirer, price, premium, consideration, advisors, breakup fee, expected close). Off returns the search hits only.",
            ),
        ],
        defaults={
            "analysis": "lbo",
            "payload": "",
        },
        provider_chain=ProviderChain(
            primary="sec_edgar",
            fallbacks=[],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.MODELED,
                DataMode.PROVIDER_UNAVAILABLE,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=900, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "analysis", "as_of"],
            rows=False,
            series=False,
            cards=True,
            warnings=True,
            next_actions=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="analysis", label="Analysis", kind="badge"),
                CardSlot(key="status", label="Status", kind="mode_pill"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "MNA runs the selected deal analysis on the terms the user enters in payload. LBO uses "
            "opening-balance interest, mandatory amortisation and a cash sweep with revolver draws. "
            "Accretion divides pro forma EPS by standalone EPS and reports breakeven synergies. "
            "Monte Carlo values each draw on the DCF engine's per-share path and is a seeded simulation over user-set distributions, labelled as such. "
            "regression fits OLS of premium or multiple on comparable deal rows and reports insufficient_data below eight complete rows. "
            "deal_scan returns EDGAR full-text hits with the Item 1.01 and 2.01 markers found in each "
            "snippet; terms that the snippet does not state are null, never estimated."
        ),
        field_dict={
            "irr": FieldDef(description="Annualised return on sponsor equity (LBO) or implied IRR.", source="model"),
            "moic_x": FieldDef(description="Exit equity over equity invested.", source="model"),
            "accretion_dilution_pct": FieldDef(description="Pro forma EPS over standalone EPS, minus one.", source="model"),
            "breakeven_synergies_pre_tax": FieldDef(description="Pre-tax synergies needed for EPS neutrality.", source="model"),
            "npv_total": FieldDef(description="Probability-adjusted after-tax synergy NPV.", source="model"),
            "percentile": FieldDef(description="Simulated per-share value at that percentile.", source="simulation"),
            "rows": FieldDef(description="deal_scan filing rows with EDGAR link.", source="provider"),
            "status": FieldDef(description="ok, input_error, provider_unavailable or empty.", source="model"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="mna_lbo_requires_rates",
                description="An LBO tranche without a rate returns input_error naming the rate.",
                inputs={"analysis": "lbo", "payload": "{}"},
                assertions=["status_is_input_error"],
            ),
            SemanticTest(
                name="mna_deal_scan_outage_is_unavailable",
                description="deal_scan without the EDGAR adapter reports provider_unavailable with no rows.",
                inputs={"analysis": "deal_scan"},
                assertions=["status_in_unavailable_or_empty_set", "rows_is_empty_array"],
            ),
        ],
    )


__all__ = ["mna"]
