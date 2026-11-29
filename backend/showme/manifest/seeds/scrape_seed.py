"""SCRAPE: table from a user-supplied http(s) URL (HTML table, JSON, CSV or RSS/Atom)."""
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
def scrape() -> FunctionManifest:
    return FunctionManifest(
        code='SCRAPE',
        name='Web Table Scraper',
        category=Category.MISC,
        intent=(
            "Read one table from a URL the user enters: HTML table, JSON list, CSV or RSS/Atom feed. "
            "Fetched once per request with a timeout and a size cap. Private and reserved addresses are refused. "
            "Failures are named, never filled with sample rows."
        ),
        asset_classes=[],
        inputs=[
            InputSpec(name='url', label='URL', control=ControlKind.TEXT, required=True, description='http or https address of the page or feed.'),
            InputSpec(name='format', label='Format', control=ControlKind.SELECT, required=False, description='Detected from the response when left on auto.', options=['auto', 'html', 'json', 'csv', 'rss']),
            InputSpec(name='table_index', label='Table', control=ControlKind.NUMBER, required=False, description='Zero-based HTML table index, 0 to 19. Default 0.'),
            InputSpec(name='timeout', label='Timeout (s)', control=ControlKind.NUMBER, required=False, description='Request timeout in seconds, 1 to 10. Default 8.'),
        ],
        provider_chain=ProviderChain(
            primary="user_url",
            fallbacks=[],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.PROVIDER_UNAVAILABLE,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=0, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=['status', 'source_url'],
            rows=True,
            series=False,
            cards=False,
            warnings=True,
            next_actions=True,
        ),
        methodology=(
            "SCRAPE fetches the URL the user typed (no redirects followed, at most 2 MB read) and parses the body: "
            "HTML tables via the standard parser, JSON lists of objects, CSV with a sniffed delimiter, or RSS and Atom "
            "items. Values are returned as the page states them; nothing is inferred or estimated."
        ),
        field_dict={
            'rows': FieldDef(description='Parsed rows keyed by column name. Cells the page does not supply are null.', source='user_url'),
            'as_of': FieldDef(description='Time the page was fetched by showMe (UTC).', source='user_url'),
        },
        provenance=ProvenanceSpec(require_source_list=True, require_as_of=True, require_latency_ms=False),
        alerting=None,
        semantic_tests=[
            SemanticTest(name='scrape_rejects_private_hosts', description='A loopback or private address is refused before any request.', inputs={'url': 'http://127.0.0.1/'}, assertions=['status_rejected']),
            SemanticTest(name='scrape_unparseable_is_named', description='A page without a table reports unsupported, not an empty table.', inputs={'url': 'https://example.com/'}, assertions=['status_unsupported_or_empty']),
        ],
    )


__all__ = ['scrape']
