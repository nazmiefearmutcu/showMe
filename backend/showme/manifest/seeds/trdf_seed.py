"""TRDF — Trade Flows from UN Comtrade (keyless public preview)."""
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
def trdf() -> FunctionManifest:
    return FunctionManifest(
        code='TRDF',
        name='Trade Flows',
        category=Category.MACRO,
        intent=(
            "Bilateral trade for one reporter country and year from UN Comtrade: partner table with exports, "
            "imports, balance, share and year-on-year change, top partners for a chord view, and the HS "
            "2-digit chapter breakdown. Values in US dollars; missing flows are gaps."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.FX, AssetClass.COMMODITY],
        inputs=[
            InputSpec(name='reporter', label='Reporter', control=ControlKind.TEXT, required=False, description='ISO3 country code (USA, DEU, TUR) or numeric UN M49 code. Default USA.'),
            InputSpec(name='year', label='Year', control=ControlKind.NUMBER, required=False, description='Calendar year of annual trade, 1988 to the current year. Default is the previous year.'),
            InputSpec(name='flow', label='Flow', control=ControlKind.SELECT, required=False, description='exports, imports or both. Ranks partners and drives the chord.', options=['both', 'exports', 'imports']),
            InputSpec(name='commodity', label='Commodity', control=ControlKind.TEXT, required=False, description='TOTAL or a 2-digit HS chapter (01 to 99). Default TOTAL.'),
            InputSpec(name='top_n', label='Top partners', control=ControlKind.NUMBER, required=False, description='Partners returned, ranked by the selected flow. 1 to 300 (300 returns every partner the source reports), default 15.'),
            InputSpec(name='wits', label='WITS tariffs', control=ControlKind.SELECT, required=False, description='on adds the WITS MFN simple-average tariff per partner (keyless). off skips it. Default on.', options=['on', 'off']),
        ],
        provider_chain=ProviderChain(
            primary="un_comtrade",
            fallbacks=[],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.CACHED_SNAPSHOT,
                DataMode.PROVIDER_UNAVAILABLE,
                DataMode.NOT_CONFIGURED,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=7 * 24 * 3600, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=['partners', 'totals', 'status'],
            rows=True,
            series=False,
            cards=False,
            warnings=True,
            next_actions=True,
        ),
        methodology=(
            "TRDF reads the UN Comtrade public preview for annual HS trade of one reporter. Exports and imports "
            "are per partner in US dollars. Total is exports plus imports, balance is exports minus imports, and "
            "both are null when a flow is missing. Share is over the reporter World value. YoY compares totals "
            "with the prior year. Responses are cached for 7 days; a rate-limited provider is reported, not filled."
        ),
        field_dict={
            'partners[].exports_usd': FieldDef(description='Reporter exports to the partner, USD.', source='un_comtrade'),
            'partners[].imports_usd': FieldDef(description='Reporter imports from the partner, USD.', source='un_comtrade'),
            'partners[].total_usd': FieldDef(description='Exports plus imports, USD. Null if either flow is missing.', source='computed'),
            'partners[].balance_usd': FieldDef(description='Exports minus imports, USD.', source='computed'),
            'partners[].share': FieldDef(description='Partner value over the reporter World value for the ranked flow.', source='computed'),
            'partners[].yoy': FieldDef(description='Change in total against the prior year (ratio).', source='computed'),
            'commodities[].total_usd': FieldDef(description='World trade in the HS 2-digit chapter, USD.', source='un_comtrade'),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=True),
        alerting=None,
        semantic_tests=[
            SemanticTest(name='trdf_usa_partner_table', description='USA total trade returns a ranked partner table with a World row excluded.', inputs={'reporter': 'USA', 'flow': 'both'}, assertions=['partners_ranked', 'world_excluded']),
            SemanticTest(name='trdf_future_year_no_data', description='A year not yet published returns no_data rather than zeros.', inputs={'reporter': 'USA', 'year': 'current'}, assertions=['no_data_honest']),
        ],
    )


__all__ = ['trdf']
