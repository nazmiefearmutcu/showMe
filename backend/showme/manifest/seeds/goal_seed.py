"""GOAL — Goal and retirement planning.

Manifest for the retirement and goal planner. Every input declared here is read
by the handler. Assumptions are shown with their source; a Monte Carlo result is
a labelled simulation of those assumptions.
"""
from __future__ import annotations

from ..enums import (
    AssetClass,
    Category,
    ControlKind,
)
from ..registry import manifest
from ..spec import (
    CachingPolicy,
    CardSchema,
    CardSlot,
    FieldDef,
    FunctionManifest,
    InputSpec,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
)


def _num(name: str, label: str, default: float, description: str) -> InputSpec:
    return InputSpec(
        name=name,
        label=label,
        control=ControlKind.NUMBER,
        required=False,
        description=description,
    )


@manifest()
def goal() -> FunctionManifest:
    return FunctionManifest(
        code="GOAL",
        name="Goal Planning",
        category=Category.PORTFOLIO,
        intent=(
            "Retirement and goal planning: savings accumulation with contributions and inflation, a withdrawal "
            "phase, the monthly saving needed for a goal, and a seeded Monte Carlo success probability with "
            "percentile bands. Return assumptions come from the user or a proxy index's history."
        ),
        asset_classes=[AssetClass.FUND, AssetClass.EQUITY, AssetClass.ETF],
        inputs=[
            _num("current_age", "Current age", 35, "Age today (18 to 100)."),
            _num("retire_age", "Retirement age", 65, "Age at which withdrawals start."),
            _num("end_age", "Plan to age", 95, "Last year of the withdrawal phase."),
            _num("current_savings", "Current savings", 50000, "Invested balance today."),
            _num("annual_contribution", "Annual contribution", 12000, "Saved each year, added monthly."),
            _num("contribution_growth", "Contribution growth", 0.02, "Yearly growth rate of contributions."),
            _num("withdrawal_rate", "Withdrawal rate", 0.04, "Share of the retirement balance drawn in year one."),
            InputSpec(
                name="return_source",
                label="Return assumptions",
                control=ControlKind.SELECT,
                required=False,
                description="Manual values, or the CAGR and volatility of the history chosen in history_source.",
                options=["manual", "historical"],
            ),
            InputSpec(
                name="history_source",
                label="History source",
                control=ControlKind.SELECT,
                required=False,
                description=(
                    "proxy: calendar-year returns of the proxy index. nav: time-weighted daily NAV of the local "
                    "tax-lot ledger; falls back to the proxy when the NAV cannot be built."
                ),
                options=["proxy", "nav"],
            ),
            InputSpec(
                name="proxy",
                label="Proxy index",
                control=ControlKind.BENCHMARK_PICKER,
                required=False,
                description="Ticker whose history seeds the return assumptions when return_source is historical and history_source is proxy.",
            ),
            _num("expected_return", "Expected return", 0.06, "Annual return used for the projection (manual)."),
            _num("volatility", "Volatility", 0.15, "Annual volatility used by the Monte Carlo (manual)."),
            _num("inflation", "Inflation", 0.025, "Annual inflation used for real values and withdrawals."),
            _num("goal_amount", "Goal amount (today's money)", 1000000, "Target in today's money."),
            _num("goal_years", "Years to goal", 20, "Years from today to the goal date."),
            _num("mc_trials", "Simulation trials", 2000, "Number of simulated paths (100 to 10000)."),
            _num("mc_seed", "Random seed", 42, "Seed for the simulation; the same seed gives the same result."),
        ],
        defaults={
            "current_age": 35,
            "retire_age": 65,
            "end_age": 95,
            "current_savings": 50000,
            "annual_contribution": 12000,
            "contribution_growth": 0.02,
            "withdrawal_rate": 0.04,
            "return_source": "manual",
            "history_source": "proxy",
            "proxy": "SPY",
            "expected_return": 0.06,
            "volatility": 0.15,
            "inflation": 0.025,
            "goal_amount": 1000000,
            "goal_years": 20,
            "mc_trials": 2000,
            "mc_seed": 42,
        },
        provider_chain=ProviderChain(
            primary="yfinance",
            fallbacks=[],
            acceptable_modes=["delayed_reference", "modeled"],
        ),
        caching=CachingPolicy(ttl_seconds=600, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "assumptions", "as_of"],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="status", label="Status", kind="mode_pill"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "GOAL compounds monthly contributions at the annual return set by the user (or the proxy's calendar-year "
            "CAGR). Withdrawals are a fixed share of the retirement balance in year one and then indexed to inflation. "
            "The Monte Carlo draws lognormal annual returns whose median equals the given compound return, with the given "
            "volatility, from a seeded generator, and reports the share of paths that last to the plan age. It is a "
            "labelled simulation, not advice."
        ),
        field_dict={
            "retirement": FieldDef(description="Balance at retirement, deterministic path and withdrawal depletion year.", source="model"),
            "monte_carlo": FieldDef(description="Success probability and p10/p50/p90 bands from the seeded simulation.", source="model"),
            "goal": FieldDef(description="Nominal target, required monthly saving and funded ratio.", source="model"),
            "assumptions": FieldDef(description="Every assumption with its source.", source="model"),
            "status": FieldDef(description="ok or input_error.", source="model"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="goal_rejects_retire_before_now",
                description="A retirement age at or below the current age returns input_error.",
                inputs={"current_age": "60", "retire_age": "50"},
                assertions=["status_is_input_error"],
            ),
        ],
    )


__all__ = ["goal"]
