"""BQUANT — notebook pane manifest.

The Notebook tab runs Python cells in a local kernel subprocess that starts
only when the user clicks Start kernel (actions kernel_start ... kernel_stop).
The ``status`` action is a separate, read-only readiness check of the optional
JupyterLab bridge; it never starts a kernel and never sets readiness from a flag.
"""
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
def bquant() -> FunctionManifest:
    return FunctionManifest(
        code="BQUANT",
        name="BQuant Notebook",
        category=Category.API_DEV,
        intent=(
            "Local notebook workspace: run Python cells in a kernel started by the user, list and "
            "open the bundled example notebooks, and report the JupyterLab bridge readiness "
            "(notebook URL, kernel modules, examples) without claiming execution it did not run."
        ),
        asset_classes=[
            AssetClass.EQUITY,
            AssetClass.ETF,
            AssetClass.CRYPTO,
            AssetClass.FX,
            AssetClass.COMMODITY,
            AssetClass.BOND,
        ],
        inputs=[
            InputSpec(
                name="notebook_url",
                label="Notebook URL",
                control=ControlKind.TEXT,
                required=False,
                description=(
                    "Notebook route path (default /notebook). BQUANT probes it on the loopback "
                    "Jupyter server named by SHOWME_JUPYTER_URL; non-loopback targets are refused."
                ),
            ),
            InputSpec(
                name="jupyter_running",
                label="Jupyter running",
                control=ControlKind.BOOLEAN,
                required=False,
                description=(
                    "Informational caller hint only. It is recorded in the summary but does not "
                    "change readiness; ok requires a successful loopback probe of the notebook route."
                ),
            ),
            InputSpec(
                name="action",
                label="Action",
                control=ControlKind.SELECT,
                required=False,
                options=[
                    "status",
                    "kernel_start",
                    "kernel_status",
                    "kernel_run",
                    "kernel_poll",
                    "kernel_interrupt",
                    "kernel_stop",
                    "interpreters",
                    "examples",
                    "example",
                ],
                description=(
                    "status (default) reports the Jupyter bridge readiness. The kernel_* actions run cells "
                    "in a local Python subprocess that starts only on kernel_start; interpreters lists the "
                    "Python environments that can run cells (probed, nothing installed); examples and example "
                    "list and read the bundled notebooks."
                ),
            ),
            InputSpec(
                name="interpreter",
                label="Python environment",
                control=ControlKind.TEXT,
                required=False,
                description=(
                    "Interpreter path for kernel_start, chosen from the interpreters action. A path that is not "
                    "in the detected list is refused; empty uses the default interpreter."
                ),
            ),
            InputSpec(
                name="session_id",
                label="Kernel session",
                control=ControlKind.TEXT,
                required=False,
                description="Kernel session id returned by kernel_start.",
            ),
            InputSpec(
                name="code",
                label="Cell source",
                control=ControlKind.TEXT,
                required=False,
                description="Python source of the cell to run (kernel_run).",
            ),
            InputSpec(
                name="cell_id",
                label="Cell id",
                control=ControlKind.TEXT,
                required=False,
                description="Notebook cell id, echoed back with the run.",
            ),
            InputSpec(
                name="run_id",
                label="Run id",
                control=ControlKind.TEXT,
                required=False,
                description="Run id returned by kernel_run (kernel_poll).",
            ),
            InputSpec(
                name="timeout_s",
                label="Cell time limit",
                control=ControlKind.NUMBER,
                required=False,
                min=1,
                max=1800,
                step=1,
                unit="s",
                description="Per-cell limit in seconds (1 to 1800). A cell over the limit is stopped with a TimeoutError.",
            ),
            InputSpec(
                name="name",
                label="Example",
                control=ControlKind.TEXT,
                required=False,
                description="Example notebook file name from the examples action.",
            ),
        ],
        defaults={
            "action": "status",
            "notebook_url": "/notebook",
            "jupyter_running": False,
            "timeout_s": 60,
        },
        # BQUANT's status action is a readiness pointer; kernel_* actions run cells locally.
        # data provider. acceptable_modes declares NOT_CONFIGURED so the UI
        # surfaces "no Jupyter mounted" without treating it as an error.
        provider_chain=ProviderChain(
            primary="internal",
            fallbacks=[],
            acceptable_modes=[
                DataMode.MODELED,
                DataMode.NOT_CONFIGURED,
            ],
        ),
        caching=CachingPolicy(ttl_seconds=60, scope="per_input", persist=False),
        output_contract=OutputContract(
            must_have=["status", "rows", "summary"],
            rows=True,
            series=False,
            cards=True,
            warnings=True,
            next_actions=True,
        ),
        table_schema=TableSchema(
            columns=[
                ColumnSpec(key="component", label="Component", kind="text"),
                ColumnSpec(key="status", label="Status", kind="tag"),
                ColumnSpec(key="value", label="Value", kind="text"),
                ColumnSpec(key="action", label="Next action", kind="text"),
            ],
            sortable=True,
            filterable=False,
        ),
        card_schema=CardSchema(
            slots=[
                CardSlot(key="notebook_ready", label="Notebook", kind="mode_pill"),
                CardSlot(key="notebook_url", label="URL", kind="badge"),
                CardSlot(key="examples_found", label="Examples", kind="kpi"),
                CardSlot(key="preloaded_modules", label="Modules", kind="kpi"),
                CardSlot(key="as_of", label="As of", kind="timestamp"),
            ],
        ),
        methodology=(
            "BQUANT is a local-only readiness check for the JupyterLab bridge. Status ok requires "
            "that the notebook route answers a short HTTP probe on a loopback address (the Jupyter "
            "base URL comes from SHOWME_JUPYTER_URL). The jupyter_running hint is recorded but never "
            "sets readiness. Kernel modules (showme.data, showme.functions, showme.portfolio) are "
            "reported available only when they import, and example notebooks are the .ipynb files in "
            "the backend examples folder. Cell execution is a separate set of actions (kernel_*) that run only "
            "after kernel_start; a failed or timed-out cell is reported as an error with its reason, never as success."
        ),
        field_dict={
            "status": FieldDef(description="ok when a notebook runtime is reachable; not_configured otherwise.", source="bquant"),
            "rows[].component": FieldDef(description="Notebook integration surface being checked.", source="bquant"),
            "rows[].status": FieldDef(description="Readiness of the component.", source="bquant"),
            "rows[].value": FieldDef(description="Route, module list, or example path discovered.", source="bquant"),
            "rows[].action": FieldDef(description="Next concrete action for the user.", source="bquant"),
            "summary.notebook_ready": FieldDef(description="True iff configured.", source="bquant"),
            "summary.examples_found": FieldDef(unit="count", description="How many example notebooks exist.", source="bquant"),
            "summary.preloaded_modules": FieldDef(unit="count", description="Count of kernel modules that import successfully.", source="bquant"),
        },
        provenance=ProvenanceSpec(
            require_source_list=True,
            require_as_of=True,
            require_latency_ms=True,
        ),
        semantic_tests=[
            SemanticTest(
                name="bquant_no_jupyter_returns_not_configured",
                description="With no jupyter_running hint and no example notebooks present, BQUANT reports status=not_configured.",
                inputs={"jupyter_running": False},
                assertions=[
                    "status == 'not_configured'",
                    "summary.notebook_ready == False",
                    "next_actions_non_empty",
                ],
            ),
            SemanticTest(
                name="bquant_jupyter_hint_alone_does_not_mark_ready",
                description="jupyter_running=True without a successful loopback probe keeps status=not_configured.",
                inputs={"jupyter_running": True},
                assertions=[
                    "status == 'not_configured'",
                    "summary.notebook_ready == False",
                ],
            ),
            SemanticTest(
                name="bquant_reports_importable_kernel_modules",
                description="summary.preloaded_modules counts only the kernel modules that import (0..3).",
                inputs={},
                assertions=["0 <= summary.preloaded_modules <= 3"],
            ),
            SemanticTest(
                name="bquant_no_silent_notebook_execution",
                description="The status action is readiness reporting only: it never starts a kernel or claims a cell ran.",
                inputs={},
                assertions=["status_action_starts_no_kernel"],
            ),
        ],
    )


__all__ = ["bquant"]
