"""ECBS - ECB Data Portal series browser (SDMX, keyless).

Labelled ECB presets (deposit facility rate, main refinancing rate, euro-area HICP,
GDP growth, unemployment) or any FLOW/KEY series. The SDMX key is shown; a key
that matches several series is refused with its candidate keys.
"""
from __future__ import annotations

from ..enums import (
    Category,
    ChartKind,
    ControlKind,
    DataMode,
)
from ..registry import manifest
from ..spec import (
    AxisSpec,
    CachingPolicy,
    CardSchema,
    CardSlot,
    ChartGrammar,
    ColumnSpec,
    FieldDef,
    FunctionManifest,
    InputSpec,
    OutputContract,
    PaneGrammar,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
    TableSchema,
)

_ECB_PRESET_KEYS = [
    "ecb-dfr", "ecb-mro", "ecb-hicp", "ecb-gdp-growth", "ecb-unemployment",
]


@manifest()
def ecbs() -> FunctionManifest:
    return FunctionManifest(
        code="ECBS",
        name="ECB Data Portal",
        category=Category.MACRO,
        intent=(
            "ECB Data Portal (SDMX) series browser: the euro-area policy rates, HICP, GDP growth and "
            "unemployment as labelled presets, or any FLOW/KEY series, with the SDMX key shown and the "
            "policy-rate change history."
        ),
        asset_classes=[],
        inputs=[
            InputSpec(
                name="preset",
                label="Series",
                control=ControlKind.SELECT,
                required=False,
                description="A labelled ECB preset. When set, it overrides series_id.",
                options=_ECB_PRESET_KEYS,
            ),
            InputSpec(
                name="series_id",
                label="SDMX series (FLOW/KEY)",
                control=ControlKind.TEXT,
                required=False,
                description="Any ECB Data Portal series as FLOW/KEY, for example FM/B.U2.EUR.4F.KR.DFR.LEV. The key must select exactly one series.",
            ),
            InputSpec(
                name="date_range",
                label="Date Range",
                control=ControlKind.DATE_RANGE,
                required=False,
                description="Window ending today: 1Y to 50Y, or MAX.",
                options=["1Y", "3Y", "5Y", "10Y", "20Y", "50Y", "MAX"],
            ),
        ],
        defaults={"preset": "ecb-dfr", "date_range": "10Y"},
        provider_chain=ProviderChain(
            primary="ecb",
            fallbacks=[],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.CACHED_SNAPSHOT,
                DataMode.PROVIDER_UNAVAILABLE,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=3600, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=["status", "series", "source", "as_of"],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        chart_grammar=ChartGrammar(
            kind=ChartKind.TIME_SERIES_LINE,
            x_axis=AxisSpec(type="time", unit="iso8601", label="Date"),
            y_axis=AxisSpec(type="numeric", unit="value", label="Value"),
            panes=[PaneGrammar(name="series", series_kind="line", height_pct=100)],
            overlay_support=False,
            compare_support=False,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="date", label="Date", kind="date", format="yyyy-MM-dd"),
                ColumnSpec(key="value", label="Value", kind="number", format="%.4f"),
            ],
            sortable=True,
            filterable=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="latest", label="Latest", kind="big_number", unit="value"),
                CardSlot(key="change", label="Change", kind="big_number", unit="value"),
                CardSlot(key="yoy", label="vs year earlier", kind="big_number", unit="value"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "ECBS reads the ECB Data Portal SDMX 2.1 JSON data message for one series. A key matching several series "
            "is an input error that lists candidate keys. Missing observations are null (gaps), never zero. "
            "For policy-rate series the rate changes are the dates where the level moved, in basis points, from the "
            "full history. ECB meeting-probability curves are not in a keyless source and are reported as unavailable."
        ),
        field_dict={
            "series.observations[].date": FieldDef(unit="iso8601", description="Period start of the observation.", source="provider"),
            "series.observations[].value": FieldDef(description="ECB value; null marks a gap.", source="provider"),
            "sdmx_key": FieldDef(description="The SDMX key (dimension values joined with dots).", source="handler"),
            "rate_changes[].change_bp": FieldDef(unit="bp", description="Level change between two consecutive observations.", source="handler"),
            "as_of": FieldDef(unit="iso8601", description="Date of the latest non-null observation.", source="handler"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="ecbs_deposit_rate_preset_returns_observations",
                description="The deposit facility rate preset returns observations and rate changes.",
                inputs={"preset": "ecb-dfr"},
                assertions=["status_ok", "observations_non_empty", "source_names_ecb"],
            ),
            SemanticTest(
                name="ecbs_unknown_preset_is_input_error",
                description="A preset that is not an ECB preset is an input error, not a fallback series.",
                inputs={"preset": "fred-dff"},
                assertions=["data_state_input_error"],
            ),
            SemanticTest(
                name="ecbs_ambiguous_key_lists_candidates",
                description="A key that selects several series answers with candidate keys and no series.",
                inputs={"series_id": "FM/B.U2.EUR.4F.KR"},
                assertions=["candidates_listed", "series_null"],
            ),
        ],
    )


__all__ = ["ecbs"]
