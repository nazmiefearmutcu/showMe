"""CIDX — Custom Index.

Manifest for the symbol-list index builder: ten weighting methods, a monthly,
quarterly or annual rebalance, a base-100 level against a benchmark, constituents
and a CSV-ready series. Every input declared here is read by the handler.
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

_METHODS = [
    "equal",
    "price",
    "market_cap",
    "float_adjusted",
    "capped_market_cap",
    "inverse_vol",
    "min_variance",
    "risk_parity",
    "fundamental",
    "momentum",
]


@manifest()
def cidx() -> FunctionManifest:
    return FunctionManifest(
        code="CIDX",
        name="Custom Index",
        category=Category.PORTFOLIO,
        intent=(
            "Build a custom index from a symbol list with ten weighting methods and a calendar rebalance, "
            "value it as a base-100 level from real daily closes against a benchmark, and show constituents. "
            "Unavailable inputs (market cap, float, fundamentals) are named, never silently replaced."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.ETF, AssetClass.INDEX],
        inputs=[
            InputSpec(
                name="symbols",
                label="Symbols",
                control=ControlKind.TEXT,
                required=True,
                description="2 to 40 tickers separated by commas or spaces.",
            ),
            InputSpec(
                name="method",
                label="Weighting",
                control=ControlKind.SELECT,
                required=True,
                description="Weighting method applied at every rebalance.",
                options=_METHODS,
            ),
            InputSpec(
                name="rebalance",
                label="Rebalance",
                control=ControlKind.SELECT,
                required=False,
                description="Calendar rebalance schedule.",
                options=["monthly", "quarterly", "annual", "none"],
            ),
            InputSpec(
                name="benchmark",
                label="Benchmark",
                control=ControlKind.BENCHMARK_PICKER,
                required=False,
                description="Benchmark ticker drawn on the same dates (default SPY).",
            ),
            InputSpec(
                name="years",
                label="History (years)",
                control=ControlKind.NUMBER,
                required=False,
                description="Years of daily closes, 1 to 10.",
            ),
            InputSpec(
                name="cap",
                label="Single-name cap",
                control=ControlKind.NUMBER,
                required=False,
                description="Maximum weight per name for the capped market-cap method (0 to 1).",
            ),
            InputSpec(
                name="fundamentals",
                label="Fundamentals (JSON)",
                control=ControlKind.TEXT,
                required=False,
                description="JSON object mapping symbol to a positive revenue or earnings value. Required for the fundamental method.",
            ),
        ],
        defaults={
            "symbols": "AAPL, MSFT, JNJ, XOM",
            "method": "equal",
            "rebalance": "quarterly",
            "benchmark": "SPY",
            "years": 3,
            "cap": 0.1,
            "fundamentals": "",
        },
        provider_chain=ProviderChain(
            primary="yfinance",
            fallbacks=[],
            acceptable_modes=["delayed_reference"],
        ),
        caching=CachingPolicy(ttl_seconds=900, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "method", "as_of"],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="method_label", label="Method", kind="badge"),
                CardSlot(key="status", label="Status", kind="mode_pill"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "CIDX values a base-100 index from daily closes. Weights are recomputed at each rebalance date using "
            "only prices up to that date. Equal, price and inverse-volatility use closes; minimum-variance and risk "
            "parity use a 63-day covariance of daily returns (long only); momentum uses 12-1 month price returns "
            "with an explicit equal-weight fallback. Market-cap and float weights use the current reference snapshot "
            "at every rebalance. Dates where any constituent lacks a close are dropped, not filled."
        ),
        field_dict={
            "level": FieldDef(description="Base-100 index level by date.", source="yfinance"),
            "benchmark_level": FieldDef(description="Benchmark rebased to the index start.", source="yfinance"),
            "constituents": FieldDef(description="Latest weights, prices and shares per name.", source="model"),
            "metrics": FieldDef(description="Return, CAGR, volatility, drawdown, tracking error, beta.", source="model"),
            "rebalances": FieldDef(description="Rebalance log with fallbacks and waiting-for-history entries.", source="model"),
            "status": FieldDef(description="ok or a named unavailable state.", source="model"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="cidx_rejects_single_symbol",
                description="A single symbol returns input_error, not an index of one name.",
                inputs={"symbols": "AAPL", "method": "equal"},
                assertions=["status_is_input_error"],
            ),
        ],
    )


__all__ = ["cidx"]
