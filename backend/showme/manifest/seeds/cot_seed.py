"""COT — Commitments of Traders (CFTC public reporting API, keyless)."""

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
def cot() -> FunctionManifest:
    return FunctionManifest(
        code="COT",
        name="Commitments of Traders",
        category=Category.MACRO,
        intent=(
            "CFTC Commitments of Traders: find a futures market by name, then read its weekly "
            "positions per trader group (Legacy, Disaggregated or TFF) with week-on-week changes, "
            "a three-year percentile of the net positions and open interest, and the history chart."
        ),
        asset_classes=[AssetClass.FUTURE, AssetClass.COMMODITY],
        inputs=[
            InputSpec(
                name="market",
                label="Market code",
                control=ControlKind.TEXT,
                required=False,
                description="CFTC contract market code (e.g. 088691 gold, 13874A S&P 500 E-mini).",
                options=["088691", "067651", "099741", "13874A", "133741"],
            ),
            InputSpec(
                name="query",
                label="Market search",
                control=ControlKind.TEXT,
                required=False,
                description="Search text matched against CFTC market names (at least two characters).",
            ),
            InputSpec(
                name="report_type",
                label="Report",
                control=ControlKind.SELECT,
                required=False,
                description=(
                    "legacy: commercial vs non-commercial. disaggregated: producer/merchant vs managed money. "
                    "tff: dealer vs leveraged funds (financial futures only)."
                ),
                options=["legacy", "disaggregated", "tff"],
            ),
            InputSpec(
                name="lookback",
                label="History",
                control=ControlKind.SELECT,
                required=False,
                description="Weeks of history served for the table and chart. Percentiles always use three years.",
                options=["1Y", "3Y", "5Y", "MAX"],
            ),
        ],
        defaults={
            "market": "088691",
            "report_type": "disaggregated",
            "lookback": "3Y",
        },
        provider_chain=ProviderChain(
            primary="cftc_socrata",
            fallbacks=["cached_snapshot"],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.CACHED_SNAPSHOT,
                DataMode.PROVIDER_UNAVAILABLE,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=3600, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=["status", "history", "as_of"],
            rows=True,
            series=True,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        methodology=(
            "COT reads the CFTC public reporting API (Socrata, keyless) for the futures-only Legacy, "
            "Disaggregated and Traders in Financial Futures datasets. Each weekly row is one report date. "
            "Net position = long minus short per trader group; a missing leg makes the net null. "
            "Week-on-week change is taken from the previous report in the fetched history. The three-year percentile ranks "
            "the current net position against the trailing 156 weeks and is withheld until 52 weeks exist. "
            "Results are cached on disk until the next Friday release. A stale cached answer is served only "
            "with a warning that names its report date; with no answer the function reports provider_unavailable."
        ),
        field_dict={
            "history[].date": FieldDef(description="CFTC report date.", source="cftc"),
            "history[].open_interest": FieldDef(description="Total open contracts.", source="cftc"),
            "history[].commercial_net": FieldDef(description="Commercial long minus short.", source="computed"),
            "history[].speculative_net": FieldDef(description="Speculator long minus short.", source="computed"),
            "history[].*_pctl": FieldDef(description="Trailing three-year percentile 0-100.", source="computed"),
            "sentiment.commercial.bias": FieldDef(description="Contrarian positioning label from the percentile.", source="computed"),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="cot_report_rows_for_gold",
                description="A gold report returns chronological weekly rows with a report date and trader-group legs.",
                inputs={"market": "088691", "report_type": "disaggregated"},
                assertions=["history_nonempty", "every_row_has_date", "rows_sorted_ascending"],
            ),
            SemanticTest(
                name="cot_missing_leg_is_null",
                description="A missing long or short leg yields a null net, never a zero net.",
                inputs={"market": "088691"},
                assertions=["net_null_when_leg_missing"],
            ),
            SemanticTest(
                name="cot_search_returns_markets",
                description="A search for a known market name returns at least one contract code.",
                inputs={"query": "GOLD"},
                assertions=["search_matches_have_code"],
            ),
            SemanticTest(
                name="cot_unreachable_api_is_honest",
                description="With the CFTC API down and no cache, the function returns provider_unavailable and no rows.",
                inputs={"market": "088691"},
                assertions=["status_provider_unavailable", "history_empty"],
            ),
        ],
    )


__all__ = ["cot"]
