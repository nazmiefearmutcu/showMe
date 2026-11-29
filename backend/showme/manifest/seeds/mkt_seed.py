"""MKT — user-built market board: default panel catalogue.

The board is a persisted, user-edited set of named symbol panels in three
columns (browser-side). This manifest backs the server's default catalogue:
regional equity baskets from ASIA and the WEI world-index regions. No inputs are
declared because the handler reads none; quotes stream per panel through the
live quote hook and carry their own source and time.
"""
from __future__ import annotations

from ..enums import AssetClass, Category, DataMode
from ..registry import manifest
from ..spec import (
    CachingPolicy,
    CardSchema,
    CardSlot,
    ColumnSpec,
    FunctionManifest,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
    TableSchema,
)


@manifest()
def mkt() -> FunctionManifest:
    return FunctionManifest(
        code="MKT",
        name="Market Board",
        category=Category.SCREENING,
        intent=(
            "Build a personal market board: named panels of symbols laid out in three resizable columns, "
            "starting from regional equity baskets and world-index regions, with per-panel live state, "
            "snapshot age and the source of every quote."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.INDEX],
        inputs=[],
        defaults={},
        provider_chain=ProviderChain(
            primary="quote_service",
            fallbacks=[],
            acceptable_modes=[DataMode.LIVE_OFFICIAL, DataMode.DELAYED_REFERENCE, DataMode.CACHED_SNAPSHOT],
        ),
        caching=CachingPolicy(ttl_seconds=300, scope="global", persist=False),
        output_contract=OutputContract(
            must_have=["status", "view", "as_of", "source"],
            rows=False,
            series=False,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="symbol", label="Symbol", kind="text"),
                ColumnSpec(key="name", label="Name", kind="text"),
                ColumnSpec(key="column", label="Column", kind="number", format="%d"),
            ],
            sortable=False,
            filterable=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="status", label="Status", kind="badge"),
                CardSlot(key="view", label="View", kind="badge"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "MKT returns the default panel catalogue only: symbols and names from the curated regional basket "
            "lists and the WEI region grouping. It never returns a price. Quotes come from the keyless quote "
            "service per panel, and a missing quote is a gap with its own state."
        ),
        field_dict={},
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="mkt_defaults_carry_no_prices",
                description="The default catalogue lists symbols and names only; it contains no last or change values.",
                inputs={},
                assertions=["status_equals_ok", "rows_is_empty_array"],
            ),
        ],
    )


__all__ = ["mkt"]
