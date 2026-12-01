"""VSLS - Vessel summary (home tile): count and speed summary from the local AIS store."""

from __future__ import annotations

from ..enums import AssetClass, Category, DataMode
from ..registry import manifest
from ..spec import (
    SemanticTest,
    CachingPolicy,
    FieldDef,
    FunctionManifest,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
)


@manifest()
def vsl_summary() -> FunctionManifest:
    return FunctionManifest(
        code="VSLS",
        name="Vessel summary",
        category=Category.NEWS_INTEL,
        intent=(
            "Vessel count, moving count and speed summary from the local AIS store, with the as-of time "
            "of the newest fix. Without AISSTREAM_API_KEY it names the missing key and reports no counts."
        ),
        asset_classes=[AssetClass.EQUITY],
        inputs=[],
        defaults={},
        provider_chain=ProviderChain(
            primary="aisstream",
            fallbacks=["local_store"],
            acceptable_modes=[
                DataMode.CACHED_SNAPSHOT,
                DataMode.NOT_CONFIGURED,
                DataMode.PROVIDER_UNAVAILABLE,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=60, scope="global", persist=False),
        output_contract=OutputContract(
            must_have=["status", "vessels_loaded", "sources", "notes"],
            rows=False,
            series=False,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        table_schema=None,
        methodology=(
            "Counts are the latest AIS position per vessel received in the last two hours, read from the "
            "local store that the Maritime pane fills from AISStream. Moving means speed over ground at or "
            "above the anchored threshold. Unknown speed is excluded from speed statistics, never zero."
        ),
        field_dict={
            "vessels_loaded": FieldDef(unit="count", description="Vessels with a stored position in the window; null without a key.", source="local_store"),
            "moving": FieldDef(unit="count", description="Vessels reporting speed at or above the anchored threshold; null when no speed is reported.", source="derived"),
            "avg_speed_kn": FieldDef(unit="kn", description="Mean speed over vessels reporting speed; null when none.", source="derived"),
            "as_of": FieldDef(description="UTC time of the newest stored fix.", source="local_store"),
            "sources": FieldDef(description="Per-source status: ok, empty or key_missing.", source="local_store"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="vsls_no_counts_without_key",
                description="Without AISSTREAM_API_KEY the summary names key_missing and reports no vessel counts.",
                inputs={},
                assertions=["status_key_missing_when_unset", "vessels_loaded_null"],
            ),
        ],
    )


__all__ = ["vsl_summary"]
