"""SECTOR — sector-specific valuation KPIs.

Bank price to tangible book and efficiency ratio, insurer price to book, software
Rule of 40 and LTV/CAC, biotech risk-adjusted pipeline value. Each KPI runs only
for its sector; the issuer's sector comes from the provider snapshot or an override.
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
def sector() -> FunctionManifest:
    return FunctionManifest(
        code="SECTOR",
        name="Sector KPIs",
        category=Category.EQUITIES,
        intent=(
            "Value an issuer with the KPIs its sector actually uses: price to tangible book and "
            "efficiency ratio for banks, price to book for insurers, Rule of 40 and LTV/CAC for software, "
            "and risk-adjusted pipeline value for biotech. Inputs are the user's, with price and share "
            "count sourced from the provider snapshot when left blank."
        ),
        asset_classes=[AssetClass.EQUITY],
        inputs=[
            InputSpec(
                name="kpi",
                label="KPI",
                control=ControlKind.SELECT,
                required=True,
                description="Which sector KPI to compute.",
                options=["p_tbv", "efficiency_ratio", "insurer_pb", "rule_of_40", "ltv_cac", "biotech_pipeline"],
            ),
            InputSpec(
                name="sector",
                label="Sector override",
                control=ControlKind.TEXT,
                required=False,
                description="Optional sector name when the provider does not classify the issuer.",
            ),
            InputSpec(
                name="industry",
                label="Industry override",
                control=ControlKind.TEXT,
                required=False,
                description="Optional industry name, for example Banks - Regional or Software - Application.",
            ),
            InputSpec(
                name="price",
                label="Share price",
                control=ControlKind.NUMBER,
                required=False,
                description="Per-share price; blank uses the provider quote.",
            ),
            InputSpec(
                name="shares_outstanding",
                label="Shares outstanding",
                control=ControlKind.NUMBER,
                required=False,
                description="Share count; blank uses the provider snapshot.",
            ),
            InputSpec(
                name="book_equity",
                label="Book equity",
                control=ControlKind.NUMBER,
                required=False,
                description="Total shareholders' equity in full currency units.",
            ),
            InputSpec(
                name="intangibles",
                label="Intangible assets",
                control=ControlKind.NUMBER,
                required=False,
                description="Goodwill and intangibles in full currency units (deducted for tangible book).",
            ),
            InputSpec(
                name="non_interest_expense",
                label="Non-interest expense",
                control=ControlKind.NUMBER,
                required=False,
                description="Bank non-interest expense in full currency units.",
            ),
            InputSpec(
                name="revenue",
                label="Revenue (bank)",
                control=ControlKind.NUMBER,
                required=False,
                description="Bank revenue: net interest income plus non-interest income.",
            ),
            InputSpec(
                name="revenue_growth",
                label="Revenue growth",
                control=ControlKind.NUMBER,
                required=False,
                description="Revenue growth as a decimal fraction; blank uses the provider snapshot.",
            ),
            InputSpec(
                name="margin",
                label="Profit margin",
                control=ControlKind.NUMBER,
                required=False,
                description="EBITDA or FCF margin as a decimal fraction; blank uses the provider EBITDA margin.",
            ),
            InputSpec(
                name="arr",
                label="ARR",
                control=ControlKind.NUMBER,
                required=False,
                description="Annual recurring revenue (same currency unit as S&M spend).",
            ),
            InputSpec(
                name="customers",
                label="Customers",
                control=ControlKind.NUMBER,
                required=False,
                description="Customer count at period end.",
            ),
            InputSpec(
                name="annual_churn",
                label="Annual churn",
                control=ControlKind.NUMBER,
                required=False,
                description="Annual customer churn as a decimal fraction.",
            ),
            InputSpec(
                name="gross_margin",
                label="Gross margin",
                control=ControlKind.NUMBER,
                required=False,
                description="Gross margin as a decimal fraction.",
            ),
            InputSpec(
                name="sm_spend",
                label="Sales and marketing spend",
                control=ControlKind.NUMBER,
                required=False,
                description="Sales and marketing expense for the period.",
            ),
            InputSpec(
                name="new_customers",
                label="New customers",
                control=ControlKind.NUMBER,
                required=False,
                description="Customers acquired in the same period as the S&M spend.",
            ),
            InputSpec(
                name="assets",
                label="Pipeline assets (JSON)",
                control=ControlKind.TEXT,
                required=False,
                description="JSON list of {name, risk_adjusted_npv} for each pipeline asset, in full currency units.",
            ),
        ],
        defaults={"kpi": "p_tbv"},
        provider_chain=ProviderChain(
            primary="yfinance",
            fallbacks=[],
            acceptable_modes=[
                DataMode.DELAYED_REFERENCE,
                DataMode.MODELED,
                DataMode.PROVIDER_UNAVAILABLE,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=900, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "kpi", "sector", "as_of"],
            rows=False,
            series=False,
            cards=True,
            warnings=True,
            next_actions=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="label", label="KPI", kind="badge"),
                CardSlot(key="value", label="Value", kind="big_number"),
                CardSlot(key="status", label="Status", kind="mode_pill"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "SECTOR computes one KPI per call. Sector comes from the yfinance snapshot or an override; "
            "a KPI outside its sector returns not_applicable and an undetermined sector returns sector_unknown. "
            "Price, share count, revenue growth and margin are sourced only when the user leaves them blank, "
            "and every input's source is reported. A missing input is named, never set to zero."
        ),
        field_dict={
            "value": FieldDef(description="KPI value: x for multiples, a fraction for ratios, currency for pipeline value.", source="computed"),
            "status": FieldDef(description="ok, not_meaningful, insufficient_input, not_applicable, sector_unknown or input_error.", source="computed"),
            "sector": FieldDef(description="Sector, industry, kind and classification source.", source="provider"),
            "input_sources": FieldDef(description="Per input: user or yfinance.", source="computed"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="sector_pb_not_applicable_outside_insurance",
                description="Insurer P/B on a non-insurer returns not_applicable naming the sector.",
                inputs={"kpi": "insurer_pb", "symbol": "AAPL"},
                assertions=["status_in_ok_set"],
            ),
        ],
    )


__all__ = ["sector"]
