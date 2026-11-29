"""FILES — managed file store under the app data folder.

FILES is internal: it lists, previews, writes and moves files inside the
managed store (state/files) and never calls a provider. Source is the value
each producer (NOTE export, Save As, upload) recorded when it wrote the file.
Deletes are recoverable through the trash folder.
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
def files() -> FunctionManifest:
    return FunctionManifest(
        code="FILES",
        name="File Manager",
        category=Category.MISC,
        intent=(
            "Manage the files showMe stores on this device: list with source and size, preview text, upload, "
            "Save As, rename, recoverable delete and restore, with storage used against an operator budget."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.CRYPTO, AssetClass.FX, AssetClass.BOND],
        inputs=[
            InputSpec(
                name="action",
                label="Action",
                control=ControlKind.SELECT,
                required=False,
                description="list, preview, upload, save_as, rename, delete or restore.",
                options=["list", "preview", "upload", "save_as", "rename", "delete", "restore"],
            ),
            InputSpec(
                name="name",
                label="File name",
                control=ControlKind.TEXT,
                required=False,
                description="Managed file name for preview, upload, save_as, rename and delete.",
            ),
            InputSpec(
                name="new_name",
                label="New name",
                control=ControlKind.TEXT,
                required=False,
                description="Target name for rename.",
            ),
            InputSpec(
                name="names",
                label="Files",
                control=ControlKind.TEXT,
                required=False,
                description="Comma-separated file names for a bulk delete.",
            ),
            InputSpec(
                name="content",
                label="Content",
                control=ControlKind.TEXT,
                required=False,
                description="File content for upload or save_as (text, or base64 with encoding=base64).",
            ),
            InputSpec(
                name="encoding",
                label="Encoding",
                control=ControlKind.SELECT,
                required=False,
                description="text (UTF-8) or base64 for binary uploads.",
                options=["text", "base64"],
            ),
            InputSpec(
                name="overwrite",
                label="Overwrite",
                control=ControlKind.BOOLEAN,
                required=False,
                description="Replace an existing file with the same name instead of adding a suffix.",
            ),
            InputSpec(
                name="trash_name",
                label="Trash item",
                control=ControlKind.TEXT,
                required=False,
                description="Trash entry name to restore.",
            ),
            InputSpec(
                name="q",
                label="Search",
                control=ControlKind.TEXT,
                required=False,
                description="Case-insensitive file name search.",
            ),
            InputSpec(
                name="type",
                label="Type",
                control=ControlKind.TEXT,
                required=False,
                description="Extension filter such as md, txt or csv; all by default.",
            ),
            InputSpec(
                name="source",
                label="Source",
                control=ControlKind.SELECT,
                required=False,
                description="Filter by the producer recorded at write time.",
                options=["all", "NOTE", "SAVE_AS", "UPLOAD", "UNKNOWN"],
            ),
            InputSpec(
                name="budget_mb",
                label="Storage budget",
                control=ControlKind.NUMBER,
                required=False,
                description="Operator guideline for managed storage in MB. Not a hard quota.",
                unit="MB",
                min=1,
                max=1000000,
            ),
        ],
        defaults={"action": "list", "source": "all", "type": "all"},
        provider_chain=ProviderChain(
            primary="internal",
            fallbacks=[],
            acceptable_modes=[DataMode.CACHED_SNAPSHOT, DataMode.NOT_CONFIGURED],
        ),
        caching=CachingPolicy(ttl_seconds=0, scope="per_input", persist=False),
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
                ColumnSpec(key="name", label="Name", kind="text"),
                ColumnSpec(key="type", label="Type", kind="tag"),
                ColumnSpec(key="source", label="Source", kind="tag"),
                ColumnSpec(key="size_bytes", label="Size", kind="number", unit="B"),
                ColumnSpec(key="added", label="Added", kind="datetime"),
            ],
            sortable=True,
            filterable=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="files", label="Files", kind="kpi"),
                CardSlot(key="used", label="Used", kind="kpi"),
                CardSlot(key="budget", label="Budget", kind="kpi"),
            ],
        ),
        methodology=(
            "FILES works only inside the managed store under the app data folder. Each write records a source "
            "(NOTE, SAVE_AS or UPLOAD) and an added time; files without a record report source UNKNOWN. Writes go "
            "to a temporary file and are renamed into place. Deletes move files to a trash folder that can be "
            "restored. Storage used is the byte total of the store; the budget is an operator guideline, so the "
            "page says so and never blocks a write."
        ),
        field_dict={
            "rows[].source": FieldDef(description="Producer recorded at write time, or UNKNOWN.", source="store"),
            "rows[].size_bytes": FieldDef(unit="B", description="On-disk size in bytes.", source="filesystem"),
            "rows[].added": FieldDef(unit="iso8601", description="When showMe stored the file.", source="store"),
            "storage.used_bytes": FieldDef(unit="B", description="Total bytes of managed files.", source="filesystem"),
            "storage.used_pct": FieldDef(unit="%", description="Used bytes as a share of the budget; null when no budget is set.", source="computed"),
            "preview.text": FieldDef(description="First 65,536 characters of a text file; null for binary or empty files.", source="filesystem"),
        },
        provenance=ProvenanceSpec(
            require_source_list=False,
            require_as_of=True,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="files_upload_then_list_round_trip",
                description="An upload appears in the list with source UPLOAD and its byte size.",
                inputs={"action": "upload", "name": "notes.txt", "content": "hello"},
                assertions=["row_present_after_reload", "source_is_UPLOAD", "size_bytes_is_5"],
            ),
            SemanticTest(
                name="files_delete_is_recoverable",
                description="A deleted file moves to the trash and restore brings it back with its original source.",
                inputs={"action": "delete", "names": "notes.txt"},
                assertions=["file_absent_from_store", "trash_lists_item", "restore_returns_file"],
            ),
            SemanticTest(
                name="files_rejects_path_traversal",
                description="Names with path separators or a leading dot are refused before any disk access.",
                inputs={"action": "rename", "name": "../secret", "new_name": "x"},
                assertions=["input_error_returned", "no_file_outside_store_touched"],
            ),
            SemanticTest(
                name="files_binary_preview_is_not_rendered",
                description="A file with a NUL byte in its first 8 KB is reported as binary with no text.",
                inputs={"action": "preview", "name": "image.bin"},
                assertions=["binary_true", "text_null"],
            ),
        ],
    )


__all__ = ["files"]
