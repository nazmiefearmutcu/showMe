"""PERF — gross versus net-of-fees performance for a user-entered return series.

The series is the user's own monthly returns in percent. Management and
performance fees are percentages; the performance fee respects a high-water
mark unless it is switched off. A missing or invalid input is named in an
input_error response, never silently replaced beyond the documented defaults.
"""
from __future__ import annotations

from ..enums import AssetClass, Category, ControlKind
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


@manifest()
def perf() -> FunctionManifest:
    return FunctionManifest(
        code="PERF",
        name="Performance",
        category=Category.PORTFOLIO,
        intent=(
            "Show a return series gross and net of a management fee and a performance fee with a high-water "
            "mark, with CAGR, volatility, Sharpe, maximum drawdown and the fee drag per statistic. Uses only "
            "the user's own monthly returns; no market data is fetched."
        ),
        asset_classes=[AssetClass.FUND],
        inputs=[
            InputSpec(
                name="returns",
                label="Monthly returns (%)",
                control=ControlKind.TEXT,
                required=True,
                description="Monthly returns in percent, separated by commas, spaces or new lines (1.5 = +1.5%).",
            ),
            InputSpec(
                name="management_fee_pct",
                label="Management fee (% a year)",
                control=ControlKind.NUMBER,
                required=False,
                description="Annual management fee on opening NAV, accrued monthly.",
                min=0.0,
                max=20.0,
                step=0.25,
                unit="%",
            ),
            InputSpec(
                name="performance_fee_pct",
                label="Performance fee (%)",
                control=ControlKind.NUMBER,
                required=False,
                description="Performance fee on NAV above the high-water mark.",
                min=0.0,
                max=100.0,
                step=0.5,
                unit="%",
            ),
            InputSpec(
                name="high_water_mark",
                label="High-water mark",
                control=ControlKind.BOOLEAN,
                required=False,
                description="Charge the performance fee only on NAV above the previous peak.",
            ),
            InputSpec(
                name="risk_free_rate_pct",
                label="Risk-free rate (% a year)",
                control=ControlKind.NUMBER,
                required=False,
                description="Annual risk-free rate used in the Sharpe ratio.",
                min=-10.0,
                max=50.0,
                step=0.25,
                unit="%",
            ),
        ],
        defaults={
            "returns": "",
            "management_fee_pct": 2.0,
            "performance_fee_pct": 20.0,
            "high_water_mark": True,
            "risk_free_rate_pct": 0.0,
        },
        provider_chain=ProviderChain(
            primary="internal",
            fallbacks=[],
            acceptable_modes=[],
        ),
        caching=CachingPolicy(ttl_seconds=300, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "as_of"],
            rows=False,
            series=False,
            cards=True,
            warnings=True,
            next_actions=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="observations", label="Months", kind="badge"),
                CardSlot(key="status", label="Status", kind="mode_pill"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "PERF compares gross and net statistics for a user-entered monthly return series. Net returns accrue "
            "the management fee monthly on opening NAV and charge the performance fee above a high-water mark. "
            "Statistics are shared with ALTV so the two agree."
        ),
        field_dict={
            "table": FieldDef(description="Gross, net and fee drag per statistic.", source="model"),
            "gross": FieldDef(description="Statistics on the gross series.", source="model"),
            "net": FieldDef(description="Statistics on the net-of-fees series.", source="model"),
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
                name="perf_rejects_empty_series",
                description="An empty return series returns input_error, not a zero performance.",
                inputs={"returns": ""},
                assertions=["status_is_input_error"],
            ),
        ],
    )


__all__ = ["perf"]
