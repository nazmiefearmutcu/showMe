"""DEXP - Data Explorer: one normalised macro series from many official providers.

Modes: fetch (a preset or provider plus series id), presets, providers (key
state), search (free text) and datasets (DBnomics provider, dataset, series).
Every panel names its source and the date of its last observation; a missing
provider key or a rate limit is a named state, never placeholder data.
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

_PROVIDER_CODES = [
    "dbnomics", "ecb", "worldbank", "eurostat", "bls",
    "fred", "ons", "statcan", "bcb", "eia",
    "ilostat", "unesco", "owid", "wto",
]
_PRESET_KEYS = [
    "ecb-dfr", "ecb-mro", "ecb-hicp", "ecb-gdp-growth", "ecb-unemployment",
    "wb-gdp-usd", "wb-cpi-yoy", "wb-population",
    "es-gdp-growth", "es-unemployment", "es-hicp", "es-population",
    "bls-unemployment", "bls-payrolls", "bls-lfpr", "bls-cpi", "bls-cpi-sa",
    "fred-cpi", "fred-unemployment", "fred-gdp-real",
    "fred-dff", "fred-dtb3", "fred-dgs2", "fred-dgs5", "fred-dgs10", "fred-dgs30",
    "fred-cb-gbp-sonia", "fred-cb-jpy-policy", "fred-cb-try-discount",
    "ons-gdp", "ons-cpi", "ons-unemployment",
    "statcan-cpi", "statcan-gdp", "statcan-gdp-provincial",
    "statcan-labour-force", "statcan-housing-starts",
    "bcb-selic-target", "bcb-ipca", "bcb-usd",
    "eia-henry-hub", "eia-wti", "eia-gas-storage",
    "ilo-unemployment", "ilo-lfpr",
    "unesco-primary-completion", "unesco-adult-literacy", "unesco-edu-spend",
    "owid-life-expectancy", "owid-co2-per-capita",
    "wb-health-spend", "wb-life-expectancy", "wb-under5-mortality", "wb-physicians",
    "wto-merchandise-trade",
]


@manifest()
def dexp() -> FunctionManifest:
    return FunctionManifest(
        code="DEXP",
        name="Data Explorer",
        category=Category.MACRO,
        intent=(
            "Browse and chart official macro series from fourteen sources (DBnomics, ECB, World Bank, "
            "Eurostat, BLS, FRED, ONS, Statistics Canada, BCB, EIA, ILOSTAT, UNESCO UIS, OWID, WTO) "
            "as one normalised series, with a World Bank country list and rank."
        ),
        asset_classes=[],
        inputs=[
            InputSpec(
                name="mode",
                label="View",
                control=ControlKind.SELECT,
                required=False,
                description="fetch one series, list presets, check provider keys, search, browse DBnomics, list World Bank countries, or rank a country on a World Bank indicator.",
                options=["fetch", "presets", "providers", "search", "datasets", "countries", "rank"],
            ),
            InputSpec(
                name="preset",
                label="Preset",
                control=ControlKind.SELECT,
                required=False,
                description="A curated series. When set, it overrides provider and series id.",
                options=_PRESET_KEYS,
            ),
            InputSpec(
                name="provider",
                label="Provider",
                control=ControlKind.SELECT,
                required=False,
                description="Source of the series. Each provider states its series id format.",
                options=_PROVIDER_CODES,
            ),
            InputSpec(
                name="series_id",
                label="Series id",
                control=ControlKind.TEXT,
                required=False,
                description=(
                    "Provider code: DBnomics PROVIDER/DATASET/SERIES, ECB FLOW/KEY, World Bank indicator, "
                    "Eurostat dataset, BLS id, FRED id, ONS CDID/DATASET, StatCan vector, BCB SGS code, EIA id, "
                    "ILOSTAT DATAFLOW/KEY, UNESCO UIS indicator, OWID grapher slug, WTO INDICATOR/REPORTER."
                ),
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
                label="Search",
                control=ControlKind.TEXT,
                required=False,
                description="Words to search for in mode search (at least two characters).",
            ),
            InputSpec(
                name="dbn_provider",
                label="DBnomics provider",
                control=ControlKind.TEXT,
                required=False,
                description="DBnomics provider code (for example IMF, OECD, BIS, ILO) for search or the dataset browser.",
            ),
            InputSpec(
                name="dbn_dataset",
                label="DBnomics dataset",
                control=ControlKind.TEXT,
                required=False,
                description="DBnomics dataset code under dbn_provider, to list its series.",
            ),
            InputSpec(
                name="country",
                label="Country",
                control=ControlKind.TEXT,
                required=False,
                description="ISO3 country code (for example USA or WLD; OWID_WRL for the OWID world entity). Used by the worldbank, ilostat, unesco and owid providers.",
            ),
            InputSpec(
                name="filters",
                label="Filters",
                control=ControlKind.TEXT,
                required=False,
                description="Eurostat dimension filters, for example geo=DE,unit=PC_ACT. Each open dimension must be filtered.",
            ),
        ],
        defaults={"mode": "fetch", "date_range": "10Y"},
        provider_chain=ProviderChain(
            primary="dbnomics",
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
            overlay_support=True,
            compare_support=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="date", label="Date", kind="date", format="yyyy-MM-dd"),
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
            "DEXP normalises every provider answer to {id, title, unit, frequency, source, observations:[{date, value}]}. "
            "Provider period labels (monthly, quarterly, annual, SDMX, JSON-stat, BLS periods) map to ISO period starts; "
            "a label that cannot be read is dropped and counted in dropped_rows. A missing provider value is null: "
            "gaps are never zeros, and no value is estimated or filled. Cards: latest value, change on the previous "
            "value, and change against the value one year earlier (within 45 days of the same date, otherwise null). "
            "Keys for BLS (BLS_API_KEY), FRED search (FRED_API_KEY) and EIA (EIA_API_KEY) are optional or required as "
            "the providers state; without them the explorer returns a key_missing state with the next action. "
            "Responses are cached on disk with a TTL (1 hour for observations, 6 hours for search, a day or a week for catalogues)."
        ),
        field_dict={
            "series.observations[].date": FieldDef(unit="iso8601", description="Period start of the observation.", source="provider"),
            "series.observations[].value": FieldDef(description="Provider value; null marks a gap.", source="provider"),
            "series.unit": FieldDef(description="Unit as the provider states it; null when not stated.", source="provider"),
            "series.frequency": FieldDef(description="Provider frequency, or inferred from the date spacing.", source="provider"),
            "as_of": FieldDef(unit="iso8601", description="Date of the latest non-null observation.", source="handler"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="dexp_fetch_fred_keyless_returns_observations",
                description="Fetching FRED DGS10 without a key returns observations from the keyless CSV.",
                inputs={"mode": "fetch", "provider": "fred", "series_id": "DGS10"},
                assertions=["status_ok", "observations_non_empty", "source_names_fred"],
            ),
            SemanticTest(
                name="dexp_missing_key_is_named_state",
                description="EIA without EIA_API_KEY answers key_missing, never a value.",
                inputs={"mode": "fetch", "provider": "eia", "series_id": "RNGWHHD"},
                assertions=["data_state_key_missing", "series_null"],
            ),
            SemanticTest(
                name="dexp_gaps_are_null_not_zero",
                description="A missing value in the provider answer is null in the observation list.",
                inputs={"mode": "fetch", "provider": "worldbank", "series_id": "NY.GDP.MKTP.CD", "country": "USA"},
                assertions=["missing_values_are_null"],
            ),
            SemanticTest(
                name="dexp_presets_list_has_sources",
                description="Every preset names a provider that the explorer serves.",
                inputs={"mode": "presets"},
                assertions=["presets_non_empty", "every_preset_has_provider"],
            ),
        ],
    )


__all__ = ["dexp"]
