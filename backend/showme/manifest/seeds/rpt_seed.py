"""RPT - Report Builder document store.

Lists, saves, opens and deletes report documents (JSON) under runtime/reports.
The canvas, templates and HTML/PDF exports are built in the UI; this seed
describes only the persistence the handler (``engine/functions/misc/rpt.py``)
provides.
"""
from __future__ import annotations

from ..enums import (
    Category,
    ControlKind,
    DataMode,
)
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
def rpt() -> FunctionManifest:
    return FunctionManifest(
        code="RPT",
        name="Report Builder",
        category=Category.MISC,
        intent=(
            "Report Builder document store: list, save, open and delete report documents "
            "(blocks, tables, charts, live market figures) kept as local JSON. No provider, "
            "no network; a saved report reopens unchanged."
        ),
        asset_classes=[],
        inputs=[
            InputSpec(
                name="action",
                label="Action",
                control=ControlKind.SELECT,
                required=True,
                description="Store operation.",
                options=["list", "save", "load", "delete"],
            ),
            InputSpec(
                name="id",
                label="Report id",
                control=ControlKind.TEXT,
                required=False,
                description="Slug id of the report (lowercase letters, digits, hyphen, underscore). Required for load and delete.",
            ),
            InputSpec(
                name="title",
                label="Title",
                control=ControlKind.TEXT,
                required=False,
                description="Report title, used when saving and shown in the recent list.",
            ),
            InputSpec(
                name="document",
                label="Document JSON",
                control=ControlKind.TEXT,
                required=False,
                description="Report document object with a blocks list, required for save.",
            ),
        ],
        defaults={"action": "list"},
        provider_chain=ProviderChain(
            primary="internal",
            fallbacks=[],
            acceptable_modes=[
                DataMode.CACHED_SNAPSHOT,
                DataMode.NOT_CONFIGURED,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=0, scope="per_input", persist=True),
        output_contract=OutputContract(
            must_have=["status", "action", "methodology"],
            rows=True,
            series=False,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="id", label="Id", kind="text"),
                ColumnSpec(key="title", label="Title", kind="text"),
                ColumnSpec(key="blocks", label="Blocks", kind="number"),
                ColumnSpec(key="saved_at", label="Saved (UTC)", kind="text"),
            ],
            sortable=True,
            filterable=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="count", label="Saved reports", kind="kpi"),
                CardSlot(key="status", label="Status", kind="badge"),
            ],
        ),
        methodology=(
            "RPT keeps report documents in runtime/reports/<id>.json. Each file is written "
            "atomically and holds the id, title, saved_at stamp and the document. list returns "
            "the newest reports first and counts unreadable files as skipped. save requires a "
            "document with a blocks list and refuses documents above 2 MB. load and delete need "
            "an existing id. Nothing is fetched from a provider; market figures in a report are "
            "read by the Report Builder pane from their own sources and stamped there."
        ),
        field_dict={
            "rows[].id": FieldDef(description="Report slug id.", source="store"),
            "rows[].title": FieldDef(description="Saved report title.", source="store"),
            "rows[].blocks": FieldDef(unit="count", description="Number of blocks in the saved document.", source="store"),
            "rows[].saved_at": FieldDef(description="UTC time of the last save.", source="store"),
            "count": FieldDef(unit="count", description="Number of saved reports returned by list.", source="store"),
            "report.document": FieldDef(description="The saved report document, returned by load.", source="store"),
        },
        provenance=ProvenanceSpec(
            require_source_list=False,
            require_as_of=False,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="rpt_save_rejects_document_without_blocks",
                description="save with a document that has no blocks list returns input_error and writes nothing.",
                inputs={"action": "save", "title": "x", "document": {"title": "x"}},
                assertions=["status_equals_input_error", "store_unchanged"],
            ),
            SemanticTest(
                name="rpt_load_roundtrips_document",
                description="A document saved with save is returned unchanged by load.",
                inputs={"action": "load", "id": "saved-report"},
                assertions=["document_equals_saved", "saved_at_present"],
            ),
            SemanticTest(
                name="rpt_rejects_path_traversal_ids",
                description="ids containing path separators or dots are refused and never touch files outside the reports folder.",
                inputs={"action": "load", "id": "../secrets"},
                assertions=["status_equals_input_error"],
            ),
        ],
    )


__all__ = ["rpt"]
