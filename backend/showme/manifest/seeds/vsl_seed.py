"""VSL - Maritime (AISStream vessel positions, local AIS store, port search, routes)."""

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
def vsl() -> FunctionManifest:
    return FunctionManifest(
        code="VSL",
        name="Maritime",
        category=Category.NEWS_INTEL,
        intent=(
            "Vessel positions from AISStream (free key), kept in a local AIS store: a fleet snapshot on "
            "the map, IMO and MMSI lookup, bounding-box area search, a per-vessel track, port place search "
            "and destination routes. Without a key the view names the missing key and draws no vessel."
        ),
        asset_classes=[AssetClass.EQUITY],
        inputs=[
            InputSpec(
                name="view",
                label="View",
                control=ControlKind.SELECT,
                required=False,
                description="fleet, lookup, area, track, ports or routes.",
                options=["fleet", "lookup", "area", "track", "ports", "routes"],
            ),
            InputSpec(
                name="imo",
                label="IMO",
                control=ControlKind.TEXT,
                required=False,
                description="Comma-separated 7-digit IMO numbers (lookup view).",
            ),
            InputSpec(
                name="mmsi",
                label="MMSI",
                control=ControlKind.TEXT,
                required=False,
                description="9-digit MMSI numbers (lookup view) or one MMSI for the track view.",
            ),
            InputSpec(
                name="bbox",
                label="Bounding box",
                control=ControlKind.TEXT,
                required=False,
                description="lat_min,lon_min,lat_max,lon_max (fleet region count and area view).",
            ),
            InputSpec(
                name="circle",
                label="Circle",
                control=ControlKind.TEXT,
                required=False,
                description=(
                    "lat,lon,radius_km for the area view: keeps vessels within the exact great-circle radius "
                    "(up to 1000 km). Used instead of the box when both are given."
                ),
            ),
            InputSpec(
                name="query",
                label="Port or place",
                control=ControlKind.TEXT,
                required=False,
                description="Place name for the ports view (geocoded through OpenStreetMap).",
            ),
            InputSpec(
                name="listen_seconds",
                label="Listen seconds",
                control=ControlKind.NUMBER,
                required=False,
                description="Length of one AISStream session for the fleet view (5 to 60 seconds).",
            ),
        ],
        defaults={"view": "fleet", "listen_seconds": 20},
        provider_chain=ProviderChain(
            primary="aisstream",
            fallbacks=["local_store"],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.CACHED_SNAPSHOT,
                DataMode.PROVIDER_UNAVAILABLE,
                DataMode.NOT_CONFIGURED,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=60, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "vessels", "sources", "notes"],
            rows=True,
            series=False,
            cards=False,
            warnings=True,
            next_actions=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="name", label="Vessel", kind="text"),
                ColumnSpec(key="imo", label="IMO", kind="text"),
                ColumnSpec(key="mmsi", label="MMSI", kind="text"),
                ColumnSpec(key="sog", label="Speed (kn)", kind="number"),
                ColumnSpec(key="destination", label="Destination", kind="text"),
                ColumnSpec(key="last_ais_utc", label="Last AIS (UTC)", kind="text"),
            ],
            sortable=True,
            filterable=True,
        ),
        methodology=(
            "Positions are AIS messages (types 1-3 position reports, type 5 static data) from AISStream "
            "over a bounded websocket session, stored locally. Speed and heading are null when not "
            "transmitted. Destinations are self-reported. Ports come from a UN/LOCODE catalogue file the user "
            "installs (it is not bundled; its licence is checked by the user), otherwise from OpenStreetMap "
            "geocodes that are not a port catalogue. Route destinations resolve to ports only with that file. "
            "Route progress is null: no origin is available in the feed. Area results state the store window "
            "and the cache age (age of the newest stored position)."
        ),
        field_dict={
            "vessels": FieldDef(description="Latest position per vessel with static data and age.", source="aisstream,local_store"),
            "kpis.loaded": FieldDef(unit="count", description="Vessels with a stored position in the last two hours.", source="local_store"),
            "kpis.in_region": FieldDef(unit="count", description="Vessels inside the bounding box; null without a box.", source="derived"),
            "kpis.avg_speed_kn": FieldDef(unit="kn", description="Mean speed over vessels reporting speed; null when none.", source="derived"),
            "sources": FieldDef(description="Per-source status: ok, partial, provider_unavailable or key_missing.", source="aisstream,local_store"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="vsl_no_sample_vessels_without_key",
                description="Without AISSTREAM_API_KEY the fleet view names key_missing and returns no vessel.",
                inputs={"view": "fleet"},
                assertions=["status_key_missing_when_unset", "vessels_empty"],
            ),
            SemanticTest(
                name="vsl_invalid_view_is_input_error",
                description="A view outside the listed set returns input_error.",
                inputs={"view": "radar"},
                assertions=["status_input_error"],
            ),
        ],
    )


__all__ = ["vsl"]
