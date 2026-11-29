"""ORDQ - Order Queue & Kill Switch.

Read snapshot of the approval queue, saved pre-trade risk limits, the safety event log and
per-order broker latency. Every block names its store in ``sources``; an unreadable store
is null, never zero. Working orders and every mutation run through the typed-confirmation
broker and safety routes, not through this function.
"""
from __future__ import annotations

from ..enums import (
    AssetClass,
    Category,
    DataMode,
)
from ..registry import manifest
from ..spec import (
    CachingPolicy,
    FunctionManifest,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
)


@manifest()
def orderq() -> FunctionManifest:
    return FunctionManifest(
        code="ORDQ",
        name="Order Queue & Kill Switch",
        category=Category.TRADE_EXECUTION,
        intent=(
            "Approval queue for bot, agent and workflow orders, pre-trade risk limits, the safety "
            "event log and broker round-trip latency, with the kill switch and typed-confirmation "
            "approval controls on the same pane."
        ),
        asset_classes=[
            AssetClass.EQUITY,
            AssetClass.ETF,
            AssetClass.CRYPTO,
            AssetClass.FX,
            AssetClass.BOND,
            AssetClass.FUTURE,
            AssetClass.OPTION,
        ],
        inputs=[],
        defaults={},
        provider_chain=ProviderChain(
            primary="trading_safety_store",
            fallbacks=[],
            acceptable_modes=[
                DataMode.LIVE_EXCHANGE,
                DataMode.PROVIDER_UNAVAILABLE,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=5, scope="global", persist=False),
        output_contract=OutputContract(
            must_have=["queue", "risk_limits", "events", "latency", "sources", "methodology"],
            rows=True,
            series=False,
            cards=False,
            warnings=True,
            next_actions=False,
        ),
        table_schema=None,
        methodology=(
            "ORDQ reads the local approval queue, the saved risk limits (all OFF until set), the safety "
            "event log and the in-memory latency ring (broker round-trip, sent to acknowledged). A store "
            "that cannot be read is reported in sources and its block is null. Nothing is estimated."
        ),
        field_dict={},
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="orderq_limits_unreadable_is_null",
                description="A corrupt risk limits file yields risk_limits null and a named error source.",
                inputs={},
                assertions=["risk_limits_null_when_corrupt"],
            ),
        ],
    )


__all__ = ["orderq"]
