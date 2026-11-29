"""TAXR — Tax-Year Realized Report (local ledger).

Lists the sales recorded in the local tax-lot ledger for one year, the short and
long term realized P&L split, and wash-sale flags on loss sales (a ledger lot of
the same symbol within 30 days). Informational only, not tax advice.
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
    AlertingSpec,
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
def taxr() -> FunctionManifest:
    return FunctionManifest(
        code="TAXR",
        name="Tax-Year Realized Report",
        category=Category.PORTFOLIO,
        intent=(
            "Realized gains and losses for one tax year from the local tax-lot ledger, with "
            "the short and long term split, each sale, and a wash-sale flag on loss sales. "
            "Informational only."
        ),
        asset_classes=[
            AssetClass.EQUITY,
            AssetClass.ETF,
            AssetClass.CRYPTO,
        ],
        inputs=[
            InputSpec(
                name="year",
                label="Tax year",
                control=ControlKind.NUMBER,
                required=False,
                description="Calendar year (UTC). Empty means the current year.",
                min=1970,
                max=2100,
                step=1,
            ),
        ],
        defaults={},
        provider_chain=ProviderChain(
            primary="internal",
            fallbacks=[],
            acceptable_modes=[DataMode.CACHED_SNAPSHOT, DataMode.NOT_CONFIGURED],
        ),
        caching=CachingPolicy(ttl_seconds=0, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["rows", "count", "short", "long", "methodology"],
            rows=True,
            series=False,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        chart_grammar=None,
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="sold_at", label="Sold", kind="text"),
                ColumnSpec(key="symbol", label="Symbol", kind="text"),
                ColumnSpec(key="quantity", label="Quantity", kind="number", format="%.6g"),
                ColumnSpec(key="proceeds", label="Proceeds", kind="currency", unit="ccy", format="%.2f"),
                ColumnSpec(key="cost_basis", label="Cost basis", kind="currency", unit="ccy", format="%.2f"),
                ColumnSpec(key="realized_pnl", label="Realized P&L", kind="currency", unit="ccy", format="%.2f"),
                ColumnSpec(key="term", label="Term", kind="text"),
                ColumnSpec(key="wash_sale_flag", label="Wash-sale flag", kind="text"),
            ],
            sortable=True,
            filterable=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="total_pnl", label="Realized P&L", kind="kpi"),
                CardSlot(key="wash_sale_flagged", label="Wash-sale flags", kind="kpi"),
            ],
        ),
        methodology=(
            "TAXR reads the sales recorded in the local tax-lot ledger for the chosen UTC year. "
            "Realized P&L is sale proceeds minus the matched ledger cost basis (FIFO, LIFO, HIFO "
            "or specific lots, as the sale was recorded). Short term is held below the long-term "
            "threshold (365 days by default). A loss sale is flagged when a ledger lot of the same "
            "symbol was opened within 30 days before or after the sale. The flag is a check of the "
            "ledger only and is not a tax determination."
        ),
        field_dict={
            "rows[].realized_pnl": FieldDef(description="Proceeds minus matched cost basis.", source="local_ledger"),
            "rows[].wash_sale_flag": FieldDef(description="True, False, or null (not a loss sale).", source="computed"),
            "short": FieldDef(description="Short-term realized totals: pnl, qty, n.", source="local_ledger"),
            "long": FieldDef(description="Long-term realized totals: pnl, qty, n.", source="local_ledger"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=AlertingSpec(
            conditions=[],
            delivery=["log"],
        ),
        semantic_tests=[
            SemanticTest(
                name="taxr_reports_local_ledger_source",
                description="The report names the local ledger as its only source.",
                inputs={"year": 2026},
                assertions=["sources == ['local_tax_lot_ledger']"],
            ),
            SemanticTest(
                name="taxr_empty_year_is_status_empty",
                description="A year with no sales returns status=empty and no rows.",
                inputs={"year": 1971},
                assertions=["status == 'empty'", "rows == []"],
            ),
        ],
    )


__all__ = ["taxr"]
