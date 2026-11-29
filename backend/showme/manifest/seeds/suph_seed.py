"""SUPH - crypto supply history (implied circulating supply, with total and max references).

Keyless CoinGecko data. Implied circulating supply is market cap divided by price,
labelled derived. Burn history is not provided by a free source and is always a gap.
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
    FieldDef,
    FunctionManifest,
    InputSpec,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
)


@manifest()
def suph() -> FunctionManifest:
    return FunctionManifest(
        code="SUPH",
        name="Supply History",
        category=Category.MISC,
        intent=(
            "Implied circulating supply over time for a crypto asset (market cap divided by price), "
            "with the reported total and max supply as reference lines. Burn history is shown as a gap."
        ),
        asset_classes=[AssetClass.CRYPTO],
        inputs=[
            InputSpec(
                name="symbol",
                label="Asset",
                control=ControlKind.TEXT,
                required=True,
                description="Crypto ticker, e.g. BTC, ETH or SOL.",
            ),
            InputSpec(
                name="days",
                label="Window",
                control=ControlKind.SELECT,
                required=False,
                description="History window in days, or max.",
                options=["30", "90", "365", "max"],
            ),
        ],
        defaults={"days": "365"},
        provider_chain=ProviderChain(
            primary="coingecko",
            fallbacks=[],
            acceptable_modes=[DataMode.DELAYED_REFERENCE, DataMode.CACHED_SNAPSHOT, DataMode.NOT_CONFIGURED],
        ),
        caching=CachingPolicy(ttl_seconds=300, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["data_mode", "series"],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        methodology=(
            "SUPH reads CoinGecko keyless market_chart and coin detail. Implied circulating supply = market cap / "
            "price per timestamp (derived; can differ from the reported circulating supply). Total and max supply "
            "are the reported snapshot values, drawn as reference lines only when present. Burned supply is always "
            "null: no free verifiable burn source is wired."
        ),
        field_dict={
            "series[].implied_circulating": FieldDef(description="Market cap / price (derived).", source="computed"),
            "snapshot.total_supply": FieldDef(description="Reported total supply.", source="coingecko"),
            "snapshot.max_supply": FieldDef(description="Reported max supply (null when uncapped).", source="coingecko"),
            "snapshot.burned_supply": FieldDef(description="Always null; no free burn source.", source="none"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="suph_burn_is_never_zero",
                description="Burned supply is null, never a zero, because no free burn source is wired.",
                inputs={"symbol": "BTC"},
                assertions=["burned_supply_is_null"],
            ),
            SemanticTest(
                name="suph_invalid_symbol_is_explicit",
                description="A malformed symbol returns invalid_input and no series.",
                inputs={"symbol": "BTC/USD!!"},
                assertions=["status_equals_invalid_input", "series_is_empty"],
            ),
        ],
    )


__all__ = ["suph"]
