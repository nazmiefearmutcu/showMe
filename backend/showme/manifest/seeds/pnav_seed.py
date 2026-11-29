"""PNAV - Portfolio NAV & Returns.

Manifest for the ledger-driven portfolio NAV, cash-flow-adjusted TWR, benchmark
comparison, drawdowns, rolling risk, relative metrics, Monte Carlo fan and
holdings correlation. Every number carries its source and as-of; missing prices
are gaps, never zeros.
"""
from __future__ import annotations

from ..enums import (
    AssetClass,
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
    FieldDef,
    Formula,
    FunctionManifest,
    InputSpec,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
)


@manifest()
def pnav() -> FunctionManifest:
    return FunctionManifest(
        code="PNAV",
        name="Portfolio NAV & Returns",
        category=Category.PORTFOLIO,
        intent=(
            "Daily portfolio NAV and cash-flow-adjusted time-weighted return built from the "
            "local tax-lot ledger, against a benchmark, with drawdowns, rolling risk, return "
            "distribution, relative metrics, a labelled Monte Carlo simulation and holdings "
            "correlation."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.ETF, AssetClass.INDEX],
        inputs=[
            InputSpec(
                name="benchmark",
                label="Benchmark",
                control=ControlKind.BENCHMARK_PICKER,
                required=False,
                description="Benchmark ticker for comparison (default SPY).",
            ),
            InputSpec(
                name="account",
                label="Account label",
                control=ControlKind.TEXT,
                required=False,
                description="Restrict the ledger to one account label; omit for all accounts.",
            ),
            InputSpec(
                name="mc_horizon",
                label="Monte Carlo horizon (trading days)",
                control=ControlKind.NUMBER,
                required=False,
                description="Length of each simulated path, 21 to 1260 (default 252).",
                min=21,
                max=1260,
            ),
            InputSpec(
                name="mc_seed",
                label="Monte Carlo seed",
                control=ControlKind.NUMBER,
                required=False,
                description="Seed for the bootstrap, so runs are reproducible (default 42).",
                min=0,
            ),
        ],
        defaults={"benchmark": "SPY", "mc_horizon": 252, "mc_seed": 42},
        provider_chain=ProviderChain(
            primary="internal",
            fallbacks=["yfinance"],
            acceptable_modes=[
                DataMode.DELAYED_REFERENCE,
                DataMode.PROVIDER_UNAVAILABLE,
                DataMode.NOT_CONFIGURED,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=900, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "as_of", "benchmark", "ledger", "gaps", "method"],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=False,
        ),
        chart_grammar=ChartGrammar(
            kind=ChartKind.TIME_SERIES_LINE,
            x_axis=AxisSpec(type="time", label="Date"),
            y_axis=AxisSpec(type="numeric", unit="index", label="NAV / TWR"),
            overlay_support=True,
            compare_support=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="nav_last", label="NAV", kind="big_number"),
                CardSlot(key="twr_total", label="TWR since first trade", kind="kpi"),
                CardSlot(key="max_drawdown", label="Max drawdown", kind="kpi"),
            ],
        ),
        methodology=(
            "Holdings are rebuilt day by day from the tax-lot ledger: lots are buys, realized "
            "rows are sells that consume a lot at its acquisition price. Market value uses the "
            "daily close (carried forward at most five sessions). TWR is a daily modified-Dietz "
            "return with end-of-day trade cash flows at ledger prices; dividends and fees are not recorded "
            "in the ledger, so returns are price-only. Risk statistics use 252 trading days and a "
            "zero risk-free rate. The Monte Carlo is a bootstrap simulation of future paths and "
            "is labelled as such."
        ),
        formula_dict={
            "ModifiedDietz": Formula(
                expression=r"r_t = \frac{V_t - V_{t-1} - F_t}{V_{t-1}}",
                variables={"V": "Market value at close", "F": "Net trade cash flow on day t"},
            ),
            "Vol": Formula(
                expression=r"\sigma_{ann} = \sigma_d \sqrt{252}",
                variables={"sigma_d": "Daily return standard deviation"},
            ),
        },
        field_dict={
            "series.points[].nav": FieldDef(unit="currency", description="Market value of open holdings; null on gap days.", source="computed"),
            "series.points[].twr": FieldDef(unit="index", description="Time-weighted index, base 100 on first trade day; null on gap days.", source="computed"),
            "series.points[].bench": FieldDef(unit="index", description="Benchmark close rebased to 100 at its first close on the ledger's first day.", source="yfinance"),
            "series.points[].cost": FieldDef(unit="currency", description="Cost basis of open lots at ledger acquisition prices.", source="local_ledger"),
            "gaps.dates": FieldDef(description="Days with a held symbol but no price.", source="computed"),
            "monte_carlo.is_simulation": FieldDef(description="Always true: the fan is a simulation, not observed data.", source="computed"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        semantic_tests=[
            SemanticTest(
                name="pnav_empty_ledger_is_explicit",
                description="An empty ledger returns status empty_ledger and no NAV series.",
                inputs={},
                assertions=["status == 'empty_ledger'", "series is absent"],
            ),
            SemanticTest(
                name="pnav_gap_is_null_not_zero",
                description="A day with a held symbol and no price is reported as a gap with null NAV.",
                inputs={},
                assertions=["gaps.gap_days > 0 implies nav is null on those dates"],
            ),
            SemanticTest(
                name="pnav_monte_carlo_is_labelled",
                description="Monte Carlo output is always marked is_simulation.",
                inputs={},
                assertions=["monte_carlo.is_simulation == true"],
            ),
        ],
    )
