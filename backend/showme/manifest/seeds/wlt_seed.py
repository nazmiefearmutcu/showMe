"""WLT - read-only wallet view for a public address: holdings with USD value and activity.

No key and no wallet connection. Ethereum and Base use Blockscout; Solana uses public RPC.
Nothing is signed.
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
def wlt() -> FunctionManifest:
    return FunctionManifest(
        code="WLT",
        name="Wallet",
        category=Category.MISC,
        intent=(
            "Read a public on-chain address: token and native holdings with USD value, portfolio share and "
            "classified transaction activity. Read-only; no keys, no signing."
        ),
        asset_classes=[AssetClass.CRYPTO],
        inputs=[
            InputSpec(
                name="chain",
                label="Chain",
                control=ControlKind.SELECT,
                required=True,
                description="Network the address lives on.",
                options=["ethereum", "base", "solana"],
            ),
            InputSpec(
                name="address",
                label="Address",
                control=ControlKind.TEXT,
                required=True,
                description="Public address (0x... on EVM chains, base58 on Solana).",
            ),
            InputSpec(
                name="section",
                label="View",
                control=ControlKind.SELECT,
                required=False,
                description="holdings or activity.",
                options=["holdings", "activity"],
            ),
        ],
        defaults={"chain": "ethereum", "section": "holdings"},
        provider_chain=ProviderChain(
            primary="blockscout",
            fallbacks=["solana_rpc", "coingecko"],
            acceptable_modes=[DataMode.DELAYED_REFERENCE, DataMode.CACHED_SNAPSHOT, DataMode.NOT_CONFIGURED],
        ),
        caching=CachingPolicy(ttl_seconds=120, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["data_mode", "rows"],
            rows=True,
            series=False,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        methodology=(
            "WLT reads a public address with no key. Holdings: EVM balances from Blockscout with its USD exchange "
            "rate; Solana SOL and SPL balances over public RPC priced by keyless CoinGecko. A holding without an "
            "independent price is unpriced and excluded from the share; it is never valued at zero. Activity: each "
            "transaction is classified from its own legs as SWAP, SEND, RECEIVE or OTHER; Solana classifies only "
            "the newest sampled transactions. No swap prices are inferred."
        ),
        field_dict={
            "rows[].usd_value": FieldDef(unit="USD", description="Balance times USD price; null when unpriced.", source="computed"),
            "rows[].share": FieldDef(unit="ratio", description="Share of the priced total.", source="computed"),
            "rows[].type": FieldDef(description="SWAP, SEND, RECEIVE or OTHER (activity).", source="computed"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="wlt_invalid_address_is_explicit",
                description="An address that fails the chain format returns invalid_input and no rows.",
                inputs={"chain": "ethereum", "address": "not-an-address"},
                assertions=["status_equals_invalid_input", "rows_is_empty_array"],
            ),
            SemanticTest(
                name="wlt_unpriced_is_not_zero",
                description="A holding without a price has usd_value null and is excluded from the share.",
                inputs={"chain": "solana"},
                assertions=["unpriced_usd_value_is_null"],
            ),
        ],
    )


__all__ = ["wlt"]
