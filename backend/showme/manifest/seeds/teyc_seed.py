"""TEYC - Trading Economics country indicators and yield curve (API key required)."""
from __future__ import annotations

from ..enums import (
    Category,
    ControlKind,
    DataMode,
)
from ..registry import manifest
from ..spec import (
    CachingPolicy,
    FieldDef,
    FunctionManifest,
    InputSpec,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
)


@manifest()
def teyc() -> FunctionManifest:
    return FunctionManifest(
        code="TEYC",
        name="Trading Economics Country Data",
        category=Category.MACRO,
        intent=(
            "Trading Economics for one country: the latest and previous value of its macro indicators, "
            "each row naming the Trading Economics country and indicator, and the government bond yield "
            "curve by tenor with the latest and previous close. Needs a Trading Economics API key; without "
            "one the pane names the variable to set."
        ),
        asset_classes=[],
        inputs=[
            InputSpec(
                name="dataset",
                label="Dataset",
                control=ControlKind.SELECT,
                required=False,
                description="country: indicator table for one country. yield_curve: government bond curve by tenor.",
                options=["country", "yield_curve"],
            ),
            InputSpec(
                name="country",
                label="Country",
                control=ControlKind.TEXT,
                required=False,
                description="Trading Economics country name, for example united states or germany. Required for the yield curve.",
            ),
            InputSpec(
                name="indicator",
                label="Indicators",
                control=ControlKind.TEXT,
                required=False,
                description="Comma-separated Trading Economics indicator names for the country dataset. Default: GDP growth, inflation, interest rate, unemployment.",
            ),
        ],
        defaults={"dataset": "country"},
        provider_chain=ProviderChain(
            primary="tradingeconomics",
            fallbacks=[],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.CACHED_SNAPSHOT,
                DataMode.PROVIDER_UNAVAILABLE,
                DataMode.NOT_CONFIGURED,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=3600, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=["status", "source", "as_of"],
            rows=True,
            series=False,
            cards=False,
            warnings=True,
            next_actions=True,
        ),
        methodology=(
            "TEYC reads Trading Economics with the account key from TRADINGECONOMICS_API_KEY (environment or OS vault). "
            "Country rows give the latest and previous non-null value of each indicator and their difference. Curve points "
            "come from the government bond list: tenor parsed from the bond name, latest is TE Last, previous is TE Previous. "
            "A missing value is null. Without the key the answer is not_configured and nothing is fetched."
        ),
        field_dict={
            "rows[].latest": FieldDef(description="Latest non-null TE value.", source="tradingeconomics"),
            "rows[].previous": FieldDef(description="The non-null value before the latest.", source="tradingeconomics"),
            "rows[].change": FieldDef(description="latest minus previous; null when either is missing.", source="computed"),
            "curve[].latest": FieldDef(description="Latest yield for the tenor, percent.", source="tradingeconomics"),
            "curve[].previous": FieldDef(description="Previous close yield for the tenor, percent.", source="tradingeconomics"),
            "as_of": FieldDef(unit="iso8601", description="Latest date across the rows shown.", source="handler"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="teyc_key_unset_is_not_configured",
                description="Without TRADINGECONOMICS_API_KEY the answer is not_configured and names the variable.",
                inputs={"dataset": "country", "country": "united states"},
                assertions=["status_not_configured", "no_rows"],
            ),
            SemanticTest(
                name="teyc_curve_requires_country",
                description="The yield curve without a country is an input error, not a fetch.",
                inputs={"dataset": "yield_curve"},
                assertions=["status_input_error"],
            ),
        ],
    )


__all__ = ["teyc"]
