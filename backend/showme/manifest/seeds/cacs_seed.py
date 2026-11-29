"""CACS — Market-wide corporate-action calendar: dividends and splits by ex-date (Awareness)."""
from __future__ import annotations

from ..enums import (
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
def cacs() -> FunctionManifest:
    return FunctionManifest(
        code='CACS',
        name='Corporate Action Calendar',
        category=Category.MACRO,
        intent=(
            "Market-wide dividend and split calendar by ex-date from Awareness: US dividends and splits from Zacks, "
            "Borsa Istanbul dividends and bonus issues from KAP. Yield, pay date, market cap and split factor appear "
            "only when the provider states them. Nothing is estimated."
        ),
        asset_classes=[],
        inputs=[
            InputSpec(name='days_ahead', label='Days ahead', control=ControlKind.NUMBER, required=False, description='Look-ahead in days, 1 to 60. Default 14.'),
            InputSpec(name='days_back', label='Days back', control=ControlKind.NUMBER, required=False, description='Lookback in days, 0 to 30. Default 0.'),
            InputSpec(name='types', label='Types', control=ControlKind.MULTISELECT, required=False, description='dividend and/or split. Default both.', options=['dividend', 'split']),
            InputSpec(name='market', label='Market', control=ControlKind.SELECT, required=False, description='all, us (Zacks) or tr (Borsa Istanbul, .IS symbols, KAP). Default all.', options=['all', 'us', 'tr']),
            InputSpec(name='min_market_cap_musd', label='Min market cap (USD m)', control=ControlKind.NUMBER, required=False, description='Optional floor in millions of USD. Rows with no market cap are dropped when a floor is set.'),
            InputSpec(name='watchlist', label='Symbols', control=ControlKind.TEXT, required=False, description='Optional comma-separated symbols to restrict to.'),
            InputSpec(name='limit', label='Limit', control=ControlKind.NUMBER, required=False, description='Maximum rows returned, 1 to 5000. Default 500.'),
        ],
        provider_chain=ProviderChain(
            primary="awareness",
            fallbacks=[],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.CACHED_SNAPSHOT,
                DataMode.PROVIDER_UNAVAILABLE,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=300, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=['rows', 'by_day'],
            rows=True,
            series=False,
            cards=False,
            warnings=True,
            next_actions=True,
        ),
        methodology=(
            "CACS reads /calendar/corporate for dividend and split rows in the window. Dividends are dated on the ex-date. "
            "A split value is new shares per old share (ratio_first / ratio_second), with its factor shown as text "
            "(1-for-19, 3-for-2) and its kind (forward or reverse). Rows sort by date, then market cap descending. "
            "Awareness down gives provider_unavailable."
        ),
        field_dict={
            'rows[].amount': FieldDef(description='Cash dividend per share, as published.', source='zacks', unit='cash/share'),
            'rows[].yield_pct': FieldDef(description='Annual dividend yield in percent, as Zacks states it.', source='zacks', unit='%'),
            'rows[].factor': FieldDef(description='Split factor as text: 1-for-N, A-for-B, or the value when no small pair fits.', source='zacks'),
            'rows[].market_cap_musd': FieldDef(description='Market capitalisation in millions of USD, when stated.', source='zacks', unit='USD m'),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(name='cacs_split_factor_text', description='A Zacks forward split shows its factor as text, not a raw decimal.', inputs={'days_ahead': 14}, assertions=['split_factor_text']),
            SemanticTest(name='cacs_unavailable_is_honest', description='Awareness down returns provider_unavailable, not an empty calendar.', inputs={}, assertions=['status_provider_unavailable']),
        ],
    )


__all__ = ['cacs']
