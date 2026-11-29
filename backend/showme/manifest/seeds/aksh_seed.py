"""AKSH — China and Hong Kong endpoint browser (curated keyless Eastmoney and Sina endpoints)."""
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

_ENDPOINT_OPTIONS = [
    "em_kline_daily", "em_kline_weekly", "em_kline_monthly", "em_quote_stock",
    "em_clist_cn_gainers", "em_clist_hk_stocks", "em_clist_cn_indices", "em_northbound_flow",
    "em_rpt_cn_gdp", "em_rpt_cn_cpi", "em_rpt_cn_ppi", "em_rpt_cn_pmi", "em_rpt_cn_m2", "em_rpt_cn_house_price",
    "sina_quote_cn", "sina_kline_cn_daily", "sina_kline_cn_60m", "sina_quote_us", "sina_quote_hk",
    "sina_quote_futures", "sina_quote_fx",
]


@manifest()
def aksh() -> FunctionManifest:
    return FunctionManifest(
        code="AKSH",
        name="China Endpoint Browser",
        category=Category.MACRO,
        intent=(
            "Run one of 21 curated, keyless Eastmoney or Sina endpoints for China and Hong Kong markets: K-lines, "
            "quotes, rankings, Stock Connect flow, China macro reports and Sina quote lines. Parameters are "
            "validated, the request sent is shown, and provider failures are reported as states."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.INDEX, AssetClass.FX, AssetClass.COMMODITY],
        inputs=[
            InputSpec(
                name="endpoint",
                label="Endpoint",
                control=ControlKind.SELECT,
                required=True,
                description="Catalogued endpoint. An empty value returns the catalogue only.",
                options=_ENDPOINT_OPTIONS,
            ),
            InputSpec(
                name="secid",
                label="Market code",
                control=ControlKind.TEXT,
                required=False,
                description="Eastmoney secid for K-line and quote endpoints, for example 1.000001 or 116.00700.",
            ),
            InputSpec(
                name="symbol",
                label="Symbol",
                control=ControlKind.TEXT,
                required=False,
                description="Sina symbol for quote and K-line endpoints, for example sh000001, gb_aapl or hf_CL.",
            ),
            InputSpec(
                name="start",
                label="Start",
                control=ControlKind.TEXT,
                required=False,
                description="K-line start date as YYYY-MM-DD. Empty means one year back.",
            ),
            InputSpec(
                name="end",
                label="End",
                control=ControlKind.TEXT,
                required=False,
                description="K-line end date as YYYY-MM-DD. Empty means today.",
            ),
            InputSpec(
                name="count",
                label="Rows",
                control=ControlKind.NUMBER,
                required=False,
                description="Rows or bars for ranking, report and Sina K-line endpoints, 1 to 100.",
                min=1,
                max=100,
                step=1,
            ),
        ],
        defaults={
            "endpoint": "em_kline_daily",
            "secid": "1.000001",
            "symbol": "sh000001",
            "start": "",
            "end": "",
            "count": 20,
        },
        provider_chain=ProviderChain(
            primary="eastmoney_sina_public",
            fallbacks=[],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.PROVIDER_UNAVAILABLE,
                DataMode.NOT_CONFIGURED,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=300, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "source"],
            rows=True,
            series=False,
            cards=False,
            warnings=True,
            next_actions=False,
        ),
        methodology=(
            "AKSH runs one curated Eastmoney or Sina endpoint with validated parameters. Quote prices are scaled by "
            "the published decimals; Sina quote fields are labelled only where the position is documented, otherwise "
            "kept as field_<index>. Failed or empty answers are states, never zero rows. Units follow the provider."
        ),
        field_dict={
            "rows[]": FieldDef(description="One record per provider row; keys follow the endpoint's columns.", source="eastmoney_sina_public"),
            "request.params": FieldDef(description="Query parameters actually sent after validation.", source="derived"),
            "as_of": FieldDef(description="Latest data date in the answer; null when the provider gives none.", source="eastmoney_sina_public"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=False, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="aksh_catalogue_without_endpoint_makes_no_request",
                description="An empty endpoint returns the 21-endpoint catalogue and no rows.",
                inputs={"endpoint": ""},
                assertions=["catalogue_has_21_endpoints", "no_rows"],
            ),
        ],
    )


__all__ = ["aksh"]
