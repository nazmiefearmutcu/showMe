"""SWQ - read-only Solana swap quote preview (Jupiter public quote API). Quote only; nothing is signed."""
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
    FieldDef,
    FunctionManifest,
    InputSpec,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
)


@manifest()
def swq() -> FunctionManifest:
    return FunctionManifest(
        code="SWQ",
        name="Swap Quote",
        category=Category.MISC,
        intent=(
            "Preview a Solana token swap: estimated output, minimum received at the chosen slippage, the "
            "aggregator's price impact and the route legs. Read-only quote; never signs or submits."
        ),
        asset_classes=[AssetClass.CRYPTO],
        inputs=[
            InputSpec(
                name="from_mint",
                label="You pay (mint)",
                control=ControlKind.TEXT,
                required=True,
                description="Input token mint address (base58).",
            ),
            InputSpec(
                name="to_mint",
                label="You receive (mint)",
                control=ControlKind.TEXT,
                required=True,
                description="Output token mint address (base58).",
            ),
            InputSpec(
                name="amount",
                label="Amount",
                control=ControlKind.NUMBER,
                required=True,
                description="Amount of the input token in whole units.",
                min=0,
                step=0.01,
            ),
            InputSpec(
                name="slippage_bps",
                label="Max slippage",
                control=ControlKind.SELECT,
                required=False,
                description="Maximum slippage tolerance in basis points.",
                options=["10", "50", "100", "300"],
            ),
        ],
        defaults={"slippage_bps": "50"},
        provider_chain=ProviderChain(
            primary="jupiter_lite_api",
            fallbacks=["solana_rpc"],
            acceptable_modes=[DataMode.DELAYED_REFERENCE, DataMode.NOT_CONFIGURED],
        ),
        caching=CachingPolicy(ttl_seconds=15, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["data_mode", "quote"],
            rows=False,
            series=False,
            cards=False,
            warnings=True,
            next_actions=True,
        ),
        methodology=(
            "SWQ calls Jupiter's public lite quote API with the input amount in base units (decimals read from the "
            "mint over public RPC). It reports the estimated output, minimum received at the slippage tolerance, the "
            "aggregator's price impact (as reported) and each route leg. Quotes are indicative and expire; nothing is "
            "signed or submitted."
        ),
        field_dict={
            "quote.out_amount": FieldDef(description="Estimated output in whole output tokens.", source="jupiter_lite_api"),
            "quote.min_received": FieldDef(description="Output after slippage.", source="jupiter_lite_api"),
            "quote.price_impact_pct": FieldDef(unit="%", description="Aggregator-reported price impact.", source="jupiter_lite_api"),
            "quote.price_impact_mid_pct": FieldDef(unit="%", description="Price impact versus the mid rate from USD prices (null when a price is missing).", source="coingecko"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="swq_same_mint_is_invalid",
                description="Identical input and output mints return invalid_input, never a quote.",
                inputs={
                    "from_mint": "So11111111111111111111111111111111111111112",
                    "to_mint": "So11111111111111111111111111111111111111112",
                    "amount": 1,
                },
                assertions=["status_equals_invalid_input", "quote_is_null"],
            ),
        ],
    )


__all__ = ["swq"]
