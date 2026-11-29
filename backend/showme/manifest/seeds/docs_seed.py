"""DOCS — generated function reference built from the manifest registry.

DOCS is internal: it reads the manifest registry and the handler registry, and
calls no provider. Each page reflects the metadata the function panes use, so
the reference cannot drift from the code.
"""
from __future__ import annotations

from ..enums import AssetClass, Category, ControlKind, DataMode
from ..registry import manifest
from ..spec import (
    CachingPolicy,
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
def docs() -> FunctionManifest:
    return FunctionManifest(
        code="DOCS",
        name="Help",
        category=Category.MISC,
        intent=(
            "Browse the function reference: one generated page per function with its intent, inputs, output "
            "fields, methodology and provider chain, read from the same registry the panes use."
        ),
        asset_classes=[AssetClass.EQUITY, AssetClass.CRYPTO, AssetClass.FX, AssetClass.BOND],
        inputs=[
            InputSpec(
                name="action",
                label="Action",
                control=ControlKind.SELECT,
                required=False,
                description="catalog lists functions; function returns one generated page.",
                options=["catalog", "function"],
            ),
            InputSpec(
                name="code",
                label="Function code",
                control=ControlKind.TEXT,
                required=False,
                description="Function code for action=function, such as DES.",
            ),
            InputSpec(
                name="q",
                label="Search",
                control=ControlKind.TEXT,
                required=False,
                description="Case-insensitive search over code, name, intent and methodology.",
            ),
            InputSpec(
                name="category",
                label="Category",
                control=ControlKind.TEXT,
                required=False,
                description="Manifest category value to filter the catalog; all by default.",
            ),
        ],
        defaults={"action": "catalog", "category": "all"},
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
            cards=False,
            warnings=True,
            next_actions=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="code", label="Code", kind="text"),
                ColumnSpec(key="name", label="Name", kind="text"),
                ColumnSpec(key="category", label="Category", kind="tag"),
                ColumnSpec(key="intent", label="Intent", kind="text"),
                ColumnSpec(key="input_count", label="Inputs", kind="number"),
            ],
            sortable=True,
            filterable=True,
        ),
        methodology=(
            "DOCS generates each page from the manifest registry at request time. The catalog lists every "
            "registered manifest; action=function returns the full page for one code, including its input "
            "controls, output field dictionary, primary and fallback providers, and semantic test names. "
            "has_handler reports whether a backend handler is registered for the code."
        ),
        field_dict={
            "function.methodology": FieldDef(description="Methodology text from the manifest.", source="manifest"),
            "function.fields": FieldDef(description="Output field dictionary entries from the manifest.", source="manifest"),
            "function.has_handler": FieldDef(description="True when the handler registry can dispatch the code.", source="registry"),
            "as_of": FieldDef(unit="iso8601", description="Time the reference was generated.", source="computed"),
        },
        provenance=ProvenanceSpec(
            require_source_list=False,
            require_as_of=True,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="docs_catalog_lists_registered_functions",
                description="The catalog contains every registered manifest code with its category.",
                inputs={"action": "catalog"},
                assertions=["rows_match_registry", "categories_sum_to_count"],
            ),
            SemanticTest(
                name="docs_unknown_code_is_input_error",
                description="A code with no manifest returns input_error instead of an empty page.",
                inputs={"action": "function", "code": "ZZZZ"},
                assertions=["status_input_error", "no_function_payload"],
            ),
            SemanticTest(
                name="docs_no_provider_calls",
                description="DOCS reads in-process metadata only and never opens an upstream HTTP call.",
                inputs={},
                assertions=["no_outbound_http"],
            ),
        ],
    )


__all__ = ["docs"]
