"""GEO - Geopolitical Events Map.

Country-tagged GDELT headlines, GDELT event-export places with coordinates and optional ACLED
coded events (free key). Each upstream is named with its status; nothing is sampled.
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
def geo() -> FunctionManifest:
    return FunctionManifest(
        code="GEO",
        name="Geopolitical Events Map",
        category=Category.NEWS_INTEL,
        intent=(
            "Geopolitical events on a world map: GDELT headlines tagged by country, GDELT event-export places "
            "with real coordinates, optional ACLED conflict events, a country hotspot ranking and KPIs. "
            "Every row names its source; a missing source is reported, never filled."
        ),
        asset_classes=[AssetClass.EQUITY],
        inputs=[
            InputSpec(
                name="window",
                label="Window",
                control=ControlKind.SELECT,
                required=False,
                description="Lookback window: 24h, 7d or 30d.",
                options=["24h", "7d", "30d"],
            ),
            InputSpec(
                name="category",
                label="Category",
                control=ControlKind.SELECT,
                required=False,
                description="Event category filter (keyword based).",
                options=["all", "conflict", "diplomacy", "economy", "regulation", "security", "crypto", "other"],
            ),
            InputSpec(
                name="country",
                label="Country",
                control=ControlKind.TEXT,
                required=False,
                description="ISO2 code or country name. Hides GEO place markers (they carry no country code).",
            ),
            InputSpec(
                name="city",
                label="City",
                control=ControlKind.TEXT,
                required=False,
                description="Text match against headline, summary and place name.",
            ),
            InputSpec(
                name="keyword",
                label="Keyword",
                control=ControlKind.TEXT,
                required=False,
                description="Extra term added to the GDELT queries.",
            ),
        ],
        defaults={"window": "7d", "category": "all"},
        provider_chain=ProviderChain(
            primary="gdelt",
            fallbacks=["acled"],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.CACHED_SNAPSHOT,
                DataMode.PROVIDER_UNAVAILABLE,
                DataMode.NOT_CONFIGURED,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=300, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["events", "locations", "hotspots", "kpis", "sources", "methodology"],
            rows=True,
            series=True,
            cards=False,
            warnings=True,
            next_actions=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="title", label="Headline", kind="text"),
                ColumnSpec(key="category", label="Category", kind="tag"),
                ColumnSpec(key="country_names", label="Countries", kind="text"),
                ColumnSpec(key="when_utc", label="When (UTC)", kind="text"),
                ColumnSpec(key="precision", label="Precision", kind="tag"),
                ColumnSpec(key="source", label="Source", kind="tag"),
            ],
            sortable=True,
            filterable=True,
        ),
        methodology=(
            "GEO reports three upstreams separately. GDELT DOC headlines are tagged to countries by a "
            "keyword gazetteer (country precision, no coordinates). The GDELT 2.0 event export (last two hours) lists places "
            "with a document count and feed coordinates (point precision). ACLED coded events are shown "
            "only with a configured free key (SHOWME_ACLED_KEY and SHOWME_ACLED_EMAIL). Categories are "
            "keyword rules on the headline. Counts are the rows shown; nothing is estimated, and missing "
            "values are null."
        ),
        field_dict={
            "events": FieldDef(description="Headline and ACLED event rows with precision and source.", source="gdelt,acled"),
            "locations": FieldDef(unit="count", description="GDELT event-export places with coordinates and document count.", source="gdelt_geo"),
            "hotspots": FieldDef(description="Countries ranked by event count with a bucketed sparkline.", source="derived"),
            "kpis.geocoded_share": FieldDef(unit="ratio", description="Geocoded events divided by events shown; null when no events.", source="derived"),
            "sources": FieldDef(description="Per-upstream status: ok, error, skipped or key_missing.", source="gdelt,acled"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="geo_no_sample_events_when_offline",
                description="When every upstream fails, the status is provider_unavailable and no event is produced.",
                inputs={"window": "7d", "_mock": "gdelt_down"},
                assertions=["status_provider_unavailable", "events_empty", "locations_empty"],
            ),
            SemanticTest(
                name="geo_acled_key_missing_is_named",
                description="Without the ACLED key the sources list names key_missing and no ACLED row appears.",
                inputs={"window": "7d"},
                assertions=["acled_status_key_missing_when_unset"],
            ),
            SemanticTest(
                name="geo_invalid_window_is_input_error",
                description="A window outside 24h, 7d, 30d returns input_error.",
                inputs={"window": "90d"},
                assertions=["status_input_error"],
            ),
        ],
    )


__all__ = ["geo"]
