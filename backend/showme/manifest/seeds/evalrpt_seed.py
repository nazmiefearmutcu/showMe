"""EVALRPT - evaluation report bundle (rank IC, quantile spread, risk, holdout IC) for one factor.

Every input declared here is read by the handler in engine/functions/quant/evalrpt.py.
Research output only: nothing here places an order.
"""
from __future__ import annotations

from ..enums import AssetClass, Category, ChartKind, ControlKind
from ..registry import manifest
from ..spec import (
    AxisSpec,
    CachingPolicy,
    CardSchema,
    CardSlot,
    ChartGrammar,
    ColumnSpec,
    FieldDef,
    Formula,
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
def evalrpt() -> FunctionManifest:
    return FunctionManifest(
        code="EVALRPT",
        name="Evaluation Report",
        category=Category.PORTFOLIO,
        intent=(
            "Evaluation report bundle for one factor over a universe: a cover page (data source, date range, "
            "costs, sample size), rank IC, factor quantile spread, drawdown and historical VaR/CVaR, and a "
            "holdout IC check. Sections without enough data are listed as skipped."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.ETF, AssetClass.CRYPTO, AssetClass.INDEX],
        inputs=[
            InputSpec(
                name="universe",
                label="Universe",
                control=ControlKind.TEXT,
                required=True,
                description="Comma-separated symbols (max 15). At least two must have prices.",
            ),
            InputSpec(
                name="expression",
                label="Factor expression",
                control=ControlKind.TEXT,
                required=True,
                description="Whitelisted expression over open, high, low, close, volume.",
            ),
            InputSpec(
                name="forward_bars",
                label="Forward horizon",
                control=ControlKind.HORIZON,
                required=False,
                description="Bars ahead for the forward return the factor is scored against.",
                min=1,
                max=60,
                step=1,
                unit="bars",
            ),
            InputSpec(
                name="quantiles",
                label="Quantile buckets",
                control=ControlKind.NUMBER,
                required=False,
                description="Number of score buckets for the quantile spread and the top-bucket portfolio.",
                min=2,
                max=10,
                step=1,
            ),
            InputSpec(
                name="cost_bps",
                label="Cost per unit traded",
                control=ControlKind.NUMBER,
                required=False,
                description="Flat cost in basis points on every unit of notional traded (buys and sells) in the risk section.",
                min=0,
                max=500,
                step=0.5,
                unit="bps",
            ),
            InputSpec(
                name="oos_fraction",
                label="Holdout fraction",
                control=ControlKind.NUMBER,
                required=False,
                description="Share of the final dates used as the holdout tail.",
                min=0.1,
                max=0.5,
                step=0.05,
            ),
            InputSpec(
                name="days",
                label="Lookback",
                control=ControlKind.NUMBER,
                required=False,
                description="Calendar days of daily bars to load.",
                min=30,
                max=7300,
                step=1,
                unit="days",
            ),
        ],
        defaults={
            "expression": "ts_mean(close, 20) / close",
            "forward_bars": 5,
            "quantiles": 5,
            "cost_bps": 10,
            "oos_fraction": 0.3,
            "days": 730,
        },
        provider_chain=ProviderChain(
            primary="yfinance",
            fallbacks=[],
            acceptable_modes=[],
        ),
        caching=CachingPolicy(ttl_seconds=900, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["as_of", "status", "cover", "sections", "skipped"],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        chart_grammar=ChartGrammar(
            kind=ChartKind.TIME_SERIES_LINE,
            x_axis=AxisSpec(type="time", unit="ms", label="Date"),
            y_axis=AxisSpec(type="numeric", unit="", label="Value"),
            panes=[PaneGrammar(name="equity", series_kind="line", height_pct=100)],
            overlay_support=False,
            compare_support=False,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="label", label="Metric", kind="text"),
                ColumnSpec(key="value", label="Value", kind="number", format="%.4f"),
                ColumnSpec(key="n", label="n", kind="number", format="%d"),
            ],
            sortable=False,
            filterable=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="status", label="Status", kind="badge"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "Rank IC is the Spearman correlation of the factor with the forward return on each date, averaged over "
            "dates. Quantile spread buckets the cross-section per date and compares the top and bottom buckets. The "
            "risk section holds an equal-weight top bucket, decided at each close and held over the next bar, net of a "
            "flat cost per unit of notional traded; drawdown and historical VaR/CVaR are measured on those daily returns. The "
            "holdout check compares IC before and after a date split; the factor is not fitted, so it is a stability "
            "check. Every metric reports its method and sample size n; sections without enough data are listed as skipped."
        ),
        formula_dict={
            "RankIC": Formula(
                expression=r"\mathrm{IC}_t = \rho_{\mathrm{Spearman}}(s_{i,t}, r_{i,t \to t+h})",
                variables={"s": "factor score", "r": "forward return over h bars", "h": "forward horizon"},
            ),
        },
        field_dict={
            "cover": FieldDef(description="Data source, date range, costs, sample size and parameters.", source="computed"),
            "sections[]": FieldDef(description="Computed sections with metrics (value, n, method).", source="computed"),
            "skipped[]": FieldDef(description="Sections without enough data, each with its reason.", source="computed"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="evalrpt_lists_skipped_sections",
                description="A section without enough data appears in skipped with a reason, not as zeros.",
                inputs={"universe": "AAA"},
                assertions=["status insufficient_universe and skipped lists all four sections"],
            ),
        ],
    )


__all__ = ["evalrpt"]
