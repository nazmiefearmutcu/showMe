"""FACM — Factor Mining: LLM-proposed factor expressions, screened and re-tested out of sample.

Handler: showme/engine/functions/portfolio/factm.py. Every declared input is read
by the handler (universe, horizon, days, candidates, top_k). The run needs a
configured Anthropic or OpenAI provider and key; without one the result is
llm_not_configured and nothing is sent. Results are labelled modeled.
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
def facm() -> FunctionManifest:
    return FunctionManifest(
        code="FACM",
        name="Factor Mining",
        category=Category.PORTFOLIO,
        intent=(
            "Ask a configured language model for candidate factor expressions in a safe grammar, keep the "
            "ones whose train-window IC is strongest, and show their held-out IC so out-of-sample decay is visible."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.ETF],
        inputs=[
            InputSpec(
                name="universe",
                label="Universe",
                control=ControlKind.MULTISELECT,
                required=True,
                description="Symbols to score each date (at least five). Default: a 20-name large-cap set.",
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
                name="candidates",
                label="Candidates",
                control=ControlKind.NUMBER,
                required=False,
                description="How many expressions to ask the model for in one request (2 to 10).",
                min=2,
                max=10,
                step=1,
            ),
            InputSpec(
                name="top_k",
                label="Carried forward",
                control=ControlKind.NUMBER,
                required=False,
                description="How many top candidates by absolute train IC are re-tested out of sample (1 to 5).",
                min=1,
                max=5,
                step=1,
            ),
        ],
        defaults={
            "horizon": 21,
            "days": 1460,
            "candidates": 6,
            "top_k": 3,
        },
        provider_chain=ProviderChain(
            primary="yfinance",
            fallbacks=[],
            acceptable_modes=[DataMode.DELAYED_REFERENCE],
        ),
        # A run calls a paid model. It is never cached or re-run on a timer; the
        # pane asks for it once per user action.
        caching=CachingPolicy(ttl_seconds=0, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=[
                "as_of",
                "status",
                "llm",
                "candidates",
                "selected",
                "data_mode",
            ],
            rows=True,
            series=False,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        chart_grammar=ChartGrammar(
            kind=ChartKind.BAR_LADDER,
            x_axis=AxisSpec(type="category", label="Candidate"),
            y_axis=AxisSpec(type="numeric", unit="", label="Mean IC"),
            panes=[],
            overlay_support=False,
            compare_support=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="expression", label="Expression", kind="text"),
                ColumnSpec(key="parse_status", label="Parse", kind="text"),
            ],
            sortable=True,
            filterable=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="proposed", label="Proposed", kind="kpi"),
                CardSlot(key="selected", label="Carried forward", kind="kpi"),
                CardSlot(key="tokens_in", label="Input tokens", kind="kpi"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "A configured language model proposes candidate factor expressions as JSON. Each expression is parsed "
            "with a whitelist grammar (no evaluation of Python). Parsed candidates are evaluated on daily bars; the "
            "per-date cross-sectional IC is measured on the first 60% of dates and the top candidates by absolute "
            "IC are re-tested on the rest after an embargo of one horizon. Modeled estimates, not a backtest."
        ),
        formula_dict={
            "IC": Formula(
                expression=r"IC_t = \rho\left(s_{i,t}, r_{i,t\to t+h}\right)",
                variables={"s": "Candidate expression score across the universe", "r": "Forward return over h days"},
            ),
            "Decay": Formula(
                expression=r"D = \bar{IC}_{test} - \bar{IC}_{train}",
                variables={"IC": "Mean per-date information coefficient on each window"},
            ),
        },
        field_dict={
            "ic": FieldDef(unit="correlation", description="Mean cross-sectional IC on a window.", source="factor_mining"),
            "decay": FieldDef(unit="correlation", description="Held-out mean IC minus train mean IC.", source="factor_mining"),
            "tokens_in": FieldDef(unit="tokens", description="Input tokens the provider reported for one request.", source="factor_mining"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="facm_rejects_short_universe",
                description="A universe under five names returns input_error and calls no model.",
                inputs={"universe": ["A", "B"]},
                assertions=["status == 'input_error'"],
            ),
        ],
    )


__all__ = ["facm"]
