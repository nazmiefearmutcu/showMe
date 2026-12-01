"""PMHL manifest: prediction markets linked to the headlines on screen (Polymarket and Manifold)."""
from __future__ import annotations

from ..enums import AssetClass, Category, ControlKind, DataMode
from ..registry import manifest
from ..spec import (
    CachingPolicy,
    ColumnSpec,
    FunctionManifest,
    InputSpec,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
    TableSchema,
)


@manifest()
def pmhl() -> FunctionManifest:
    return FunctionManifest(
        code="PMHL",
        name="Prediction markets linked to headlines",
        category=Category.NEWS_INTEL,
        intent=(
            "Open Polymarket (real money) and Manifold (play money) binary markets whose questions share distinctive "
            "words with the headlines on screen, with probability history. Market-implied odds, not a forecast of record."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.CRYPTO],
        inputs=[
            InputSpec(name="headlines", label="Headlines", control=ControlKind.TEXT, required=True, description="Headline titles from the visible news list (up to 50)"),
        ],
        defaults={},
        provider_chain=ProviderChain(primary="polymarket", fallbacks=["manifold"], acceptable_modes=[DataMode.DELAYED_REFERENCE, DataMode.CACHED_SNAPSHOT, DataMode.PROVIDER_UNAVAILABLE, DataMode.NOT_CONFIGURED]),
        caching=CachingPolicy(ttl_seconds=300, scope="global", persist=False),
        output_contract=OutputContract(must_have=["status", "markets", "sources", "label"], rows=True, series=False, cards=False, warnings=True, next_actions=True),
        table_schema=TableSchema(columns=[
            ColumnSpec(key="question", label="Market", kind="text"),
            ColumnSpec(key="source", label="Source", kind="tag"),
            ColumnSpec(key="yes_probability", label="Yes", kind="number", format="%.3f"),
            ColumnSpec(key="volume", label="Volume", kind="number", format="%.0f"),
        ]),
        methodology=(
            "Open binary markets from Polymarket (Gamma, shaped by POLY) and Manifold (public API) are matched to each "
            "headline on shared distinctive words; a match needs at least two shared words, and the market keeps its "
            "best headline. Probability history comes from Polymarket's CLOB price history and Manifold's bet history; "
            "a market without returned history carries null and the reason. Odds are market-implied, not a forecast."
        ),
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=False),
        semantic_tests=[SemanticTest(name="pmhl_no_invented_market", description="A headline with no shared words gets no market", inputs={"headlines": ["Quiet day in markets"]}, assertions=["no market is attached to a headline without two shared distinctive words"])],
    )
