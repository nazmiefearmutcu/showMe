"""GTAI - Trade Policy Interventions (Global Trade Alert, free key)."""

from __future__ import annotations

from ..enums import AssetClass, Category, ControlKind, DataMode
from ..registry import manifest
from ..spec import (
    CachingPolicy,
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
def gtai() -> FunctionManifest:
    return FunctionManifest(
        code="GTAI",
        name="Trade Policy Interventions",
        category=Category.NEWS_INTEL,
        intent=(
            "Trade-policy interventions (tariffs, subsidies, non-tariff measures) from the Global Trade Alert "
            "database, filtered by implementing country and keyword. Needs a free GTA_API_KEY; without it the "
            "view names the missing key and shows no intervention."
        ),
        asset_classes=[AssetClass.EQUITY],
        inputs=[
            InputSpec(
                name="days",
                label="Window (days)",
                control=ControlKind.NUMBER,
                required=False,
                description="Announcements from the last N days (1 to 365).",
            ),
            InputSpec(
                name="country",
                label="Country",
                control=ControlKind.TEXT,
                required=False,
                description="Implementing country name, matched inside the GTA jurisdiction field.",
            ),
            InputSpec(
                name="keyword",
                label="Keyword",
                control=ControlKind.TEXT,
                required=False,
                description="Matched against the intervention type and sector.",
            ),
        ],
        defaults={"days": 90},
        provider_chain=ProviderChain(
            primary="global_trade_alert",
            fallbacks=[],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.PROVIDER_UNAVAILABLE,
                DataMode.NOT_CONFIGURED,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=3600, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "rows", "sources"],
            rows=True,
            series=False,
            cards=False,
            warnings=True,
            next_actions=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="date_announced", label="Announced", kind="text"),
                ColumnSpec(key="country", label="Implementing", kind="text"),
                ColumnSpec(key="affected", label="Affected", kind="text"),
                ColumnSpec(key="intervention_type", label="Type", kind="tag"),
                ColumnSpec(key="sector", label="Sector", kind="text"),
                ColumnSpec(key="status", label="Status", kind="tag"),
            ],
            sortable=True,
            filterable=True,
        ),
        methodology=(
            "Rows are Global Trade Alert interventions announced in the window. Fields GTA does not provide "
            "for a row are null. The app does not classify or score interventions."
        ),
        field_dict={
            "rows": FieldDef(description="Normalised GTA intervention rows.", source="global_trade_alert"),
            "sources": FieldDef(description="Source status: ok, key_missing, or error with the reason.", source="global_trade_alert"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="gtai_key_missing_is_named",
                description="Without GTA_API_KEY the status is key_missing and no row appears.",
                inputs={"days": 90},
                assertions=["status_key_missing_when_unset", "rows_empty"],
            ),
        ],
    )


__all__ = ["gtai"]
