"""FIIF — India institutional flows (NSE FII/FPI and DII daily trading activity, keyless)."""

from __future__ import annotations

from ..enums import (
    AssetClass,
    Category,
    ControlKind,
    DataMode,
)
from ..registry import manifest
from ..spec import (
    CachingPolicy,
    FieldDef,
    FunctionManifest,
    InputSpec,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
)


@manifest()
def fiif() -> FunctionManifest:
    return FunctionManifest(
        code="FIIF",
        name="Institutional Flows",
        category=Category.EQUITIES,
        intent=(
            "India institutional flows: daily net buy and sell of FII/FPI and DII in rupee crore from the "
            "NSE trading activity report, with cumulative and rolling 5- and 20-session sums built from "
            "the sessions this app has stored."
        ),
        asset_classes=[AssetClass.INDEX, AssetClass.EQUITY],
        inputs=[
            InputSpec(
                name="lookback",
                label="History",
                control=ControlKind.SELECT,
                required=False,
                description="Stored sessions served for the chart and table. Rolling sums always use all stored sessions.",
                options=["20D", "60D", "1Y", "MAX"],
            ),
        ],
        defaults={"lookback": "60D"},
        provider_chain=ProviderChain(
            primary="nse_fiidii_feed",
            fallbacks=["cached_snapshot"],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.CACHED_SNAPSHOT,
                DataMode.PROVIDER_UNAVAILABLE,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=21600, scope="global", persist=True),
        output_contract=OutputContract(
            must_have=["status", "history", "as_of"],
            rows=True,
            series=True,
            cards=False,
            warnings=True,
            next_actions=True,
        ),
        methodology=(
            "FIIF reads the NSE India FII/FPI and DII trading activity feed (keyless, one GET, six-hour cache). "
            "The feed carries only the latest session, so every session seen is stored locally and the history "
            "grows from the first day collected (collecting_since). Net = buy minus sell in rupee crore; a missing "
            "leg is null, never zero. Rolling 5- and 20-session sums are null until that many sessions exist. "
            "When NSE cannot be reached, stored sessions are served and flagged stale; with nothing stored the "
            "function reports provider_unavailable."
        ),
        field_dict={
            "history[].fii_net": FieldDef(description="FII/FPI buy minus sell, INR crore.", source="nse"),
            "history[].dii_net": FieldDef(description="DII buy minus sell, INR crore.", source="nse"),
            "history[].fii_cum": FieldDef(description="Running FII/FPI net from the first collected session.", source="computed"),
            "rolling.fii_net_5d": FieldDef(description="Sum of the last 5 collected FII/FPI nets; null if fewer.", source="computed"),
            "as_of": FieldDef(description="NSE trade date of the latest stored session.", source="nse"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="fiif_session_rows_are_chronological",
                description="Stored sessions are returned oldest first with a trade date and both legs.",
                inputs={"lookback": "60D"},
                assertions=["rows_sorted_ascending", "every_row_has_date"],
            ),
            SemanticTest(
                name="fiif_missing_leg_is_null",
                description="A session with a missing leg yields a null net, never a zero net.",
                inputs={"lookback": "60D"},
                assertions=["net_null_when_leg_missing"],
            ),
            SemanticTest(
                name="fiif_unreachable_feed_is_honest",
                description="With NSE unreachable and nothing stored, the function returns provider_unavailable and no rows.",
                inputs={"lookback": "60D"},
                assertions=["status_provider_unavailable", "history_empty"],
            ),
        ],
    )


__all__ = ["fiif"]
