"""EUST - Eurostat indicators by country: GDP growth, unemployment, HICP inflation, population.

Keyless Eurostat dissemination API (JSON-stat). One indicator and frequency,
up to five countries or aggregates side by side. Each country reports its own
dataset code and filter string, and a failing country is a named state.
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


@manifest()
def eust() -> FunctionManifest:
    return FunctionManifest(
        code="EUST",
        name="Eurostat Indicators",
        category=Category.MACRO,
        intent=(
            "Eurostat GDP growth, unemployment, HICP inflation and population for the EU, the euro area "
            "and member states, with frequency choice and up to five countries side by side."
        ),
        asset_classes=[],
        inputs=[
            InputSpec(
                name="indicator",
                label="Indicator",
                control=ControlKind.SELECT,
                required=False,
                description="gdp_growth (chain-linked volumes, % change), unemployment (15-74), hicp (all-items inflation) or population (1 January).",
                options=["gdp_growth", "unemployment", "hicp", "population"],
            ),
            InputSpec(
                name="freq",
                label="Frequency",
                control=ControlKind.SELECT,
                required=False,
                description="A (annual), Q (quarterly) or M (monthly). Each indicator offers the frequencies Eurostat publishes for it.",
                options=["A", "Q", "M"],
            ),
            InputSpec(
                name="geos",
                label="Countries",
                control=ControlKind.TEXT,
                required=False,
                description="Comma-separated Eurostat geo codes, at most five: EU27_2020, EA21 (euro area), DE, FR, IT, ES, NL, PL, SE and others. HICP uses EA20 for the euro area.",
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
        defaults={"indicator": "gdp_growth", "freq": "Q", "geos": "EU27_2020,DE", "date_range": "10Y"},
        provider_chain=ProviderChain(
            primary="eurostat",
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
            rows=False,
            series=True,
            cards=False,
            warnings=True,
            next_actions=True,
        ),
        chart_grammar=ChartGrammar(
            kind=ChartKind.TIME_SERIES_LINE,
            x_axis=AxisSpec(type="time", unit="iso8601", label="Period"),
            y_axis=AxisSpec(type="numeric", unit="value", label="Value"),
            panes=[PaneGrammar(name="series", series_kind="line", height_pct=100)],
            overlay_support=True,
            compare_support=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="date", label="Period", kind="date", format="yyyy-MM-dd"),
                ColumnSpec(key="value", label="Value", kind="number", format="%.3f"),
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
            "EUST reads the Eurostat dissemination API (JSON-stat 2.0) with one dataset per indicator and frequency, "
            "fixed dimensions and one geo per request. Each series names its dataset code and filter string. "
            "Gaps in Eurostat (':' or missing values) are null, never zero. A country that fails or has no numeric "
            "values is reported with its own named state; the other countries still answer. "
            "HICP for the euro area is the EA20 aggregate; EA21 is mapped to it and the note says so."
        ),
        field_dict={
            "series[].observations[].date": FieldDef(unit="iso8601", description="Period start of the observation.", source="provider"),
            "series[].observations[].value": FieldDef(description="Eurostat value; null marks a gap.", source="provider"),
            "series[].filter_string": FieldDef(description="Eurostat dimension filters used for this country.", source="handler"),
            "series[].dataset": FieldDef(description="Eurostat dataset code.", source="handler"),
            "as_of": FieldDef(unit="iso8601", description="Latest period with a numeric value across the countries.", source="handler"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="eust_gdp_growth_default_returns_series",
                description="The default GDP growth view returns one series per requested country with a dataset code.",
                inputs={"indicator": "gdp_growth", "freq": "Q", "geos": "EU27_2020,DE"},
                assertions=["status_ok", "series_per_country", "dataset_code_present"],
            ),
            SemanticTest(
                name="eust_too_many_countries_is_input_error",
                description="More than five countries is an input error, never a silent cut.",
                inputs={"indicator": "gdp_growth", "geos": "DE,FR,IT,ES,NL,PL"},
                assertions=["data_state_input_error"],
            ),
            SemanticTest(
                name="eust_unsupported_frequency_is_input_error",
                description="Population is published annually only; a monthly request is an input error.",
                inputs={"indicator": "population", "freq": "M"},
                assertions=["data_state_input_error"],
            ),
        ],
    )


__all__ = ["eust"]
