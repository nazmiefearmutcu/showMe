"""GOV — Open Government Data (CKAN catalogues, US Treasury, Census ACS, Congress.gov)."""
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


@manifest()
def gov() -> FunctionManifest:
    return FunctionManifest(
        code="GOV",
        name="Open Government Data",
        category=Category.MACRO,
        intent=(
            "Browse public government open data: search CKAN catalogues (data.gov, data.gov.uk, "
            "open.canada.ca, HDX or a custom portal), preview CSV and JSON resources, and read US Treasury "
            "Fiscal Data series, Census ACS state estimates and Congress.gov bills. Missing values stay gaps; "
            "a source without its key says so."
        ),
        asset_classes=[AssetClass.RATE, AssetClass.COMMODITY],
        inputs=[
            InputSpec(
                name="source",
                label="Source",
                control=ControlKind.SELECT,
                required=False,
                description="ckan (catalogues), treasury (US Fiscal Data), census (ACS) or congress (bills, key required).",
                options=["ckan", "treasury", "census", "congress"],
            ),
            InputSpec(
                name="portal",
                label="Portal",
                control=ControlKind.SELECT,
                required=False,
                description="CKAN portal preset, or custom with base_url. Used when source is ckan.",
                options=["data_gov", "data_gov_uk", "open_canada", "hdx", "custom"],
            ),
            InputSpec(
                name="base_url",
                label="Custom CKAN base URL",
                control=ControlKind.TEXT,
                required=False,
                description="https base URL of a CKAN portal, used only when portal is custom.",
            ),
            InputSpec(
                name="view",
                label="View",
                control=ControlKind.SELECT,
                required=False,
                description="datasets (search), organizations (publishers) or humanitarian (HDX preset) for CKAN.",
                options=["datasets", "organizations", "humanitarian"],
            ),
            InputSpec(
                name="country",
                label="HDX location",
                control=ControlKind.TEXT,
                required=False,
                description="HDX location code (ISO3, lower case, for example syr) for the humanitarian view's dataset list.",
            ),
            InputSpec(
                name="group",
                label="HDX curated group",
                control=ControlKind.SELECT,
                required=False,
                description="showMe's curated location set for the humanitarian view's dataset list (an alternative to a location). The counts are HDX's.",
                options=["crisis_watchlist", "sahel", "horn_of_africa", "middle_east", "latin_america"],
            ),
            InputSpec(
                name="theme",
                label="HDX topic",
                control=ControlKind.TEXT,
                required=False,
                description="Optional text filter for the humanitarian view's dataset list, for example cholera.",
            ),
            InputSpec(
                name="query",
                label="Search",
                control=ControlKind.TEXT,
                required=False,
                description="Free-text search across dataset titles, notes and tags (CKAN).",
            ),
            InputSpec(
                name="rows",
                label="Rows",
                control=ControlKind.NUMBER,
                required=False,
                description="CKAN datasets or organisations returned, 1 to 100.",
                min=1,
                max=100,
                step=1,
            ),
            InputSpec(
                name="start",
                label="Offset (HDX datasets)",
                control=ControlKind.NUMBER,
                required=False,
                description="Humanitarian view: index of the first dataset of the location's newest-first list (0 to 10000).",
                min=0,
                max=10000,
                step=1,
            ),
            InputSpec(
                name="resource_url",
                label="Resource URL",
                control=ControlKind.TEXT,
                required=False,
                description="Direct CSV or JSON resource URL to preview as a table (CKAN resource download).",
            ),
            InputSpec(
                name="dataset",
                label="Treasury dataset",
                control=ControlKind.SELECT,
                required=False,
                description="Fiscal Data series: average interest rates or Debt to the Penny.",
                options=["avg_interest_rates", "debt_to_the_penny"],
            ),
            InputSpec(
                name="limit",
                label="Rows (Treasury, Congress)",
                control=ControlKind.NUMBER,
                required=False,
                description="Treasury observations (1 to 500) or Congress bills (1 to 250).",
                min=1,
                max=500,
                step=1,
            ),
            InputSpec(
                name="year",
                label="ACS vintage",
                control=ControlKind.NUMBER,
                required=False,
                description="ACS 5-year vintage, 2009 to 2024 (default 2023). County Business Patterns is published 2017 to 2022 and is clamped to that range.",
                min=2009,
                max=2024,
                step=1,
            ),
            InputSpec(
                name="variable",
                label="ACS variable",
                control=ControlKind.SELECT,
                required=False,
                description="Census ACS table variable: population, median household income, housing units.",
                options=["B01003_001E", "B19013_001E", "B25001_001E"],
            ),
            InputSpec(
                name="preset",
                label="Census dataset",
                control=ControlKind.SELECT,
                required=False,
                description="Census preset: ACS 5-year state estimates, County Business Patterns by NAICS sector, or monthly US trade.",
                options=["acs", "business", "trade"],
            ),
            InputSpec(
                name="naics",
                label="NAICS sector",
                control=ControlKind.SELECT,
                required=False,
                description="County Business Patterns NAICS 2017 sector (preset=business).",
                options=["23", "31-33", "44-45", "52", "54", "62", "72"],
            ),
            InputSpec(
                name="metric",
                label="Business metric",
                control=ControlKind.SELECT,
                required=False,
                description="County Business Patterns metric (preset=business): establishments, paid employees or annual payroll.",
                options=["ESTAB", "EMP", "PAYANN"],
            ),
            InputSpec(
                name="months",
                label="Trade months",
                control=ControlKind.NUMBER,
                required=False,
                description="Monthly trade window length, 3 to 60 months (preset=trade).",
                min=3,
                max=60,
                step=1,
                unit="months",
            ),
        ],
        defaults={
            "source": "ckan",
            "portal": "data_gov",
            "base_url": "",
            "view": "datasets",
            "query": "",
            "rows": 20,
            "start": 0,
            "resource_url": "",
            "dataset": "avg_interest_rates",
            "limit": 60,
            "year": 2023,
            "variable": "B01003_001E",
            "preset": "acs",
            "naics": "72",
            "metric": "ESTAB",
            "months": 12,
        },
        provider_chain=ProviderChain(
            primary="govdata_ckan",
            fallbacks=["us_treasury_fiscal_data", "census_acs", "congress_gov"],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.CACHED_SNAPSHOT,
                DataMode.PROVIDER_UNAVAILABLE,
                DataMode.NOT_CONFIGURED,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=900, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=["status", "source", "as_of"],
            rows=True,
            series=False,
            cards=False,
            warnings=True,
            next_actions=True,
        ),
        methodology=(
            "GOV reads public open-data APIs. CKAN datasets and resources are shown as the portal publishes them; "
            "a resource preview parses at most 2 MB and 200 rows. Treasury values are Fiscal Data as reported. "
            "Census ACS values are 5-year estimates; County Business Patterns counts are annual state figures with suppressed cells as gaps; trade is monthly all-country USD, not seasonally adjusted. Congress bills require a key "
            "(CONGRESS_API_KEY) and show needs_key without it. Failures are reported as provider_unavailable."
        ),
        field_dict={
            "datasets[].resources[].format": FieldDef(description="Publisher resource format.", source="ckan"),
            "datasets[].modified": FieldDef(description="Portal metadata_modified timestamp.", source="ckan"),
            "rows[].value": FieldDef(description="Reported value in the dataset unit; null when missing.", source="treasury_fiscal_data"),
            "states[].value": FieldDef(description="ACS estimate; null when suppressed.", source="census_acs"),
            "rows[].exports": FieldDef(unit="USD", description="All-country US exports for the month; null when unavailable.", source="census_trade"),
            "rows[].imports": FieldDef(unit="USD", description="All-country US imports for the month; null when unavailable.", source="census_trade"),
            "rows[].balance": FieldDef(unit="USD", description="Exports minus imports; null when either side is missing.", source="census_trade"),
            "bills[].latest_action_date": FieldDef(description="Date of the latest bill action.", source="congress_gov"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="gov_ckan_search_returns_datasets",
                description="A CKAN search on data.gov returns datasets with organisation, resources and a link.",
                inputs={"source": "ckan", "portal": "data_gov", "query": "air quality"},
                assertions=["datasets_have_links", "resources_listed"],
            ),
            SemanticTest(
                name="gov_congress_without_key_is_needs_key",
                description="Congress without CONGRESS_API_KEY returns needs_key and no bill rows.",
                inputs={"source": "congress"},
                assertions=["status_needs_key", "no_rows_invented"],
            ),
        ],
    )


__all__ = ["gov"]
