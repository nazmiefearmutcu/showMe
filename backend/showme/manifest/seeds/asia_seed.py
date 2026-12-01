"""ASIA — Asia Markets (China A-share and Hong Kong, keyless public endpoints).

Every declared input is read by ``showme.engine.functions.screen.asia``; the
offline truth audit fails on a control the handler ignores.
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
def asia() -> FunctionManifest:
    return FunctionManifest(
        code="ASIA",
        name="Asia Markets",
        category=Category.SCREENING,
        intent=(
            "Read China A-share and Hong Kong markets without a login: realtime boards, Stock Connect "
            "and margin flows, single-stock fund flow, industry and concept boards, top holders, financial "
            "summaries, popularity ranking, regional equity baskets and a raw endpoint explorer."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.ETF],
        inputs=[
            InputSpec(
                name="view",
                label="View",
                control=ControlKind.SELECT,
                required=True,
                description="Which Asia panel to load.",
                options=["board", "flows", "boards", "company", "hot", "baskets", "explorer"],
            ),
            InputSpec(
                name="market",
                label="Market",
                control=ControlKind.SELECT,
                required=False,
                description="Listing market for the board view.",
                options=["CN", "HK"],
            ),
            InputSpec(
                name="sort",
                label="Sort",
                control=ControlKind.SELECT,
                required=False,
                description="Ranking key for the board view (top N by this key).",
                options=["turnover", "change", "volume"],
            ),
            InputSpec(
                name="flow",
                label="Flow",
                control=ControlKind.SELECT,
                required=False,
                description="Flow dataset for the flows view.",
                options=["hsgt", "margin", "fund_flow"],
            ),
            InputSpec(
                name="board_kind",
                label="Board type",
                control=ControlKind.SELECT,
                required=False,
                description="Board family for the boards view.",
                options=["industry", "concept"],
            ),
            InputSpec(
                name="board",
                label="Board code",
                control=ControlKind.TEXT,
                required=False,
                description="Board code (BKxxxx) to list its constituents.",
            ),
            InputSpec(
                name="symbol",
                label="Symbol",
                control=ControlKind.TEXT,
                required=False,
                description="A-share code (600519, 000001) for fund flow, holders and financials.",
            ),
            InputSpec(
                name="basket",
                label="Basket",
                control=ControlKind.SELECT,
                required=False,
                description="Regional or index basket for the baskets view (djia = Dow 30 roster, ndx = Nasdaq-100 curated subset); all quotes every basket, catalog lists members without quotes.",
                options=["india", "china_adr", "japan", "korea", "hong_kong", "us_megacaps", "djia", "ndx", "all", "catalog"],
            ),
            InputSpec(
                name="endpoint",
                label="Endpoint",
                control=ControlKind.TEXT,
                required=False,
                description="Explorer endpoint id; empty lists the catalogue.",
            ),
            InputSpec(
                name="region",
                label="Region",
                control=ControlKind.SELECT,
                required=False,
                description="Explorer region filter by exchange suffix: CN A, CN B (B-shares), HK or US; ALL keeps every row.",
                options=["ALL", "CN A", "CN B", "HK", "US"],
            ),
            InputSpec(
                name="days",
                label="Days",
                control=ControlKind.NUMBER,
                required=False,
                description="Trading days of history for flows.",
                min=5,
                max=120,
                step=1,
                unit="days",
            ),
            InputSpec(
                name="limit",
                label="Rows",
                control=ControlKind.NUMBER,
                required=False,
                description="Maximum rows for ranking and list views.",
                min=5,
                max=100,
                step=5,
            ),
        ],
        defaults={
            "view": "board",
            "market": "CN",
            "sort": "turnover",
            "flow": "hsgt",
            "board_kind": "industry",
            "basket": "india",
            "days": 20,
            "limit": 50,
        },
        provider_chain=ProviderChain(
            primary="eastmoney_public",
            fallbacks=["quote_service"],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.DELAYED_REFERENCE,
                DataMode.CACHED_SNAPSHOT,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=60, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "view", "as_of", "source"],
            rows=True,
            series=False,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="symbol", label="Symbol", kind="text"),
                ColumnSpec(key="name", label="Name", kind="text"),
                ColumnSpec(key="last", label="Last", kind="number", format="%.2f"),
                ColumnSpec(key="change_pct", label="Chg %", kind="percent", format="%.2f"),
                ColumnSpec(key="turnover", label="Turnover", kind="number", format="%.0f"),
            ],
            sortable=True,
            filterable=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="status", label="Status", kind="badge"),
                CardSlot(key="view", label="View", kind="badge"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "ASIA reads public Eastmoney endpoints (quote lists, fund-flow klines, the datacenter report API "
            "and the popularity ranking) directly over HTTPS, with no key and no new dependency. Bare codes "
            "resolve to Yahoo-style suffixes by exchange digit range (.SS, .SZ, .BJ, .HK); ambiguous codes are "
            "refused. Regional baskets are curated short lists quoted through the keyless quote service. "
            "Unreachable or changed endpoints are named provider states; missing values are gaps, never zeros."
        ),
        field_dict={
            "rows[].symbol": FieldDef(description="Ticker with exchange suffix.", source="eastmoney"),
            "rows[].change_pct": FieldDef(unit="%", description="Percentage change on the day.", source="eastmoney"),
            "rows[].turnover": FieldDef(description="Traded value in the listing currency.", source="eastmoney"),
            "rows[].main_net": FieldDef(unit="CNY", description="Main order net inflow for the day.", source="eastmoney"),
            "rows[].financing_balance": FieldDef(unit="CNY", description="Margin financing balance.", source="eastmoney"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="asia_unknown_endpoint_is_input_error",
                description="endpoint=not_a_thing returns input_error with no rows and no synthetic values.",
                inputs={"view": "explorer", "endpoint": "not_a_thing"},
                assertions=["status_equals_input_error", "rows_is_empty_array"],
            ),
            SemanticTest(
                name="asia_fund_flow_refuses_hong_kong_symbol",
                description="flow=fund_flow with a Hong Kong code is input_error, not a Yahoo-style guess.",
                inputs={"view": "flows", "flow": "fund_flow", "symbol": "700"},
                assertions=["status_equals_input_error", "rows_is_empty_array"],
            ),
        ],
    )


__all__ = ["asia"]
