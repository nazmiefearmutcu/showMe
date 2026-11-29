"""PMEX - Public market equivalent of the tax-lot ledger against a benchmark index.

Kaplan-Schoar PME and Gredil-Griffiths-Stucke direct alpha, computed from the
ledger's dated buys and sells plus the open book at its latest close. Flows and
index closes are free yfinance daily data; every number states its as-of date and
the timing convention. Missing prices are reported, never treated as zero.
"""
from __future__ import annotations

from ..enums import AssetClass, Category, ControlKind, DataMode
from ..registry import manifest
from ..spec import (
    CachingPolicy,
    CardSchema,
    CardSlot,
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
def pmex() -> FunctionManifest:
    return FunctionManifest(
        code="PMEX",
        name="Public Market Equivalent",
        category=Category.PORTFOLIO,
        intent=(
            "Compare the ledger's dated contributions and distributions, and the open book at its latest "
            "close, with a benchmark index: Kaplan-Schoar PME and direct alpha, with the cash-flow timing "
            "assumptions stated."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.ETF, AssetClass.INDEX],
        inputs=[
            InputSpec(
                name="benchmark",
                label="Benchmark index",
                control=ControlKind.BENCHMARK_PICKER,
                required=False,
                description="Index ticker the flows are compared with (yfinance daily closes, default SPY).",
            ),
            InputSpec(
                name="account",
                label="Account label",
                control=ControlKind.TEXT,
                required=False,
                description="Restrict the ledger to one account label; omit for all accounts.",
            ),
            InputSpec(
                name="yfinance_timeout",
                label="Price timeout (seconds)",
                control=ControlKind.NUMBER,
                required=False,
                description="Per-symbol timeout for yfinance daily closes, 1 to 12 seconds (default 8).",
                min=1,
                max=12,
            ),
        ],
        defaults={"benchmark": "SPY", "yfinance_timeout": 8},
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
            must_have=["status", "as_of", "benchmark", "pme", "direct_alpha", "cash_flows", "method"],
            rows=True,
            series=False,
            cards=True,
            warnings=True,
            next_actions=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="pme", label="PME", kind="big_number"),
                CardSlot(key="direct_alpha", label="Direct alpha", kind="kpi", unit="%"),
                CardSlot(key="contributions", label="Contributions", kind="kpi"),
                CardSlot(key="distributions", label="Distributions", kind="kpi"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "Cash flows come from the local tax-lot ledger: buys are contributions at trade price, sells "
            "are distributions at sale price, and the open book is the terminal NAV at its latest yfinance "
            "close. Each flow is valued at the benchmark close on or before its date. PME is the "
            "Kaplan-Schoar ratio of distributions to contributions, each compounded to the end date at the "
            "index. Direct alpha is the constant annual excess return that nets the index-scaled flows to "
            "zero. The ledger has no dividends or fees, so results are price-only. A missing close is "
            "reported as unpriced; no PME is produced from an invented value."
        ),
        formula_dict={
            "KaplanSchoarPME": Formula(
                expression=r"PME = \frac{\sum_{d>0} D_t \, I_T / I_t}{\sum_{c<0} C_t \, I_T / I_t}",
                variables={"D": "Distributions", "C": "Contributions", "I": "Index level on the flow date"},
            ),
            "DirectAlpha": Formula(
                expression=r"\sum_t CF_t \, \frac{I_T}{I_t} (1+\alpha)^{(T-t)/365.25} = 0",
                variables={"alpha": "Annual direct alpha", "CF": "Investor cash flow"},
            ),
        },
        field_dict={
            "pme": FieldDef(unit="ratio", description="Kaplan-Schoar PME; null when it cannot be valued.", source="computed"),
            "direct_alpha": FieldDef(unit="decimal annual", description="Direct alpha over the benchmark; null without a sign change.", source="computed"),
            "cash_flows[].amount": FieldDef(unit="currency", description="Contribution (negative) or distribution (positive) from the ledger.", source="local_ledger"),
            "nav_end": FieldDef(unit="currency", description="Open book at its latest yfinance close.", source="yfinance"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        semantic_tests=[
            SemanticTest(
                name="pmex_empty_ledger_is_explicit",
                description="An empty ledger returns status empty_ledger and no PME.",
                inputs={},
                assertions=["status == 'empty_ledger'", "pme is null"],
            ),
            SemanticTest(
                name="pmex_unpriced_holding_is_not_zero",
                description="A held symbol without a close blocks the PME instead of valuing it at zero.",
                inputs={},
                assertions=["status == 'unpriced_holdings'", "pme is null"],
            ),
        ],
    )


__all__ = ["pmex"]
