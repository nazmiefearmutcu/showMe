"""OECD - Dataset Explorer: SDMX dataflows with frequency and country controls.

Modes: search (dataflow catalogue) and data (one dataflow; the SDMX key is built
from frequency, countries and the remaining dimensions, or given exactly).
An ambiguous key lists candidate keys; the handler never picks one. Gaps are
null, never zero; the unit is the SDMX UNIT_MEASURE attribute when stated.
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
def oecd() -> FunctionManifest:
    return FunctionManifest(
        code="OECD",
        name="OECD Dataset Explorer",
        category=Category.MACRO,
        intent=(
            "Browse the OECD SDMX dataflow catalogue and chart one dataflow by frequency and country, "
            "with the SDMX key shown and candidate keys when a key is ambiguous."
        ),
        asset_classes=[],
        inputs=[
            InputSpec(
                name="mode",
                label="View",
                control=ControlKind.SELECT,
                required=False,
                description="search the dataflow catalogue, or fetch observations of one dataflow.",
                options=["data", "search"],
            ),
            InputSpec(
                name="query",
                label="Dataset search",
                control=ControlKind.TEXT,
                required=False,
                description="Words to search for in the OECD dataflow catalogue (id or name).",
            ),
            InputSpec(
                name="dataflow",
                label="Dataset",
                control=ControlKind.TEXT,
                required=False,
                description="OECD dataflow id, for example QNA, or AGENCY,ID,VERSION as the catalogue lists it.",
            ),
            InputSpec(
                name="frequency",
                label="Frequency",
                control=ControlKind.SELECT,
                required=False,
                description="FREQ value of the SDMX key: A annual, Q quarterly, M monthly.",
                options=["A", "Q", "M"],
            ),
            InputSpec(
                name="countries",
                label="Countries (ISO3)",
                control=ControlKind.TEXT,
                required=False,
                description="REF_AREA codes separated by commas or spaces, for example USA, GBR (up to 10).",
            ),
            InputSpec(
                name="rest",
                label="Other key dimensions",
                control=ControlKind.TEXT,
                required=False,
                description="The remaining SDMX key positions, dot separated; blank means all values (may be ambiguous).",
            ),
            InputSpec(
                name="key",
                label="Exact SDMX key",
                control=ControlKind.TEXT,
                required=False,
                description="A complete SDMX key. When set it replaces the frequency, country and other-dimension controls.",
            ),
            InputSpec(
                name="start_year",
                label="From year",
                control=ControlKind.NUMBER,
                required=False,
                description="First year shown.",
            ),
            InputSpec(
                name="end_year",
                label="To year",
                control=ControlKind.NUMBER,
                required=False,
                description="Last year shown.",
            ),
        ],
        defaults={"mode": "data", "frequency": "Q", "countries": "USA"},
        provider_chain=ProviderChain(
            primary="oecd",
            fallbacks=[],
            acceptable_modes=[DataMode.LIVE_OFFICIAL, DataMode.CACHED_SNAPSHOT, DataMode.PROVIDER_UNAVAILABLE],
        ),
        caching=CachingPolicy(ttl_seconds=3600, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=["status", "series", "source", "as_of", "sdmx_key"],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        chart_grammar=ChartGrammar(
            kind=ChartKind.TIME_SERIES_LINE,
            x_axis=AxisSpec(type="time", unit="iso8601", label="Period"),
            y_axis=AxisSpec(type="numeric", unit="value", label="Value"),
            panes=[PaneGrammar(name="series", series_kind="line", height_pct=100)],
            overlay_support=False,
            compare_support=False,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="date", label="Period", kind="date", format="yyyy-MM-dd"),
                ColumnSpec(key="value", label="Value", kind="number", format="%.6f"),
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
            "OECD reads the OECD SDMX REST API (sdmx.oecd.org). The key is FREQ, REF_AREA and the other dimensions, dot "
            "separated, and is returned exactly as it was sent. A key that matches several series is an input_error "
            "listing candidate keys; the handler never picks one. Missing observations are null (gaps), never zeros. "
            "The unit is the SDMX UNIT_MEASURE attribute, null when the message does not state it."
        ),
        field_dict={
            "series.observations[].date": FieldDef(unit="iso8601", description="Period start of the observation.", source="provider"),
            "series.observations[].value": FieldDef(description="SDMX value; null marks a gap.", source="provider"),
            "series.unit": FieldDef(description="UNIT_MEASURE attribute; null when not stated.", source="provider"),
            "sdmx_key": FieldDef(description="The SDMX key that was requested.", source="handler"),
            "as_of": FieldDef(unit="iso8601", description="Date of the latest non-null observation.", source="handler"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="oecd_ambiguous_key_lists_candidates",
                description="A key matching several series answers input_error with candidate keys and no values.",
                inputs={"mode": "data", "dataflow": "QNA", "frequency": "Q", "countries": ""},
                assertions=["data_state_input_error_or_ok", "no_values_when_ambiguous"],
            ),
            SemanticTest(
                name="oecd_search_lists_dataflows_with_source",
                description="Search answers dataflow rows with the OECD source named.",
                inputs={"mode": "search", "query": "national accounts"},
                assertions=["results_have_ids", "source_named"],
            ),
        ],
    )


__all__ = ["oecd"]
