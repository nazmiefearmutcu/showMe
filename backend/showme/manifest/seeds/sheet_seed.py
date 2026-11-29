"""SHEET — Spreadsheet pane manifest.

The workbook is edited in the browser; the backend holds the autosaved workspace
(runtime state under the app data directory) and performs XLSX conversion through
/api/sheet/xlsx/import and /api/sheet/xlsx/export. The handler reports workspace
status only and never returns data rows.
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
def sheet() -> FunctionManifest:
    return FunctionManifest(
        code="SHEET",
        name="Spreadsheet",
        category=Category.MISC,
        intent=(
            "Local spreadsheet with formulas, multiple sheets, CSV and XLSX import and export, "
            "and an autosaved workspace on this machine. No provider and no login."
        ),
        asset_classes=[],
        inputs=[
            InputSpec(
                name="action",
                label="Action",
                control=ControlKind.SELECT,
                required=True,
                description="Report workspace status (the only action).",
                options=["status"],
            ),
        ],
        defaults={
            "action": "status",
        },
        provider_chain=ProviderChain(
            primary="internal",
            fallbacks=[],
            acceptable_modes=[
                DataMode.CACHED_SNAPSHOT,
                DataMode.NOT_CONFIGURED,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=0, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "rows", "count"],
            rows=True,
            series=False,
            cards=True,
            warnings=True,
            next_actions=False,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="saved_at", label="Saved", kind="text"),
            ],
            sortable=False,
            filterable=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="sheet_count", label="Sheets", kind="kpi"),
                CardSlot(key="status", label="Status", kind="badge"),
            ],
        ),
        methodology=(
            "SHEET keeps the workbook in the browser and autosaves it to the app data directory "
            "(state/sheet/workspace.json, atomic replace). The status action reports whether a "
            "saved workspace exists, its sheet count and save time. rows is always empty: the "
            "spreadsheet never returns fabricated or demo values. XLSX import reads cached formula "
            "values and caps each sheet at 10,000 rows and 200 columns, with a notice when cut."
        ),
        field_dict={
            "saved": FieldDef(description="True when an autosaved workspace exists.", source="store"),
            "saved_at": FieldDef(description="UTC time of the last autosave.", source="store"),
            "sheet_count": FieldDef(description="Sheets in the saved workspace.", source="store"),
            "rows": FieldDef(description="Always empty; cell data lives in the browser workbook.", source="none"),
        },
        provenance=ProvenanceSpec(
            require_source_list=False,
            require_as_of=False,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="sheet_status_never_returns_rows",
                description="status returns an empty rows list and count 0 whatever the workspace holds.",
                inputs={"action": "status"},
                assertions=["rows_empty", "count_zero"],
            ),
        ],
    )


__all__ = ["sheet"]
