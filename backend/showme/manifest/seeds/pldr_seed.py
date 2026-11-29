"""PLDR — market pulse leader boards (S&P 500 by market cap, NYSE and Nasdaq cuts).

Keyless quote batch (yfinance adapter) supplies market cap and listing venue for
the bundled S&P 500 constituent snapshot. Names without a live price or market
cap are never ranked; a failed batch is provider_unavailable with no rows.
"""
from __future__ import annotations

from ..enums import AssetClass, Category, DataMode
from ..registry import manifest
from ..spec import (
    CachingPolicy,
    FieldDef,
    FunctionManifest,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
)


@manifest()
def pldr() -> FunctionManifest:
    return FunctionManifest(
        code="PLDR",
        name="Market Pulse Leaders",
        category=Category.EQUITIES,
        intent=(
            "Show the largest S&P 500 names by market cap, overall and split by NYSE and Nasdaq "
            "listing, from a keyless delayed quote batch."
        ),
        asset_classes=[AssetClass.EQUITY],
        inputs=[],
        defaults={},
        provider_chain=ProviderChain(
            primary="yfinance",
            fallbacks=[],
            acceptable_modes=[DataMode.DELAYED_REFERENCE, DataMode.PROVIDER_UNAVAILABLE],
        ),
        caching=CachingPolicy(ttl_seconds=60, scope="global", persist=False),
        output_contract=OutputContract(
            must_have=["status", "universe", "boards", "as_of"],
            rows=True,
            series=False,
            cards=False,
            warnings=True,
            next_actions=True,
        ),
        methodology=(
            "The bundled S&P 500 constituent snapshot is quoted in one keyless batch. Each name's "
            "market capitalisation is read from the same quote row, and boards rank by market cap "
            "(largest first). The NYSE and Nasdaq boards rank only S&P 500 names whose listing venue "
            "matches; they are not whole-exchange rankings. A name without a finite price or a finite "
            "positive market cap is excluded from every board and counted only in the coverage numbers."
        ),
        formula_dict={},
        field_dict={
            "market_cap": FieldDef(description="Market capitalisation from the quote batch.", source="provider"),
            "change_pct": FieldDef(unit="percent", description="Day change from the quote batch.", source="provider"),
            "venue": FieldDef(description="NYSE or NASDAQ from the listing venue; null for others.", source="provider"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="pldr_boards_are_ranked_by_market_cap",
                description="Each board is sorted by market cap, largest first, and holds no unpriced name.",
                inputs={},
                assertions=["boards_sorted_by_market_cap_desc", "no_board_row_without_price"],
            ),
            SemanticTest(
                name="pldr_outage_returns_no_rows",
                description="When the quote batch fails, status is provider_unavailable and boards are empty.",
                inputs={},
                assertions=["status_equals_provider_unavailable", "boards_empty"],
            ),
        ],
    )


__all__ = ["pldr"]
