"""RMAP — Relationship Map (ticker-centred graph of existing sources).

Aggregates holders (HDS), officers and insiders (DES, FORM4), peers (RV),
supply-chain mentions (SPLC, approximate) and the SEC filing list into one
node-link graph. No new provider: every edge names the source it came from.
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
    ColumnSpec,
    FieldDef,
    FunctionManifest,
    InputSpec,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
    TableSchema,
)


@manifest()
def rmap() -> FunctionManifest:
    return FunctionManifest(
        code="RMAP",
        name="Relationship Map",
        category=Category.EQUITIES,
        intent=(
            "Show the ticker as a node-link graph linked to its holders, officers, peers, "
            "approximate supply-chain partners and recent SEC filings, each edge labelled with its source."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.ETF],
        inputs=[
            InputSpec(
                name="symbol",
                label="Symbol",
                control=ControlKind.SYMBOL_PICKER,
                required=True,
                description="Equity or ETF ticker.",
            ),
            InputSpec(
                name="timeout",
                label="Source budget",
                control=ControlKind.NUMBER,
                required=False,
                description="Seconds allowed per source before it is reported as unavailable.",
                min=2,
                max=20,
                step=1,
                unit="s",
            ),
            InputSpec(
                name="provider_mode",
                label="Data mode",
                control=ControlKind.PROVIDER_MODE,
                required=False,
                description="Preferred provider mode; each source may downgrade and report it.",
                options=[DataMode.LIVE_OFFICIAL.value, DataMode.CACHED_SNAPSHOT.value],
            ),
        ],
        defaults={
            "timeout": 12,
            "provider_mode": DataMode.LIVE_OFFICIAL.value,
        },
        provider_chain=ProviderChain(
            primary="yfinance_and_sec_edgar",
            fallbacks=["cached_snapshot"],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.CACHED_SNAPSHOT,
                DataMode.PROVIDER_UNAVAILABLE,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=3600, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["symbol", "status", "nodes", "edges", "source_status"],
            rows=True,
            series=False,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="name", label="Counterparty", kind="text"),
                ColumnSpec(key="type", label="Type", kind="tag"),
                ColumnSpec(key="relation", label="Relation", kind="text"),
                ColumnSpec(key="as_of", label="As of", kind="date"),
                ColumnSpec(key="source", label="Source", kind="text"),
            ],
            sortable=True,
            filterable=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="node_count", label="Nodes", kind="big_number"),
                CardSlot(key="edge_count", label="Edges", kind="kpi"),
                CardSlot(key="missing_sources", label="Sources missing", kind="kpi"),
                CardSlot(key="data_mode", label="Mode", kind="mode_pill"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "RMAP runs the existing HDS, DES, FORM4, RV, SPLC and SEC EDGAR handlers and turns their "
            "rows into nodes (holder, officer, peer, supplier, customer, event) and edges to the subject "
            "company. Each edge carries source, as_of and approximate flags. Supply-chain and labelled "
            "sector-map peers are approximate. Static reference rows and unavailable sources add no nodes."
        ),
        field_dict={
            "nodes": FieldDef(description="Graph nodes: the subject plus one node per counterparty.", source="computed"),
            "edges": FieldDef(description="Edges from each counterparty to the subject, with source and as_of.", source="computed"),
            "source_status": FieldDef(description="Per-source status, count, as-of and reason.", source="computed"),
            "status": FieldDef(description="ok, partial, empty, provider_unavailable or not_applicable.", source="computed"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="rmap_every_edge_names_a_source",
                description="Each edge carries a non-empty provenance and as-of field or is marked as unknown.",
                inputs={"symbol": "AAPL"},
                assertions=["every_edge_has_provenance", "status_in_known_set"],
            ),
            SemanticTest(
                name="rmap_provider_outage_adds_no_nodes",
                description="When every source is down, status=provider_unavailable and only the subject node remains.",
                inputs={"symbol": "ZZZZZZ"},
                assertions=["status_equals_provider_unavailable", "nodes_only_subject"],
            ),
        ],
    )


__all__ = ["rmap"]
