"""PMAC — Portfolio Macro Sensitivity.

Univariate regressions of the book's monthly return on monthly changes in CPI,
unemployment, the 10-year Treasury yield and the high-yield credit spread (FRED
keyless CSV). Reports coefficient, t-statistic, R-squared and the overlap in
months. A historical association only: no forecast, no scenario impact.
"""
from __future__ import annotations

from ..enums import (
    AssetClass,
    Category,
    DataMode,
)
from ..registry import manifest
from ..spec import (
    AlertingSpec,
    CachingPolicy,
    CardSchema,
    ColumnSpec,
    FieldDef,
    FunctionManifest,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
    TableSchema,
)


@manifest()
def pmac() -> FunctionManifest:
    return FunctionManifest(
        code="PMAC",
        name="Portfolio Macro Sensitivity",
        category=Category.PORTFOLIO,
        intent=(
            "Sensitivity of the local book's monthly return to CPI, unemployment, the 10-year "
            "Treasury yield and the high-yield credit spread. Reports coefficients, t-statistics "
            "and R-squared for each factor, with the sample size. Historical association only."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.ETF],
        inputs=[],
        defaults={},
        provider_chain=ProviderChain(
            primary="internal",
            fallbacks=["yfinance", "fred_csv"],
            acceptable_modes=[
                DataMode.DELAYED_REFERENCE,
                DataMode.PROVIDER_UNAVAILABLE,
                DataMode.NOT_CONFIGURED,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=0, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["factors", "months", "methodology", "disclaimer"],
            rows=True,
            series=False,
            cards=True,
            warnings=True,
            next_actions=False,
        ),
        chart_grammar=None,
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="label", label="Factor", kind="text"),
                ColumnSpec(key="series_id", label="FRED series", kind="text"),
                ColumnSpec(key="coef", label="Coefficient", kind="number", format="%.4f"),
                ColumnSpec(key="t_stat", label="t-stat", kind="number", format="%.2f"),
                ColumnSpec(key="r_squared", label="R-squared", kind="number", format="%.3f"),
                ColumnSpec(key="n", label="Months", kind="number", format="%d"),
            ],
            sortable=True,
            filterable=False,
        ),
        card_schema=CardSchema(slots=[]),
        methodology=(
            "The sleeve's monthly return uses current weights applied to five years of daily closes. "
            "Each factor is regressed on its own: return = a + b * change. CPI changes are monthly "
            "percent changes; the other factors are monthly first differences. Samples under 24 "
            "months are flagged as indicative. No scenario impact is produced."
        ),
        formula_dict={},
        field_dict={
            "factors[].coef": FieldDef(description="OLS slope of monthly return on the factor change.", source="computed"),
            "factors[].t_stat": FieldDef(description="Slope divided by its OLS standard error.", source="computed"),
            "factors[].r_squared": FieldDef(description="Share of return variance explained by the factor alone.", source="computed"),
            "months": FieldDef(description="Months in the sleeve return series.", source="computed"),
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
                name="pmac_reports_factor_rows_for_each_series",
                description="Every factor row names its FRED series, even when the value is missing.",
                inputs={},
                assertions=["factors has 4 rows", "factors[].series_id non-empty"],
            ),
            SemanticTest(
                name="pmac_missing_factor_is_a_reason_not_zero",
                description="A factor that cannot be regressed carries coef null and a reason.",
                inputs={},
                assertions=["factors[].coef null implies factors[].reason non-empty"],
            ),
        ],
    )


__all__ = ["pmac"]
