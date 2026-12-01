"""IMFX - IMF Indicator Explorer: DataMapper indicators for chosen countries and years.

Modes: data (one indicator, up to 12 ISO3 countries, year range), indicators
(catalogue search) and countries (ISO3 list). Gaps are null, never zero; the
unit and scale come from the DataMapper catalogue and are null when unstated.
"""
from __future__ import annotations

from ..enums import Category, ChartKind, ControlKind, DataMode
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


@manifest()
def imfx() -> FunctionManifest:
    return FunctionManifest(
        code="IMFX",
        name="IMF Indicator Explorer",
        category=Category.MACRO,
        intent=(
            "Chart IMF DataMapper indicators (WEO and related) for up to twelve countries over a year range, "
            "with the unit as the catalogue states it and gaps kept as gaps."
        ),
        asset_classes=[],
        inputs=[
            InputSpec(
                name="mode",
                label="View",
                control=ControlKind.SELECT,
                required=False,
                description="data for an indicator and countries, indicators to search the catalogue, or countries to list ISO3 codes.",
                options=["data", "indicators", "countries"],
            ),
            InputSpec(
                name="query",
                label="Indicator filter",
                control=ControlKind.TEXT,
                required=False,
                description="Words to filter the indicator list in mode indicators (code, label or description).",
            ),
            InputSpec(
                name="indicator",
                label="Indicator",
                control=ControlKind.TEXT,
                required=False,
                description="DataMapper indicator code, for example NGDP_RPCH (real GDP growth) or PCPIPCH (inflation).",
            ),
            InputSpec(
                name="countries",
                label="Countries (ISO3)",
                control=ControlKind.TEXT,
                required=False,
                description="Up to 12 ISO3 codes separated by commas or spaces, for example USA, GBR, DEU.",
            ),
            InputSpec(
                name="start_year",
                label="From year",
                control=ControlKind.NUMBER,
                required=False,
                description="First year shown. Default: twenty years back.",
            ),
            InputSpec(
                name="end_year",
                label="To year",
                control=ControlKind.NUMBER,
                required=False,
                description="Last year shown. Default: every year DataMapper publishes, including projections.",
            ),
        ],
        defaults={"mode": "data", "countries": "USA, GBR, DEU", "indicator": "NGDP_RPCH"},
        provider_chain=ProviderChain(
            primary="imf",
            fallbacks=[],
            acceptable_modes=[DataMode.LIVE_OFFICIAL, DataMode.CACHED_SNAPSHOT, DataMode.PROVIDER_UNAVAILABLE],
        ),
        caching=CachingPolicy(ttl_seconds=3600, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=["status", "countries", "source", "as_of"],
            rows=True,
            series=True,
            cards=False,
            warnings=True,
            next_actions=True,
        ),
        chart_grammar=ChartGrammar(
            kind=ChartKind.TIME_SERIES_LINE,
            x_axis=AxisSpec(type="time", unit="iso8601", label="Year"),
            y_axis=AxisSpec(type="numeric", unit="value", label="Indicator value"),
            panes=[PaneGrammar(name="countries", series_kind="line", height_pct=100)],
            overlay_support=True,
            compare_support=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="iso3", label="Country", kind="text"),
                ColumnSpec(key="latest_date", label="Latest year", kind="date", format="yyyy"),
                ColumnSpec(key="latest_value", label="Latest value", kind="number", format="%.2f"),
            ],
            sortable=True,
            filterable=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "IMFX reads the IMF DataMapper API. A year without a published value is null (a gap), never zero. "
            "The indicator unit and scale are taken from the DataMapper catalogue and are null when it does not state "
            "them. DataMapper mixes IMF actuals and WEO projections for recent years; the API does not mark which is "
            "which, and the pane says so. Responses are cached on disk for an hour, catalogues for a week."
        ),
        field_dict={
            "countries[].observations[].date": FieldDef(unit="iso8601", description="Year start of the observation.", source="provider"),
            "countries[].observations[].value": FieldDef(description="DataMapper value; null marks a gap.", source="provider"),
            "unit": FieldDef(description="Unit as the DataMapper catalogue states it; null when not stated.", source="provider"),
            "scale": FieldDef(description="Scale as the DataMapper catalogue states it; null when not stated.", source="provider"),
            "as_of": FieldDef(unit="iso8601", description="Latest year with a value across the drawn countries.", source="handler"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="imfx_gaps_are_null_not_zero",
                description="A year with no published value is null in the country observations.",
                inputs={"mode": "data", "indicator": "NGDP_RPCH", "countries": "USA"},
                assertions=["missing_values_are_null"],
            ),
            SemanticTest(
                name="imfx_rejects_non_iso3_country",
                description="A country that is not an ISO3 code is an input_error, never a request.",
                inputs={"mode": "data", "indicator": "NGDP_RPCH", "countries": "United States"},
                assertions=["data_state_input_error"],
            ),
        ],
    )


__all__ = ["imfx"]
