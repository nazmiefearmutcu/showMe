"""NINF manifest: nearby ports and airports from a bundled public-domain dataset."""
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
def ninf() -> FunctionManifest:
    return FunctionManifest(
        code="NINF",
        name="Nearby infrastructure",
        category=Category.NEWS_INTEL,
        intent=(
            "Ports and airports within a radius of a news location, nearest first, from a bundled "
            "public-domain dataset. Missing dataset, invalid point or uncovered kinds are named states."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.COMMODITY],
        inputs=[
            InputSpec(name="lat", label="Latitude", control=ControlKind.NUMBER, required=True, description="WGS84 latitude of the story location", min=-90, max=90, step=0.0001),
            InputSpec(name="lon", label="Longitude", control=ControlKind.NUMBER, required=True, description="WGS84 longitude of the story location", min=-180, max=180, step=0.0001),
            InputSpec(name="radius_km", label="Radius (km)", control=ControlKind.NUMBER, required=False, description="Search radius in kilometres (0 to 500)", min=1, max=500, step=1),
            InputSpec(name="kinds", label="Kinds", control=ControlKind.MULTISELECT, required=False, description="Infrastructure kinds to list", options=["port", "airport", "power_plant"]),
        ],
        defaults={"radius_km": 150, "kinds": ["port", "airport", "power_plant"]},
        provider_chain=ProviderChain(primary="internal", fallbacks=[], acceptable_modes=[DataMode.CACHED_SNAPSHOT, DataMode.PROVIDER_UNAVAILABLE, DataMode.NOT_CONFIGURED]),
        caching=CachingPolicy(ttl_seconds=0, scope="per_input", persist=False),
        output_contract=OutputContract(must_have=["status", "items", "sources"], rows=True, series=False, cards=False, warnings=True, next_actions=True),
        table_schema=TableSchema(columns=[
            ColumnSpec(key="kind", label="Kind", kind="tag"),
            ColumnSpec(key="name", label="Name", kind="text"),
            ColumnSpec(key="distance_km", label="Distance (km)", kind="number", format="%.1f"),
            ColumnSpec(key="source", label="Source", kind="text"),
        ]),
        methodology=(
            "Great-circle distance (haversine) from the point to each dataset item. Reads only the "
            "bundled dataset (showme/data/nearby_infra.json) with its source and licence named in the "
            "result; no network call. A missing dataset returns dataset_missing and never an empty list."
        ),
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=False, require_latency_ms=False),
        semantic_tests=[SemanticTest(name="ninf_no_fake_zero", description="A missing dataset is a named state, not zero results", inputs={"lat": 51.5, "lon": -0.12}, assertions=["dataset_missing is not reported as no_results"])],
    )
