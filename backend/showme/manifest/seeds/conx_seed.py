"""CONX — Data Connectors manifest.

One pane for every data connector showMe has: a catalogue generated from the
adapter modules (key, status, rate limit, last success), a per-connector test
(reachability and a free provider probe), a run of one documented endpoint with a
rows preview and CSV export, a five-step data-mapping wizard that saves reusable
datasets, a read-only Python environment view and the live stream-hub inspector.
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
def conx() -> FunctionManifest:
    return FunctionManifest(
        code="CONX",
        name="Data Connectors",
        category=Category.MISC,
        intent=(
            "Catalogue every data connector with its key requirement, status, rate limit and last "
            "successful call; test a connector against a free provider probe; run one documented "
            "endpoint with a rows preview and CSV export; map a JSON or CSV response to columns and "
            "save it as a reusable dataset; show the Python environment read-only; and inspect the "
            "live stream hub. No login is required."
        ),
        asset_classes=[],
        inputs=[
            InputSpec(
                name="action",
                label="Action",
                control=ControlKind.SELECT,
                required=True,
                description="Which connector view or operation to run.",
                options=[
                    "catalogue",
                    "test",
                    "run",
                    "inspect",
                    "map_preview",
                    "save_dataset",
                    "list_datasets",
                    "get_dataset",
                    "python_env",
                    "stream_topics",
                    "set_enabled",
                    "clone",
                    "feed_fetch",
                    "sources",
                ],
            ),
            InputSpec(
                name="connector_id",
                label="Connector",
                control=ControlKind.TEXT,
                required=False,
                description="Connector id from the catalogue, for example macro/fred.",
            ),
            InputSpec(
                name="endpoint",
                label="Endpoint",
                control=ControlKind.TEXT,
                required=False,
                description="Documented endpoint id of the connector.",
            ),
            InputSpec(
                name="params",
                label="Parameters (JSON)",
                control=ControlKind.TEXT,
                required=False,
                description="JSON object of the endpoint's documented parameters.",
            ),
            InputSpec(
                name="raw",
                label="Include raw JSON",
                control=ControlKind.BOOLEAN,
                required=False,
                description="Return the raw response text (capped) with a run.",
            ),
            InputSpec(
                name="payload_text",
                label="Sample (JSON or CSV)",
                control=ControlKind.TEXT,
                required=False,
                description="Pasted JSON response or CSV with a header row, for inspect and mapping.",
            ),
            InputSpec(
                name="rows_path",
                label="Rows path",
                control=ControlKind.TEXT,
                required=False,
                description="Dotted path to the row list in the sample, empty for the root.",
            ),
            InputSpec(
                name="mapping",
                label="Field mapping (JSON)",
                control=ControlKind.TEXT,
                required=False,
                description="JSON list of {column, path, type} objects; type is text, number, date or bool.",
            ),
            InputSpec(
                name="dataset_name",
                label="Dataset name",
                control=ControlKind.TEXT,
                required=False,
                description="Name for a dataset saved from the mapping.",
            ),
            InputSpec(
                name="dataset_id",
                label="Dataset id",
                control=ControlKind.TEXT,
                required=False,
                description="Saved dataset to open.",
            ),
        ],
        defaults={
            "action": "catalogue",
            "raw": False,
        },
        provider_chain=ProviderChain(
            primary="internal",
            fallbacks=[],
            acceptable_modes=[
                DataMode.LIVE_OFFICIAL,
                DataMode.PROVIDER_UNAVAILABLE,
                DataMode.NOT_CONFIGURED,
                DataMode.CACHED_SNAPSHOT,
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
                ColumnSpec(key="name", label="Connector", kind="text"),
                ColumnSpec(key="status", label="Status", kind="text"),
                ColumnSpec(key="last_success_at", label="Last success", kind="text"),
            ],
            sortable=True,
            filterable=True,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="count", label="Rows", kind="kpi"),
                CardSlot(key="status", label="Status", kind="badge"),
            ],
        ),
        methodology=(
            "CONX reads adapter attributes to build the catalogue without calling any provider. A "
            "connector test or run contacts only its documented free endpoint, with a 10 second "
            "timeout; a keyed endpoint reads its key from the environment or the Preferences vault and "
            "never returns it. Status is ready only after a successful call observed in this session, "
            "not_observed when none was seen, error with the redacted message of the last failure, and "
            "no_key when the key is missing. Mapping coerces values to the chosen type; a missing or "
            "unconvertible value is null and counted, never zero. Saved datasets live under the app data "
            "directory with their source and save time. The stream inspector shows the live hub's channel "
            "stats or hub_not_running. The Python view reads installed versions only and installs nothing."
        ),
        field_dict={
            "status": FieldDef(description="ok, input_error, provider_unavailable, key_missing, no_probe, hub_not_running or similar.", source="connector_state"),
            "rows": FieldDef(description="Catalogue rows, run preview rows, mapped rows, packages or stream channels.", source="connectors"),
            "count": FieldDef(description="Number of rows in the payload (full count for a run).", source="connectors"),
            "as_of": FieldDef(description="UTC time the view was built.", source="connectors"),
        },
        provenance=ProvenanceSpec(
            require_source_list=False,
            require_as_of=False,
            require_latency_ms=False,
        ),
        alerting=None,
        semantic_tests=[
            SemanticTest(
                name="conx_unknown_action_is_input_error",
                description="An unknown action returns input_error and no rows.",
                inputs={"action": "not_an_action"},
                assertions=["status_input_error", "rows_empty"],
            ),
        ],
    )


__all__ = ["conx"]
