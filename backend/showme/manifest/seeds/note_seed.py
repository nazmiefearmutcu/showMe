"""NOTE — local Markdown notes (title, body, category, priority, sentiment, tags, tickers).

NOTE is an internal function: notes are stored on this device in notes.json and
no provider is called. Every list reports the latest note update as as_of, and
each note carries its own updated_at. Export writes a .md file into the managed
file store (FILES) with source NOTE.
"""
from __future__ import annotations

from ..enums import AssetClass, Category, ControlKind, DataMode
from ..registry import manifest
from ..spec import (
    CachingPolicy,
    CardSchema,
    CardSlot,
    ColumnSpec,
    FieldDef,
    FunctionManifest,
    InputSpec,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
    TableSchema,
)


@manifest()
def note() -> FunctionManifest:
    return FunctionManifest(
        code="NOTE",
        name="Notes",
        category=Category.MISC,
        intent=(
            "Keep research notes on this device: Markdown body, category, priority, sentiment, tags and "
            "ticker mentions, with favourites, archive and .md export. No provider is involved."
        ),
        asset_classes=[
            AssetClass.EQUITY,
            AssetClass.ETF,
            AssetClass.CRYPTO,
            AssetClass.FX,
            AssetClass.COMMODITY,
            AssetClass.BOND,
            AssetClass.INDEX,
        ],
        inputs=[
            InputSpec(
                name="action",
                label="Action",
                control=ControlKind.SELECT,
                required=True,
                description="list, get, save, delete, flag, export, digest (AI digest of selected notes; needs an LLM key) or pull (import meeting notes from Granola's local database, or from Notion when a token is set).",
                options=["list", "get", "save", "delete", "flag", "export", "digest", "pull"],
            ),
            InputSpec(
                name="source",
                label="Meeting source",
                control=ControlKind.SELECT,
                required=False,
                description="For pull: all (default), granola (local database only) or notion (needs NOTION_API_TOKEN; otherwise reported as not configured).",
                options=["all", "granola", "notion"],
            ),
            InputSpec(
                name="limit",
                label="Meetings to pull",
                control=ControlKind.NUMBER,
                required=False,
                min=1,
                max=100,
                step=1,
                description="For pull: most recent meeting notes to read from each source (1 to 100).",
            ),
            InputSpec(
                name="id",
                label="Note id",
                control=ControlKind.TEXT,
                required=False,
                description="Note id for get, save (update), delete, flag and export.",
            ),
            InputSpec(
                name="title",
                label="Title",
                control=ControlKind.TEXT,
                required=False,
                description="Note title (required on create, at most 200 characters).",
            ),
            InputSpec(
                name="body",
                label="Body",
                control=ControlKind.TEXT,
                required=False,
                description="Markdown body. $TICKER tokens become ticker mentions.",
            ),
            InputSpec(
                name="category",
                label="Category",
                control=ControlKind.TEXT,
                required=False,
                description="Free-text category; defaults to General.",
            ),
            InputSpec(
                name="priority",
                label="Priority",
                control=ControlKind.SELECT,
                required=False,
                description="Sort weight: low, normal or high.",
                options=["low", "normal", "high"],
            ),
            InputSpec(
                name="sentiment",
                label="Sentiment",
                control=ControlKind.SELECT,
                required=False,
                description="Your own view of the subject. Not a market signal.",
                options=["", "bullish", "neutral", "bearish"],
            ),
            InputSpec(
                name="tags",
                label="Tags",
                control=ControlKind.TEXT,
                required=False,
                description="Comma-separated tags (at most 20).",
            ),
            InputSpec(
                name="tickers",
                label="Tickers",
                control=ControlKind.TEXT,
                required=False,
                description="Comma-separated symbols linked to the note.",
            ),
            InputSpec(
                name="view",
                label="View",
                control=ControlKind.SELECT,
                required=False,
                description="List filter: active, favourites, archived or all.",
                options=["active", "favourites", "archived", "all"],
            ),
            InputSpec(
                name="sort",
                label="Sort",
                control=ControlKind.SELECT,
                required=False,
                description="List order: updated, title or priority.",
                options=["updated", "title", "priority"],
            ),
            InputSpec(
                name="q",
                label="Search",
                control=ControlKind.TEXT,
                required=False,
                description="Case-insensitive search over title, body, tags, symbols and category.",
            ),
            InputSpec(
                name="favourite",
                label="Favourite",
                control=ControlKind.BOOLEAN,
                required=False,
                description="Favourite flag for save (create) and flag.",
            ),
            InputSpec(
                name="archived",
                label="Archived",
                control=ControlKind.BOOLEAN,
                required=False,
                description="Archive flag for flag.",
            ),
        ],
        defaults={"action": "list", "view": "active", "sort": "updated"},
        provider_chain=ProviderChain(
            primary="internal",
            fallbacks=[],
            acceptable_modes=[DataMode.CACHED_SNAPSHOT, DataMode.NOT_CONFIGURED],
        ),
        caching=CachingPolicy(ttl_seconds=0, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=["rows"],
            rows=True,
            series=False,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="title", label="Title", kind="text"),
                ColumnSpec(key="category", label="Category", kind="text"),
                ColumnSpec(key="priority", label="Priority", kind="tag"),
                ColumnSpec(key="sentiment", label="Sentiment", kind="tag"),
                ColumnSpec(key="symbols", label="Tickers", kind="text"),
                ColumnSpec(key="updated_at", label="Updated", kind="datetime"),
            ],
            sortable=True,
            filterable=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="notes", label="Notes", kind="kpi"),
                CardSlot(key="favourites", label="Favourites", kind="kpi"),
                CardSlot(key="archived", label="Archived", kind="kpi"),
            ],
        ),
        methodology=(
            "NOTE stores each note in notes.json under the app data folder, written atomically. Symbols are the "
            "explicit tickers plus $TICKER tokens found in the body. A save sets updated_at to the current UTC "
            "time; list reports the latest updated_at as as_of. Unreadable stores refuse changes rather than "
            "overwrite the file. Export writes a Markdown file into the managed file store with source NOTE."
        ),
        field_dict={
            "rows[].symbols": FieldDef(description="Explicit tickers plus $TICKER tokens in the body.", source="store"),
            "rows[].sentiment_tag": FieldDef(description="Machine sentiment of the note text from the shared news scorer (label, score, model). Null when the note has no text or the scorer failed. Separate from the user-set sentiment.", source="derived"),
            "rows[].updated_at": FieldDef(unit="iso8601", description="UTC time of the last save.", source="store"),
            "rows[].preview": FieldDef(description="First 180 characters of the body with whitespace collapsed.", source="store"),
            "totals": FieldDef(description="Counts of total, active, favourite and archived notes.", source="store"),
            "as_of": FieldDef(unit="iso8601", description="Latest note update time, or now when there are no notes.", source="store"),
        },
        provenance=ProvenanceSpec(
            require_source_list=False,
            require_as_of=True,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="note_save_then_list_round_trip",
                description="A saved note is listed again with its symbols and an updated_at stamp.",
                inputs={"action": "save", "title": "AAPL thesis", "body": "Watch $AAPL earnings", "tickers": "MSFT"},
                assertions=["row_present_after_reload", "symbols_include_AAPL_and_MSFT", "updated_at_present"],
            ),
            SemanticTest(
                name="note_title_required",
                description="A note without a title is refused and nothing is stored.",
                inputs={"action": "save", "title": "", "body": "no title"},
                assertions=["row_not_added", "user_facing_error_present"],
            ),
            SemanticTest(
                name="note_unreadable_store_refuses_changes",
                description="When notes.json cannot be parsed, save, delete, flag and export refuse instead of overwriting it.",
                inputs={"action": "save", "title": "x"},
                assertions=["file_bytes_unchanged", "input_error_returned"],
            ),
            SemanticTest(
                name="note_no_provider_calls",
                description="NOTE reads and writes only its local store and never opens an upstream HTTP call.",
                inputs={},
                assertions=["no_outbound_http"],
            ),
        ],
    )


__all__ = ["note"]
