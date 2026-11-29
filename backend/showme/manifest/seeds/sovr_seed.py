"""SOVR — Sovereign Monitor (10Y yields, spreads, agency ratings, CDS reported as unavailable)."""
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
    FieldDef,
    FunctionManifest,
    InputSpec,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
)

_COUNTRY_OPTIONS = ["USA", "DEU", "GBR", "FRA", "ITA", "ESP", "JPN", "CAN", "AUS", "KOR", "CHN", "TUR"]


@manifest()
def sovr() -> FunctionManifest:
    return FunctionManifest(
        code="SOVR",
        name="Sovereign Monitor",
        category=Category.MACRO,
        intent=(
            "Sovereign 10-year yields by country from keyless OECD series, spreads in basis points against "
            "Germany, the United States, Japan and China, agency ratings from the sovereign ratings table and "
            "the euro-area AAA benchmark. CDS is shown as unavailable because no free licensable feed exists."
        ),
        asset_classes=[AssetClass.RATE, AssetClass.BOND],
        inputs=[
            InputSpec(
                name="countries",
                label="Countries",
                control=ControlKind.MULTISELECT,
                required=False,
                description="Sovereigns to show. Empty means the full curated set.",
                options=_COUNTRY_OPTIONS,
            ),
            InputSpec(
                name="history_months",
                label="History",
                control=ControlKind.NUMBER,
                required=False,
                description="Monthly yield history kept for the chart, 12 to 240 months.",
                min=12,
                max=240,
                step=1,
                unit="months",
            ),
            InputSpec(
                name="live",
                label="Live data",
                control=ControlKind.BOOLEAN,
                required=False,
                description="When true (default) read FRED, ECB and the ratings page. When false no data is requested.",
            ),
        ],
        defaults={
            "countries": [],
            "history_months": 60,
            "live": True,
        },
        provider_chain=ProviderChain(
            primary="fred_oecd_10y",
            fallbacks=["ecb_yield_curve", "wikipedia_sovereign_ratings"],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.CACHED_SNAPSHOT,
                DataMode.PROVIDER_UNAVAILABLE,
                DataMode.NOT_CONFIGURED,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=3600, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=["countries", "benchmarks", "ratings", "cds", "curves", "status"],
            rows=True,
            series=True,
            cards=False,
            warnings=True,
            next_actions=True,
        ),
        methodology=(
            "SOVR reads the monthly OECD long-term government yield per country from FRED (keyless). Full curves "
            "(U.S. Treasury, ECB AAA, Japan MoF, Bank of Canada) give the latest yield per tenor and a modeled "
            "1-year-forward implied move (not a forecast). Spreads are "
            "yield differences in basis points against Germany, the US, Japan and China, computed only when both "
            "latest observations are within 62 days. Ratings come from the Wikipedia sovereign ratings table at the "
            "revision shown; ungraded cells are null. CDS has no free licensable source and is reported unavailable."
        ),
        field_dict={
            "countries[].yield_10y_pct": FieldDef(unit="%", description="Latest 10Y yield; null when missing.", source="fred_oecd_10y"),
            "countries[].yield_as_of": FieldDef(unit="iso8601", description="Observation date of the yield.", source="fred_oecd_10y"),
            "countries[].spreads_bp": FieldDef(unit="bp", description="Yield minus benchmark yield; null when not comparable.", source="derived"),
            "countries[].rating": FieldDef(description="Agency grades as listed on the source page; null when not listed.", source="wikipedia_sovereign_ratings"),
            "countries[].cds_bp": FieldDef(unit="bp", description="Always null: no free licensable CDS feed.", source="unavailable"),
            "history[].points[].v": FieldDef(unit="%", description="Monthly 10Y yield.", source="fred_oecd_10y"),
            "curves.countries[].points[].yield_pct": FieldDef(unit="%", description="Latest published yield at the tenor; a tenor the source does not publish is omitted, never zero.", source="sovereign_curves"),
            "curves.countries[].implied[].implied_move_bp": FieldDef(unit="bp", description="Modeled: 1-year-forward yield minus the current yield for the maturity; not a forecast.", source="derived"),
            "curves.not_covered[].reason": FieldDef(description="Why a selected sovereign has no curve in this view.", source="unavailable"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="sovr_default_set_has_benchmarks",
                description="The default set returns a row per curated country and the four benchmark yields.",
                inputs={},
                assertions=["rows_for_all_countries", "benchmarks_present", "cds_unavailable"],
            ),
            SemanticTest(
                name="sovr_live_off_requests_nothing",
                description="With live=false no yield is fetched and every yield is a gap with a reason.",
                inputs={"live": False},
                assertions=["status_not_requested", "no_invented_yields"],
            ),
        ],
    )


__all__ = ["sovr"]
