"""BISD — BIS statistics by country (credit, property prices, debt securities).

Keyless BIS bulk statistics: one dataset per call, one area code, from a chosen
year. Periods with no published value are gaps (null). The series key, title and
unit are reported exactly as the BIS file publishes them.
"""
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
    CardSchema,
    CardSlot,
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
def bisd() -> FunctionManifest:
    return FunctionManifest(
        code="BISD",
        name="BIS Statistics",
        category=Category.MACRO,
        intent=(
            "Show Bank for International Settlements statistics for one country: credit to the private"
            " non-financial sector, residential property prices and debt securities outstanding, with the"
            " BIS dataset id, series key and unit so the figure can be traced."
        ),
        asset_classes=[AssetClass.RATE, AssetClass.BOND],
        inputs=[
            InputSpec(
                name="dataset",
                label="BIS dataset",
                control=ControlKind.SELECT,
                required=True,
                description="credit (private non-financial credit, % of GDP), property_prices (real residential), debt_securities (outstanding).",
                options=["credit", "property_prices", "debt_securities"],
            ),
            InputSpec(
                name="country",
                label="Area code",
                control=ControlKind.TEXT,
                required=True,
                description="BIS area code, for example US, GB, JP, DE or XM for the euro area.",
            ),
            InputSpec(
                name="from_year",
                label="From year",
                control=ControlKind.NUMBER,
                required=False,
                description="First calendar year to show, 1940 to 2100. Default 2000.",
                min=1940,
                max=2100,
                step=1,
                unit="year",
            ),
        ],
        defaults={
            "dataset": "credit",
            "country": "US",
            "from_year": 2000,
        },
        provider_chain=ProviderChain(
            primary="bis_bulk_statistics",
            fallbacks=["cached_snapshot"],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.CACHED_SNAPSHOT,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=21600, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=["rows", "series_key", "unit", "data_mode"],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=False,
        ),
        chart_grammar=None,
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="period", label="Period", kind="text", width_hint=96),
                ColumnSpec(key="value", label="Value", kind="number"),
            ],
            sortable=True,
            filterable=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="latest_value", label="Latest", kind="big_number"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
                CardSlot(key="data_mode", label="Mode", kind="mode_pill"),
            ],
        ),
        methodology=(
            "BISD reads one BIS bulk statistics file per dataset (data.bis.org). It selects the first series"
            " whose area code and dimension codes match the dataset filter and returns its periods from"
            " from_year. A period with no published value is a gap (null), never zero. The series key, title"
            " and unit come from the file. The zip is cached for six hours on disk."
        ),
        formula_dict={},
        field_dict={
            "rows[].period": FieldDef(description="BIS period label (YYYY, YYYY-MM or YYYY-Qn).", source="bis_bulk_statistics"),
            "rows[].value": FieldDef(description="Published value in the stated unit; null when missing.", source="bis_bulk_statistics"),
            "series_key": FieldDef(description="BIS series key of the selected series.", source="bis_bulk_statistics"),
            "unit": FieldDef(description="Unit of measure as published by BIS.", source="bis_bulk_statistics"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="bisd_credit_returns_series_with_key",
                description="The credit dataset for a known area returns a series key and its unit.",
                inputs={"dataset": "credit", "country": "US"},
                assertions=["series_key_present", "unit_present"],
            ),
            SemanticTest(
                name="bisd_unknown_dataset_is_input_error",
                description="An unknown dataset id is an input error and no feed is read.",
                inputs={"dataset": "not_a_dataset"},
                assertions=["status_equals_input_error"],
            ),
            SemanticTest(
                name="bisd_missing_period_is_gap",
                description="A period with no published value is a null row, never zero.",
                inputs={"dataset": "property_prices", "country": "US"},
                assertions=["missing_values_are_null"],
            ),
        ],
    )


__all__ = ["bisd"]
