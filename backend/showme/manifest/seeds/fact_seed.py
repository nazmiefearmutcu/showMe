"""FACT — Factor Lab: factor IC, quantile spread, OLS exposure and factor snapshot.

Handler: showme/engine/functions/portfolio/fact.py. Every declared input is read
by the handler (universe/symbols, factor, horizon, buckets, target, regressors,
days). Value and size are a current fundamentals snapshot (look-ahead biased);
quality is reported as unavailable, never estimated.
"""
from __future__ import annotations

from ..enums import AssetClass, Category, ChartKind, ControlKind, DataMode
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
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
    TableSchema,
)


@manifest()
def fact() -> FunctionManifest:
    return FunctionManifest(
        code="FACT",
        name="Factor Lab",
        category=Category.PORTFOLIO,
        intent=(
            "Test whether a cross-sectional factor (momentum, low volatility, value, size) "
            "ranks future returns: per-date information coefficient with ICIR, quantile "
            "returns with the top-minus-bottom spread, and an OLS factor exposure regression."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.ETF],
        inputs=[
            InputSpec(
                name="universe",
                label="Universe",
                control=ControlKind.MULTISELECT,
                required=True,
                description="Symbols to rank each date (at least five). Default: a 20-name large-cap set.",
            ),
            InputSpec(
                name="factor",
                label="Factor",
                control=ControlKind.SELECT,
                required=True,
                description="Factor used for the IC series and quantile buckets. Quality is unavailable.",
                options=["momentum", "low_vol", "value", "size"],
            ),
            InputSpec(
                name="horizon",
                label="Forward horizon",
                control=ControlKind.NUMBER,
                required=False,
                description="Forward return horizon in trading days; samples are non-overlapping at this step.",
                min=5,
                max=126,
                step=1,
            ),
            InputSpec(
                name="buckets",
                label="Quantile buckets",
                control=ControlKind.NUMBER,
                required=False,
                description="Number of cross-sectional buckets for the quantile return analysis.",
                min=2,
                max=10,
                step=1,
            ),
            InputSpec(
                name="target",
                label="Exposure target",
                control=ControlKind.SYMBOL_PICKER,
                required=False,
                description="Symbol whose daily returns are regressed on the regressor ETFs. Default: first universe symbol.",
            ),
            InputSpec(
                name="regressors",
                label="Regressor ETFs",
                control=ControlKind.MULTISELECT,
                required=False,
                description="ETF proxies for the OLS exposure regression. Default: SPY, IWM, VLUE, MTUM, QUAL, USMV.",
            ),
            InputSpec(
                name="days",
                label="Lookback",
                control=ControlKind.NUMBER,
                required=False,
                description="History in calendar days.",
                min=60,
                max=3650,
                step=1,
                unit="days",
            ),
            InputSpec(
                name="expression",
                label="Custom factor",
                control=ControlKind.TEXT,
                required=False,
                description=(
                    "Optional factor expression, e.g. -delta(close, 5) / ts_std(returns, 20). Fields: open, "
                    "high, low, close, volume, returns. Evaluated on the same universe and dates and reported "
                    "under custom, next to the built-in factors. Invalid text is reported, never estimated."
                ),
            ),
        ],
        defaults={
            "factor": "momentum",
            "horizon": 21,
            "buckets": 5,
            "days": 1460,
            "regressors": "SPY,IWM,VLUE,MTUM,QUAL,USMV",
        },
        provider_chain=ProviderChain(
            primary="yfinance",
            fallbacks=[],
            acceptable_modes=[DataMode.DELAYED_REFERENCE],
        ),
        caching=CachingPolicy(ttl_seconds=900, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=[
                "as_of",
                "factors",
                "ic_series",
                "quantiles",
                "exposure",
                "data_mode",
            ],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        chart_grammar=ChartGrammar(
            kind=ChartKind.BAR_LADDER,
            x_axis=AxisSpec(type="category", label="Quantile bucket"),
            y_axis=AxisSpec(type="numeric", unit="%", label="Mean forward return"),
            panes=[],
            overlay_support=False,
            compare_support=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="symbol", label="Symbol", kind="text"),
                ColumnSpec(key="momentum", label="Momentum", kind="percent", unit="%", format="%.2f"),
                ColumnSpec(key="low_vol", label="Low vol score", kind="number", format="%.3f"),
                ColumnSpec(key="value", label="Book-to-market", kind="number", format="%.3f"),
                ColumnSpec(key="size", label="Size score", kind="number", format="%.3f"),
            ],
            sortable=True,
            filterable=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="ic_mean", label="IC mean", kind="kpi"),
                CardSlot(key="icir", label="ICIR", kind="kpi"),
                CardSlot(key="spread", label="Top-bottom", kind="big_number", unit="%"),
                CardSlot(key="r2", label="R²", kind="kpi"),
                CardSlot(key="universe_size", label="N", kind="kpi"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "FACT downloads daily closes for the universe and regressor ETFs from yfinance. "
            "Momentum is the 252-to-21-trading-day return; low volatility is the negative 252-day "
            "annualised standard deviation. Value and size come from one current fundamentals snapshot "
            "and are look-ahead biased. Per sampled date (non-overlapping, every horizon days), the "
            "information coefficient is the cross-sectional Pearson correlation of factor score and "
            "forward return; the rank IC uses Spearman ranks. The summary reports mean, standard deviation, "
            "ICIR and a Student-t p-value. Quantile returns bucket each date and report the top-minus-"
            "bottom spread and a monotonicity score. The exposure regression is OLS of the target's daily "
            "returns on the regressor ETFs with Newey-West standard errors. Missing data is a gap."
        ),
        formula_dict={
            "IC": Formula(
                expression=r"IC_t = \rho\left(s_{i,t}, r_{i,t\to t+h}\right)",
                variables={"s": "Factor score across the universe", "r": "Forward return over h days"},
            ),
            "ICIR": Formula(
                expression=r"ICIR = \bar{IC} / \sigma_{IC}",
                variables={"σ_IC": "Standard deviation of IC across sampled dates"},
            ),
            "Spread": Formula(
                expression=r"S = \bar{r}_{Q_5} - \bar{r}_{Q_1}",
                variables={"Q": "Cross-sectional signal quintile"},
            ),
        },
        field_dict={
            "ic": FieldDef(unit="correlation", description="Mean cross-sectional IC.", source="factor_lab"),
            "icir": FieldDef(unit="", description="IC mean over IC standard deviation.", source="factor_lab"),
            "spread": FieldDef(unit="decimal", description="Top bucket minus bottom bucket forward return.", source="factor_lab"),
            "coef": FieldDef(unit="", description="OLS coefficient on a regressor's daily return.", source="factor_lab"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="fact_ic_summary_reports_n_and_icir",
                description="IC summary exposes sample count, mean, ICIR and p-value.",
                inputs={"universe": ["A", "B", "C", "D", "E"]},
                assertions=["factors[*].ic.n >= 0", "factors[*].ic.p_value in [0, 1] or null"],
            ),
            SemanticTest(
                name="fact_rejects_short_universe",
                description="A universe under five names returns input_error, not a bogus IC.",
                inputs={"universe": ["A", "B"]},
                assertions=["status == 'input_error'"],
            ),
        ],
    )


__all__ = ["fact"]
