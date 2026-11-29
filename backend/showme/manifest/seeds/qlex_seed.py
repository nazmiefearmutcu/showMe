"""QLEX: Pricing and Risk Explorer (curated local endpoints).

Every declared input is read by ``showme.engine.functions.derivative.qlex``; the
offline truth audit fails on a control the handler ignores.
"""

from __future__ import annotations

from ..enums import AssetClass, Category, ControlKind, DataMode
from ..registry import manifest
from ..spec import (
    CachingPolicy,
    CardSchema,
    CardSlot,
    ColumnSpec,
    FunctionManifest,
    InputSpec,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
    TableSchema,
)


@manifest()
def qlex() -> FunctionManifest:
    return FunctionManifest(
        code="QLEX",
        name="Pricing and Risk Explorer",
        category=Category.DERIVATIVES,
        intent=(
            "Explore forty curated pricing, stochastic-volatility, SABR, Vasicek and CIR, value-at-risk and "
            "stress endpoints. Each has typed parameters, stated assumptions and a source. Every number is "
            "computed locally from the typed inputs; nothing is fetched and nothing is invented."
        ),
        asset_classes=[AssetClass.OPTION, AssetClass.EQUITY, AssetClass.FX, AssetClass.COMMODITY, AssetClass.BOND],
        inputs=[
            InputSpec(
                name="endpoint",
                label="Endpoint",
                control=ControlKind.TEXT,
                required=False,
                description="Endpoint id from the catalogue; empty lists the catalogue.",
            ),
            InputSpec(
                name="params",
                label="Parameters (JSON)",
                control=ControlKind.TEXT,
                required=False,
                description="JSON object of the endpoint's typed parameters.",
            ),
        ],
        defaults={"endpoint": "", "params": ""},
        provider_chain=ProviderChain(
            primary="local_engine",
            fallbacks=[],
            acceptable_modes=[DataMode.MODELED],
        ),
        caching=CachingPolicy(ttl_seconds=60, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "view", "as_of", "source"],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=False,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="metric", label="Metric", kind="text"),
                ColumnSpec(key="value", label="Value", kind="number", format="%.6f"),
            ],
            sortable=True,
            filterable=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="status", label="Status", kind="badge"),
                CardSlot(key="endpoint", label="Endpoint", kind="badge"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "QLEX runs curated local models (Black-Scholes-Merton, Black-76, Bachelier, CRR tree, Heston Monte "
            "Carlo, Hagan SABR, closed-form Vasicek and CIR, parametric, historical and Cornish-Fisher VaR, "
            "and hand-set stress scenarios). Inputs are validated against each endpoint's schema before a run; "
            "an unusable input is named, and a model that cannot be evaluated is a gap, never a zero."
        ),
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="qlex_unknown_endpoint_is_input_error",
                description="endpoint=not_a_thing returns input_error naming the endpoint, with no outputs.",
                inputs={"endpoint": "not_a_thing"},
                assertions=["status_equals_input_error", "rows_is_empty_array"],
            ),
            SemanticTest(
                name="qlex_bad_json_is_input_error",
                description="A parameter string that is not a JSON object is input_error.",
                inputs={"endpoint": "bs_price", "params": "not json"},
                assertions=["status_equals_input_error", "rows_is_empty_array"],
            ),
        ],
    )


__all__ = ["qlex"]
