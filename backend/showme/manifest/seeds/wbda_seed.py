"""WBDA - World Bank indicator explorer: any indicator for up to six countries.

Modes: series (one indicator, a 5, 10, 20 or 50 year preset or a custom year
window, latest value and rank per country), indicators (searchable catalogue)
and countries (searchable country list). A missing year is a gap, never zero;
a country the provider cannot answer is a named state for that country only.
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
def wbda() -> FunctionManifest:
    return FunctionManifest(
        code="WBDA",
        name="World Bank Explorer",
        category=Category.MACRO,
        intent=(
            "Search any World Bank indicator and country, compare up to six countries on one chart, "
            "and read the latest value and its rank among countries in that year."
        ),
        asset_classes=[],
        inputs=[
            InputSpec(
                name="mode",
                label="View",
                control=ControlKind.SELECT,
                required=False,
                description="series for one indicator and countries, indicators to search the catalogue, countries to search the country list.",
                options=["series", "indicators", "countries"],
            ),
            InputSpec(
                name="indicator",
                label="Indicator",
                control=ControlKind.TEXT,
                required=False,
                description="World Bank indicator code, for example NY.GDP.MKTP.CD or SP.POP.TOTL.",
            ),
            InputSpec(
                name="countries",
                label="Countries",
                control=ControlKind.TEXT,
                required=False,
                description="Up to six ISO3 codes, comma separated, for example USA,DEU,CHN.",
            ),
            InputSpec(
                name="years",
                label="Years",
                control=ControlKind.SELECT,
                required=False,
                description="Year preset: the current year back 5, 10, 20 or 50 years, or custom with a start and end year.",
                options=["5", "10", "20", "50", "custom"],
            ),
            InputSpec(
                name="start_year",
                label="Start year",
                control=ControlKind.NUMBER,
                required=False,
                description="First year of a custom window (1960 or later).",
            ),
            InputSpec(
                name="end_year",
                label="End year",
                control=ControlKind.NUMBER,
                required=False,
                description="Last year of a custom window (not after the current year).",
            ),
            InputSpec(
                name="query",
                label="Search",
                control=ControlKind.TEXT,
                required=False,
                description="Words to search for in mode indicators or countries (at least two characters).",
            ),
        ],
        defaults={"mode": "series", "indicator": "NY.GDP.MKTP.CD", "countries": "USA", "years": "10"},
        provider_chain=ProviderChain(
            primary="worldbank",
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
            x_axis=AxisSpec(type="time", unit="iso8601", label="Year"),
            y_axis=AxisSpec(type="numeric", unit="value", label="Value"),
            panes=[PaneGrammar(name="series", series_kind="line", height_pct=100)],
            overlay_support=True,
            compare_support=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="date", label="Year", kind="date", format="yyyy"),
                ColumnSpec(key="values", label="Value by country", kind="number", format="%.4f"),
            ],
            sortable=True,
            filterable=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="latest", label="Latest", kind="big_number", unit="value"),
                CardSlot(key="rank", label="Rank", kind="big_number", unit="value"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "WBDA reads the World Bank Indicators API (keyless). Each country's observations come from its own "
            "indicator request for the chosen window; a year the World Bank does not report is null, never zero. "
            "The rank is the country's position among real countries (aggregates excluded) that report a value in "
            "the same year, highest value first; it names how many countries were compared. Years are the current "
            "year back N years (the DEXP window), or a custom start and end year up to 100 years. The recession periods "
            "come from FRED USREC through the keyless fredgraph CSV; when USREC cannot be read they are reported as "
            "unavailable, never estimated."
        ),
        field_dict={
            "series[].observations[].date": FieldDef(unit="iso8601", description="Period start of the observation (a year).", source="provider"),
            "series[].observations[].value": FieldDef(description="Provider value; null marks a gap.", source="provider"),
            "indicator.unit": FieldDef(description="Unit as the World Bank states it; null when not stated.", source="provider"),
            "countries[].rank": FieldDef(description="Rank among real countries in the latest year; highest value is rank 1.", source="handler"),
            "as_of": FieldDef(unit="iso8601", description="Date of the latest non-null observation across the countries.", source="handler"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="wbda_rejects_more_than_six_countries",
                description="Comparing more than six countries is an input_error, never a partial chart.",
                inputs={"mode": "series", "indicator": "NY.GDP.MKTP.CD", "countries": "USA,DEU,CHN,JPN,GBR,FRA,ITA"},
                assertions=["data_state_input_error", "series_empty"],
            ),
            SemanticTest(
                name="wbda_gaps_are_null_not_zero",
                description="A missing World Bank value is null in the observation list.",
                inputs={"mode": "series", "indicator": "NY.GDP.MKTP.CD", "countries": "USA", "years": "5"},
                assertions=["missing_values_are_null"],
            ),
            SemanticTest(
                name="wbda_indicator_search_names_source",
                description="The indicator catalogue search returns rows that name their source and unit.",
                inputs={"mode": "indicators", "query": "gdp"},
                assertions=["results_name_source"],
            ),
        ],
    )


__all__ = ["wbda"]
