"""NINF manifest: airports, military sites, power plants and ports near a news location (OpenStreetMap)."""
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
            "Airports, military sites, power plants and ports within a radius of a news location, from "
            "OpenStreetMap through the keyless Overpass API. A story is located by coordinates or by a place "
            "name geocoded with Nominatim. Failed lookups are named states, never an empty list."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.COMMODITY],
        inputs=[
            InputSpec(name="lat", label="Latitude", control=ControlKind.NUMBER, required=False, description="WGS84 latitude of the story location (use with lon)", min=-90, max=90, step=0.0001),
            InputSpec(name="lon", label="Longitude", control=ControlKind.NUMBER, required=False, description="WGS84 longitude of the story location (use with lat)", min=-180, max=180, step=0.0001),
            InputSpec(name="place", label="Place", control=ControlKind.TEXT, required=False, description="Place name to geocode when no coordinates are given"),
            InputSpec(name="radius_km", label="Radius (km)", control=ControlKind.NUMBER, required=False, description="Search radius in kilometres (above 0 and up to 300)", min=1, max=300, step=1),
            InputSpec(name="kinds", label="Kinds", control=ControlKind.MULTISELECT, required=False, description="Infrastructure kinds to list", options=["airport", "military", "power_plant", "port"]),
        ],
        defaults={"radius_km": 150, "kinds": ["airport", "military", "power_plant", "port"]},
        provider_chain=ProviderChain(primary="openstreetmap_overpass", fallbacks=["nominatim"], acceptable_modes=[DataMode.DELAYED_REFERENCE, DataMode.CACHED_SNAPSHOT, DataMode.PROVIDER_UNAVAILABLE, DataMode.NOT_CONFIGURED]),
        caching=CachingPolicy(ttl_seconds=86400, scope="per_input", persist=False),
        output_contract=OutputContract(must_have=["status", "items", "attribution"], rows=True, series=False, cards=False, warnings=True, next_actions=True),
        table_schema=TableSchema(columns=[
            ColumnSpec(key="kind_label", label="Kind", kind="tag"),
            ColumnSpec(key="name", label="Name", kind="text"),
            ColumnSpec(key="distance_km", label="Distance (km)", kind="number", format="%.1f"),
        ]),
        methodology=(
            "Overpass QL lists OpenStreetMap elements tagged as aerodromes, military sites, power plants and "
            "ports within the radius; each element is classified from its tags, positioned by its centre and "
            "ranked by great-circle distance (haversine). Results are cached per geocode (about 1 km cells) for "
            "24 hours and requests are spaced at least two seconds apart. OpenStreetMap contributors (ODbL) are "
            "credited on every answer. A failed Overpass call is provider_unavailable with the reason."
        ),
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=False),
        semantic_tests=[SemanticTest(name="ninf_no_fake_zero", description="A failed lookup is provider_unavailable, not no_results", inputs={"lat": 51.5, "lon": -0.12}, assertions=["provider_unavailable is not reported as no_results"])],
    )
