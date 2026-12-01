"""ALTV — Alternatives Analyser.

Startup valuation (VC method, Berkus, scorecard, First Chicago, risk-factor
summation), private-fund LP returns (IRR, TVPI, DPI, RVPI), hedge-fund net of
fees and real-estate cash flows. All inputs are user-entered; a missing input is
named in an input_error response rather than defaulted.
"""
from __future__ import annotations

from ..enums import (
    AssetClass,
    Category,
    ControlKind,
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
def altv() -> FunctionManifest:
    return FunctionManifest(
        code="ALTV",
        name="Alternatives Analyser",
        category=Category.PORTFOLIO,
        intent=(
            "Value and measure alternative investments from user-entered inputs: startup valuation with a "
            "consensus range, private-fund IRR and multiples from LP cash flows, hedge-fund returns gross and "
            "net of fees, real-estate NOI, cap rate, DCF and cash-on-cash, annuity payout and fee drag, TIPS and "
            "I-bond real yield, covered-call yields, convertible and preferred valuation, futures basis by "
            "contract month and digital-asset supply inflation."
        ),
        asset_classes=[AssetClass.FUND],
        inputs=[
            InputSpec(
                name="analysis",
                label="Analysis",
                control=ControlKind.SELECT,
                required=True,
                description="Which alternatives analysis to run.",
                options=["startup", "private_funds", "hedge_fund", "real_estate", "annuity",
                         "tips_ibond", "covered_call", "convertible", "preferred",
                         "commodity_basis", "digital_asset"],
            ),
            InputSpec(
                name="payload",
                label="Inputs (JSON)",
                control=ControlKind.TEXT,
                required=False,
                description=(
                    "JSON object with the inputs for the chosen analysis. Missing fields are named in "
                    "input_error responses. Market analysers (tips_ibond, commodity_basis, digital_asset, "
                    "and covered_call with an underlier) fetch keyless live data and report a missing "
                    "source as provider_unavailable."
                ),
            ),
        ],
        defaults={
            "analysis": "startup",
            "payload": "",
        },
        provider_chain=ProviderChain(
            primary="internal",
            fallbacks=[],
            acceptable_modes=[],
        ),
        caching=CachingPolicy(ttl_seconds=300, scope="per_input", persist=False),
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
            "ALTV computes alternatives analytics from user-entered inputs only. Startup valuation runs each "
            "method that has its inputs and reports the range of the methods used. Private-fund IRR uses ACT/365 "
            "XIRR on dated contributions and distributions, with NAV as a terminal value. Hedge-fund net returns "
            "accrue a management fee monthly and a performance fee above a high-water mark. Real-estate DCF "
            "discounts NOI and an exit at a user cap rate. No market data is fetched or substituted."
        ),
        field_dict={
            "irr": FieldDef(description="Annualised IRR from dated cash flows, or the model IRR.", source="model"),
            "tvpi_x": FieldDef(description="(Distributions + NAV) over paid-in capital.", source="model"),
            "dpi_x": FieldDef(description="Distributions over paid-in capital.", source="model"),
            "rvpi_x": FieldDef(description="NAV over paid-in capital.", source="model"),
            "consensus_pre_money": FieldDef(description="Low, median and high of the startup methods used.", source="model"),
            "status": FieldDef(description="ok or input_error.", source="model"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="altv_private_funds_rejects_undated_flow",
                description="A cash flow without a date returns input_error, not a guessed date.",
                inputs={"analysis": "private_funds", "payload": "{}"},
                assertions=["status_is_input_error"],
            ),
        ],
    )


__all__ = ["altv"]
