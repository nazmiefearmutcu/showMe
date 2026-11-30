"""CHMA — China macro series (NBS CPI, PPI, GDP growth and PMI), keyless via the Eastmoney datacenter."""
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

_SERIES_OPTIONS = ["all", "cpi", "ppi", "gdp", "pmi_manufacturing", "pmi_non_manufacturing"]


@manifest()
def chma() -> FunctionManifest:
    return FunctionManifest(
        code="CHMA",
        name="China Macro (NBS)",
        category=Category.MACRO,
        intent=(
            "China NBS macro series from keyless public reports: CPI and PPI (year on year), GDP growth "
            "(year to date) and the official PMI for manufacturing and non-manufacturing. Each series states "
            "its basis, missing months are gaps, and the source and as-of date are shown."
        ),
        asset_classes=[AssetClass.FX, AssetClass.INDEX],
        inputs=[
            InputSpec(
                name="series",
                label="Series",
                control=ControlKind.SELECT,
                required=False,
                description="One NBS series, or all five. The pane shows the series it chooses on one chart.",
                options=_SERIES_OPTIONS,
            ),
        ],
        defaults={"series": "all"},
        provider_chain=ProviderChain(
            primary="eastmoney_datacenter_nbs",
            fallbacks=[],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.PROVIDER_UNAVAILABLE,
                DataMode.NOT_CONFIGURED,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=21600, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "series", "source", "as_of"],
            rows=True,
            series=True,
            cards=False,
            warnings=True,
            next_actions=False,
        ),
        methodology=(
            "CHMA reads NBS reports through the keyless Eastmoney datacenter. Each series is laid on a full calendar "
            "axis; a period without a figure is null, never zero. CPI and PPI are year-on-year rates, GDP is the "
            "cumulative year-to-date rate at each quarter end, and PMI is an index level (50 separates expansion "
            "from contraction). The release date of each month is the date the NBS release list names by title; a month "
            "the list does not name keeps release_date null and release_date_state says why (not listed, before the "
            "list window, list incomplete or unavailable)."
        ),
        field_dict={
            "series[].observations[].value": FieldDef(description="Reported figure; null marks a period with no figure.", source="eastmoney_datacenter_nbs"),
            "series[].basis": FieldDef(description="YoY, cumulative YoY or index level, as the NBS series is published.", source="derived"),
            "rows[].release_date": FieldDef(description="NBS release date named by the NBS release list title match; null where not named.", source="nbs_release_list"),
            "rows[].release_date_state": FieldDef(description="dated, not_listed, before_list_window, list_incomplete or list_unavailable.", source="nbs_release_list"),
            "release_calendar": FieldDef(description="The NBS release list read: status, pages read out of total, oldest and newest list dates.", source="nbs_release_list"),
            "as_of": FieldDef(description="Latest period with a figure across the returned series.", source="eastmoney_datacenter_nbs"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="chma_returns_five_named_series_with_basis",
                description="The default call returns CPI, PPI, GDP, PMI manufacturing and PMI non-manufacturing, each with its basis.",
                inputs={"series": "all"},
                assertions=["five_series_keys", "every_series_has_basis", "gaps_are_null"],
            ),
            SemanticTest(
                name="chma_unknown_series_is_input_error",
                description="A series name outside the list is an input_error, with no network request.",
                inputs={"series": "unknown"},
                assertions=["status_input_error", "no_rows"],
            ),
        ],
    )


__all__ = ["chma"]
