"""POLYD — Polymarket market detail (keyless public Gamma, CLOB and Data API).

One section per call: overview stats, order book, outcome price history,
recent trades, holder positions, and the trader leaderboard. Missing provider
fields are gaps (null); a network outage is provider_unavailable.
"""
from __future__ import annotations

from ..enums import (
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
def polyd() -> FunctionManifest:
    return FunctionManifest(
        code="POLYD",
        name="Prediction Market Detail",
        category=Category.MISC,
        intent=(
            "Per-market detail for a Polymarket question: stats ribbon, order book with derived "
            "mid, spread and microprice, outcome price history, recent trades, holder concentration "
            "and the trader leaderboard. Public keyless endpoints only; no trading."
        ),
        asset_classes=[],
        inputs=[
            InputSpec(
                name="slug",
                label="Market slug",
                control=ControlKind.TEXT,
                required=False,
                description="Polymarket market slug (required for every section except leaderboard).",
            ),
            InputSpec(
                name="section",
                label="Section",
                control=ControlKind.SELECT,
                required=True,
                description="Which part of the market to load.",
                options=["overview", "book", "history", "trades", "holders", "leaderboard", "related", "comments"],
            ),
            InputSpec(
                name="exchange",
                label="Exchange",
                control=ControlKind.SELECT,
                required=False,
                description="polymarket = Gamma/CLOB/Data API detail. kalshi = public book and trades for a Kalshi ticker (slug field).",
                options=["polymarket", "kalshi"],
            ),
            InputSpec(
                name="interval",
                label="History window",
                control=ControlKind.SELECT,
                required=False,
                description="Price-history window for the history section.",
                options=["1h", "6h", "1d", "1w", "1m", "max"],
            ),
            InputSpec(
                name="outcome_index",
                label="Outcome index",
                control=ControlKind.NUMBER,
                required=False,
                description="Outcome to load for book, history and holders (0 = first outcome).",
                min=0,
                step=1,
            ),
            InputSpec(
                name="period",
                label="Leaderboard period",
                control=ControlKind.SELECT,
                required=False,
                description="Leaderboard window.",
                options=["day", "week", "month", "all"],
            ),
            InputSpec(
                name="order",
                label="Leaderboard sort",
                control=ControlKind.SELECT,
                required=False,
                description="Leaderboard ordering.",
                options=["pnl", "vol"],
            ),
        ],
        defaults={
            "section": "overview",
            "interval": "1w",
            "outcome_index": 0,
            "period": "week",
            "order": "pnl",
        },
        provider_chain=ProviderChain(
            primary="internal",
            fallbacks=[],
            acceptable_modes=[
                DataMode.NOT_CONFIGURED,
                DataMode.CACHED_SNAPSHOT,
                DataMode.DELAYED_REFERENCE,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=60, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["data_mode", "status", "as_of"],
            rows=True,
            series=False,
            cards=True,
            warnings=True,
            next_actions=False,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="trader", label="Trader", kind="text"),
                ColumnSpec(key="amount", label="Size", kind="number", format="%.2f"),
                ColumnSpec(key="pnl", label="PnL", kind="currency", format="%.0f"),
                ColumnSpec(key="volume", label="Volume", kind="currency", format="%.0f"),
            ],
            sortable=True,
            filterable=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="volume", label="Volume", kind="kpi", unit="USD"),
                CardSlot(key="liquidity", label="Liquidity", kind="kpi", unit="USD"),
                CardSlot(key="data_mode", label="Mode", kind="mode_pill"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "POLYD reads public Polymarket endpoints with no credential: Gamma for market metadata, "
            "CLOB for the order book and price history, and the Data API for trades, holders and "
            "the leaderboard. Each section reports its own as_of. Missing fields are null, never "
            "zero. A provider outage returns status=provider_unavailable with no rows."
        ),
        field_dict={
            "data_mode": FieldDef(description="delayed_reference | cached_snapshot | not_configured.", source="envelope"),
            "book.bids": FieldDef(unit="USDC", description="Bid levels sorted best first.", source="polymarket"),
            "history[].v": FieldDef(unit="USDC", description="Outcome mid price in [0, 1].", source="polymarket"),
            "book.microprice": FieldDef(unit="USDC", description="Size-weighted top-of-book price.", source="computed"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="polyd_missing_slug_is_invalid_input",
                description="A market section without a slug returns status=invalid_input and no rows.",
                inputs={"section": "book"},
                assertions=["status_equals_invalid_input", "rows_is_empty_array"],
            ),
            SemanticTest(
                name="polyd_outage_is_explicit",
                description="When Polymarket is unreachable POLYD returns provider_unavailable with a reason, never synthetic data.",
                inputs={"_env": "polymarket_unreachable", "slug": "any", "section": "history"},
                assertions=["status_equals_provider_unavailable", "no_synthetic_points"],
            ),
        ],
    )


__all__ = ["polyd"]
