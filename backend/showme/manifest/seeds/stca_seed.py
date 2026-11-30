"""STCA - Statistics Canada: GDP, CPI, labour force and housing starts from the keyless WDS.

Modes: series (a preset with a province, a vector id, or a table with member filters),
find (vector finder over table dimension members, for example "36-10-0104 Ontario"),
cube (a table's dimensions and members for the filter pickers) and presets. Every
result names its table, vector and source, and the date of its last observation;
a missing value is a gap, never zero.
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

_PRESET_KEYS = [
    "statcan-cpi", "statcan-gdp", "statcan-gdp-provincial",
    "statcan-labour-force", "statcan-housing-starts",
]
_PROVINCE_OPTIONS = [
    "Canada", "Newfoundland and Labrador", "Prince Edward Island", "Nova Scotia",
    "New Brunswick", "Quebec", "Ontario", "Manitoba", "Saskatchewan", "Alberta",
    "British Columbia", "Yukon", "Northwest Territories", "Nunavut",
]


@manifest()
def stca() -> FunctionManifest:
    return FunctionManifest(
        code="STCA",
        name="Statistics Canada",
        category=Category.MACRO,
        intent=(
            "Show Canadian GDP, CPI, labour force and housing starts by province from Statistics Canada, "
            "with the table and vector ids behind every number, and a finder over table members."
        ),
        asset_classes=[],
        inputs=[
            InputSpec(
                name="mode",
                label="View",
                control=ControlKind.SELECT,
                required=False,
                description="series for one vector or a table with filters, find to search a table's members for vectors, cube to list a table's dimensions and members, presets to list the starting points.",
                options=["series", "find", "cube", "presets"],
            ),
            InputSpec(
                name="preset",
                label="Series",
                control=ControlKind.SELECT,
                required=False,
                description="A curated Statistics Canada series. Ignored when a vector id is given.",
                options=_PRESET_KEYS,
            ),
            InputSpec(
                name="province",
                label="Province",
                control=ControlKind.SELECT,
                required=False,
                description="Province or Canada. Only series with province vectors accept a province other than Canada.",
                options=_PROVINCE_OPTIONS,
            ),
            InputSpec(
                name="vector",
                label="Vector id",
                control=ControlKind.TEXT,
                required=False,
                description="A Statistics Canada vector number such as v41690973. Overrides the preset.",
            ),
            InputSpec(
                name="table",
                label="Table number",
                control=ControlKind.TEXT,
                required=False,
                description="A Statistics Canada table number such as 14-10-0287 (labour force by sex and age). With filters it builds the series from table members; for mode cube it lists the dimensions.",
            ),
            InputSpec(
                name="filters",
                label="Member filters",
                control=ControlKind.TEXT,
                required=False,
                description="Member choices for the table, as 'Dimension = Member; Dimension = Member', for example 'Sex = Females; Age group = 25 to 54 years'. Dimensions not named take the table's first member, and the answer says which.",
            ),
            InputSpec(
                name="date_range",
                label="Date Range",
                control=ControlKind.DATE_RANGE,
                required=False,
                description="Window ending today: 1Y to 50Y, or MAX.",
                options=["1Y", "3Y", "5Y", "10Y", "20Y", "50Y", "MAX"],
            ),
            InputSpec(
                name="query",
                label="Table search",
                control=ControlKind.TEXT,
                required=False,
                description="For mode find: a table number and member words, for example '36-10-0104 Ontario'.",
            ),
        ],
        defaults={"mode": "series", "preset": "statcan-gdp", "province": "Canada", "date_range": "10Y"},
        provider_chain=ProviderChain(
            primary="statcan",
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
            x_axis=AxisSpec(type="time", unit="iso8601", label="Period"),
            y_axis=AxisSpec(type="numeric", unit="value", label="Value"),
            panes=[PaneGrammar(name="series", series_kind="line", height_pct=100)],
            overlay_support=False,
            compare_support=False,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="date", label="Period", kind="date", format="yyyy-MM-dd"),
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
            "STCA reads the Statistics Canada WDS (keyless). A vector's table number and coordinate come from "
            "getSeriesInfoFromVector; member names come from the table cube metadata. The finder searches a "
            "table's dimension members and resolves each match to a vector through its coordinate, leaving out "
            "any match the WDS cannot resolve. Missing periods are null, never zero. The WDS answers the latest "
            "600 periods, so older history beyond that is not shown."
        ),
        field_dict={
            "series.observations[].date": FieldDef(unit="iso8601", description="Reference period start.", source="provider"),
            "series.observations[].value": FieldDef(description="Provider value; null marks a gap.", source="provider"),
            "table": FieldDef(description="Statistics Canada table number, for example 36-10-0104.", source="provider"),
            "vector": FieldDef(description="Vector id the series reads.", source="provider"),
            "as_of": FieldDef(unit="iso8601", description="Date of the latest non-null observation.", source="handler"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="stca_presets_list_statcan_vectors",
                description="Every preset names a Statistics Canada vector and the presets mode answers without the network.",
                inputs={"mode": "presets"},
                assertions=["presets_non_empty", "every_preset_has_vector"],
            ),
            SemanticTest(
                name="stca_unknown_province_is_input_error",
                description="A province a series does not carry answers input_error, never a value.",
                inputs={"mode": "series", "preset": "statcan-cpi", "province": "Ontario"},
                assertions=["data_state_input_error", "series_null"],
            ),
            SemanticTest(
                name="stca_gaps_are_null_not_zero",
                description="A missing vector value in the provider answer is null in the observation list.",
                inputs={"mode": "series", "preset": "statcan-cpi"},
                assertions=["missing_values_are_null"],
            ),
        ],
    )


__all__ = ["stca"]
