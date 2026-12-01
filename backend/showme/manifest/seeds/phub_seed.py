"""PHUB - Portfolio analytics hub index (layout over PNAV and PORT_OPT, local ledger only)."""
from __future__ import annotations

from ..enums import AssetClass, Category, DataMode
from ..registry import manifest
from ..spec import (
    CachingPolicy,
    CardSchema,
    CardSlot,
    FieldDef,
    FunctionManifest,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
)


@manifest()
def phub() -> FunctionManifest:
    return FunctionManifest(
        code="PHUB",
        name="Portfolio Analytics Hub",
        category=Category.PORTFOLIO,
        intent=(
            "Show which portfolio analytics sections (overview, benchmark, optimisation, rebased, drawdowns, "
            "rolling) the local tax-lot ledger can fill today, and why the others cannot."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.ETF, AssetClass.INDEX],
        inputs=[],
        defaults={},
        provider_chain=ProviderChain(
            primary="internal",
            fallbacks=[],
            acceptable_modes=[DataMode.DELAYED_REFERENCE, DataMode.PROVIDER_UNAVAILABLE],
        ),
        caching=CachingPolicy(ttl_seconds=60, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "as_of", "sections"],
            rows=True,
            series=False,
            cards=True,
            warnings=True,
            next_actions=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="open_symbols", label="Open symbols", kind="kpi"),
                CardSlot(key="open_lots", label="Open lots", kind="kpi"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "A layout index: no numbers are computed here. Open symbols and lots are replayed from the local "
            "tax-lot journal. Each hub section names the engine code (PNAV or PORT_OPT) that fills it, and a "
            "section that cannot be filled carries the reason."
        ),
        formula_dict={},
        field_dict={
            "open_lots": FieldDef(unit="count", description="Journal lots with quantity still open.", source="local_ledger"),
            "sections[].ready": FieldDef(unit="boolean", description="True when the section's engine can run on the ledger.", source="computed"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        semantic_tests=[
            SemanticTest(
                name="phub_empty_ledger_is_explicit",
                description="An empty ledger returns status empty_ledger and no section is marked ready.",
                inputs={},
                assertions=["status == 'empty_ledger'", "all(section.ready is False for section in sections)"],
            ),
        ],
    )


__all__ = ["phub"]
