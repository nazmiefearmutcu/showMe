"""MCP - MCP Servers registry snapshot.

Lists external MCP servers from the local registry with runtime status, tool counts and last
errors, and the showMe categories exported to MCP clients. Read-only; the pane performs
start, stop, restart and tool toggles through the /api/mcp routes.
"""
from __future__ import annotations

from ..enums import (
    Category,
    DataMode,
)
from ..registry import manifest
from ..spec import (
    CachingPolicy,
    ColumnSpec,
    FieldDef,
    FunctionManifest,
    OutputContract,
    ProvenanceSpec,
    ProviderChain,
    SemanticTest,
    TableSchema,
)


@manifest()
def mcp() -> FunctionManifest:
    return FunctionManifest(
        code="MCP",
        name="MCP Servers",
        category=Category.API_DEV,
        intent=(
            "External MCP servers registered in showMe: runtime status, tool counts and last errors, "
            "plus the showMe categories exported to MCP clients. Every row names its status; nothing "
            "is started or called by this function."
        ),
        asset_classes=[],
        inputs=[],
        defaults={},
        provider_chain=ProviderChain(
            primary="internal",
            fallbacks=[],
            acceptable_modes=[DataMode.LIVE_OFFICIAL],
        ),
        caching=CachingPolicy(ttl_seconds=5, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["rows", "summary", "methodology", "field_dictionary"],
            rows=True,
            series=False,
            cards=False,
            warnings=True,
            next_actions=False,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="name", label="Server", kind="text"),
                ColumnSpec(key="transport", label="Transport", kind="tag"),
                ColumnSpec(key="status", label="Status", kind="tag"),
                ColumnSpec(key="tool_count", label="Tools", kind="number"),
                ColumnSpec(key="last_error", label="Last error", kind="text"),
            ],
            sortable=True,
            filterable=True,
        ),
        methodology=(
            "MCP Servers reads the local registry of external MCP servers. Status and tool counts come "
            "from this process; a server that is not running has a null tool count, never zero."
        ),
        field_dict={
            "rows": FieldDef(description="One row per registered MCP server.", source="showme-mcp-registry"),
            "summary": FieldDef(description="Counts of servers, running and errored, and enabled export categories.", source="derived"),
            "methodology": FieldDef(description="How the registry status is read.", source="static"),
            "field_dictionary": FieldDef(description="Meaning of each row field.", source="static"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="mcp_stopped_server_has_null_tool_count",
                description="A server that is not running reports tool_count null, never zero.",
                inputs={},
                assertions=["tool_count_null_when_stopped"],
            ),
        ],
    )


__all__ = ["mcp"]
