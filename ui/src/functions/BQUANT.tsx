/**
 * BQUANT — notebook pane backed by a local Python kernel.
 *
 * Tabs
 *   Notebook   code and Markdown cells. Code runs in one Python subprocess per
 *              session on this machine; nothing starts until "Start kernel".
 *              Cells keep their variables until the kernel is stopped, reaches a
 *              time limit, or is interrupted (those reset it, and the pane says so).
 *   Library    bundled example notebooks with a tier filter. "Open as copy" never
 *              touches the bundled file.
 *   Readiness  the JupyterLab bridge probe, kept for users who run their own Jupyter.
 *
 * Honesty: outputs are exactly what the kernel returned. Each run records the
 * Python version and duration; a run that did not finish is an error, never a success.
 * Notebook sources persist per viewer in localStorage; saved .ipynb files are
 * downloads, so nothing is written to the sidecar's files on your behalf.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import {
  ConfirmDialog,
  DataGrid,
  type DataGridColumn,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  StatusDivider,
  StatusSection,
  Tabs,
} from "@/design-system";
import { PaneState } from "@/design-system/PaneState";
import { copyTextToClipboard } from "@/design-system/clipboard";
import { runFunction } from "@/lib/functions";
import { useFunction } from "@/lib/useFunction";
import { toast } from "@/lib/toast";
import { pickNotebookWithNativeDialog, saveTextWithNativeDialog } from "@/lib/file-pickers";
import { FunctionControlGroup, LoadStatePill } from "./function-controls";
import {
  listNotebookFiles,
  readNotebookFromFiles,
  saveNotebookToFiles,
  type NotebookFileRow,
} from "./bquant-files";
import type { FunctionPaneProps } from "./registry-types";
import {
  CELL_TIME_LIMITS_S,
  applyRunResult,
  CELL_TITLE_MAX,
  cellIndex,
  clearAllOutputs,
  createCell,
  deleteCell,
  duplicateCell,
  insertCell,
  ipynbToCells,
  markRunning,
  moveCell,
  notebookDocumentText,
  parseNotebookText,
  NOTEBOOK_STORAGE_KEY,
  renameCell,
  renderMarkdown,
  reorderCell,
  restoreSources,
  serializeSources,
  setCellSource,
  timeLimitLabel,
  type CellOutput,
  type CellRunRecord,
  type NotebookCell,
} from "./bquant-notebook";

/* ── backend contract ─────────────────────────────────────────────────── */

type KernelUiState = "not_started" | "idle" | "busy" | "dead" | "stopped";

interface KernelInfo {
  kernel_state?: string;
  python?: string | null;
  packages?: Record<string, string | null>;
  reset_note?: string | null;
}

interface ActionPayload {
  request?: "ok" | "error";
  status?: string;
  reason?: string;
  session_id?: string | null;
  kernel?: KernelInfo;
  run?: CellRunRecord & { run_id?: string };
  interrupted?: boolean;
  examples?: ExampleRow[];
  notebook?: unknown;
  interpreters?: InterpreterRow[];
  note?: string | null;
  as_of?: string | null;
}

/** One Python environment the sidecar probed. Missing numpy or pandas is null (not installed there). */
interface InterpreterRow {
  path: string;
  origin: string;
  usable: boolean;
  version: string | null;
  numpy: string | null;
  pandas: string | null;
  reason: string | null;
}

interface ExampleRow {
  name: string;
  title: string;
  tier: string;
  topic: string | null;
  cells: number;
  readable: boolean;
}

const POLL_MS = 400;
const REQUEST_SLACK_MS = 20_000;

async function callAction(
  action: string,
  params: Record<string, unknown> = {},
  timeoutMs?: number,
): Promise<ActionPayload> {
  const res = await runFunction<ActionPayload>("BQUANT", {
    params: { action, ...params },
    timeoutMs,
  });
  return (res?.data ?? {}) as ActionPayload;
}

function kernelLabel(state: KernelUiState): { text: string; tone: "positive" | "warn" | "negative" | "muted" } {
  switch (state) {
    case "idle":
      return { text: "KERNEL IDLE", tone: "positive" };
    case "busy":
      return { text: "KERNEL BUSY", tone: "warn" };
    case "dead":
      return { text: "KERNEL STOPPED · restarts on next run", tone: "negative" };
    case "stopped":
      return { text: "KERNEL STOPPED", tone: "negative" };
    default:
      return { text: "KERNEL NOT STARTED", tone: "muted" };
  }
}

function toUiKernelState(raw: string | undefined): KernelUiState {
  if (raw === "idle") return "idle";
  if (raw === "busy" || raw === "interrupting") return "busy";
  if (raw === "dead") return "dead";
  if (raw === "stopped") return "stopped";
  return "not_started";
}

function requestErrorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function readStoredSources(): NotebookCell[] | null {
  try {
    return restoreSources(window.localStorage.getItem(NOTEBOOK_STORAGE_KEY));
  } catch {
    return null;
  }
}

function writeStoredSources(cells: NotebookCell[]): void {
  try {
    window.localStorage.setItem(NOTEBOOK_STORAGE_KEY, serializeSources(cells));
  } catch {
    /* private window or blocked storage: the notebook still works in memory */
  }
}

const STARTER: NotebookCell[] = [
  { ...createCell("markdown", "# Notebook\n\nRun a code cell with **Ctrl+Enter** (Shift+Enter runs and moves on). Start the kernel first.\n") },
  {
    ...createCell(
      "code",
      "payload = sm.fn(\"GP\", symbol=\"AAPL\")\nprint(\"sources:\", payload.get(\"sources\"))\npayload.get(\"warnings\")\n",
    ),
  },
];

/* ── pane ─────────────────────────────────────────────────────────────── */

type TabId = "notebook" | "library" | "readiness";

export function BQUANTPane({ code }: FunctionPaneProps) {
  const [tab, setTab] = useState<TabId>("notebook");
  const [cells, setCells] = useState<NotebookCell[]>(() => readStoredSources() ?? STARTER);
  const cellsRef = useRef(cells);
  cellsRef.current = cells;
  const [sessionId, setSessionId] = useState<string | null>(null);
  const sessionRef = useRef<string | null>(null);
  sessionRef.current = sessionId;
  const [kernelState, setKernelState] = useState<KernelUiState>("not_started");
  const [kernel, setKernel] = useState<KernelInfo>({});
  const [busyCellId, setBusyCellId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [timeoutS, setTimeoutS] = useState<number>(60);
  // Python environment choice. The list is probed the first time the picker opens (not on mount), so
  // opening the pane never spawns interpreter probes.
  const [interpreters, setInterpreters] = useState<InterpreterRow[] | null>(null);
  const [interpreterPath, setInterpreterPath] = useState("");
  const [interpreterNote, setInterpreterNote] = useState<string | null>(null);
  const [interpreterAsOf, setInterpreterAsOf] = useState<string | null>(null);
  const [interpreterLoading, setInterpreterLoading] = useState(false);
  const interpreterRequested = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [pendingReplace, setPendingReplace] = useState<{ cells: NotebookCell[]; label: string; name: string } | null>(null);
  const [notebookName, setNotebookName] = useState("bquant-notebook");
  const [filesRows, setFilesRows] = useState<NotebookFileRow[] | null>(null);
  const mounted = useRef(true);
  const fileInput = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    writeStoredSources(cells);
  }, [cells]);

  const kernelFromPayload = useCallback((payload: ActionPayload) => {
    if (payload.kernel) {
      setKernel(payload.kernel);
      setKernelState(toUiKernelState(payload.kernel.kernel_state));
    }
  }, []);

  const loadInterpreters = useCallback(async () => {
    if (interpreterRequested.current) return;
    interpreterRequested.current = true;
    setInterpreterLoading(true);
    try {
      const payload = await callAction("interpreters", {}, 90_000);
      if (!mounted.current) return;
      if (payload.request === "ok") {
        setInterpreters(payload.interpreters ?? []);
        setInterpreterNote(payload.note ?? null);
        setInterpreterAsOf(payload.as_of ?? null);
      } else {
        setInterpreters([]);
        setInterpreterNote(payload.reason ?? "The Python environments could not be listed.");
      }
    } catch (err) {
      if (!mounted.current) return;
      interpreterRequested.current = false;
      setInterpreterNote(requestErrorText(err, "The Python environments could not be listed."));
    } finally {
      if (mounted.current) setInterpreterLoading(false);
    }
  }, []);

  const startKernel = useCallback(async () => {
    setNotice(null);
    const params: Record<string, unknown> = sessionRef.current ? { session_id: sessionRef.current } : {};
    if (interpreterPath) params.interpreter = interpreterPath;
    let payload: ActionPayload;
    try {
      payload = await callAction("kernel_start", params, 90_000);
    } catch (err) {
      if (!mounted.current) return;
      setNotice(requestErrorText(err, "The kernel did not start."));
      setKernelState("not_started");
      return;
    }
    if (!mounted.current) return;
    if (payload.request !== "ok" || !payload.session_id) {
      setNotice(payload.reason ?? "The kernel did not start.");
      setKernelState("not_started");
      return;
    }
    setSessionId(payload.session_id);
    kernelFromPayload(payload);
  }, [kernelFromPayload, interpreterPath]);

  const stopKernel = useCallback(async () => {
    const id = sessionRef.current;
    if (!id) return;
    setNotice(null);
    let payload: ActionPayload = {};
    try {
      payload = await callAction("kernel_stop", { session_id: id });
    } catch (err) {
      if (!mounted.current) return;
      setNotice(requestErrorText(err, "The kernel could not be stopped."));
      return;
    }
    if (!mounted.current) return;
    setSessionId(null);
    setBusyCellId(null);
    setKernel(payload.kernel ?? {});
    setKernelState("not_started");
  }, []);

  const interruptKernel = useCallback(async () => {
    const id = sessionRef.current;
    if (!id) return;
    let payload: ActionPayload;
    try {
      payload = await callAction("kernel_interrupt", { session_id: id });
    } catch (err) {
      if (!mounted.current) return;
      setNotice(requestErrorText(err, "The kernel did not answer the interrupt."));
      return;
    }
    if (!mounted.current) return;
    kernelFromPayload(payload);
  }, [kernelFromPayload]);

  /** A cell that could not finish is an error on that cell; the pane is never left BUSY. */
  const failCell = useCallback((cellId: string, ename: string, evalue: string) => {
    setCells((prev) => applyRunResult(prev, cellId, { status: "error", outputs: [{ type: "error", ename, evalue }] }));
    setBusyCellId(null);
  }, []);

  /** After a failed request the kernel state is unknown: ask the backend instead of guessing. */
  const refreshKernel = useCallback(async () => {
    const id = sessionRef.current;
    if (!id) return;
    try {
      const payload = await callAction("kernel_status", { session_id: id });
      if (mounted.current) kernelFromPayload(payload);
    } catch {
      if (mounted.current) setKernelState("dead");
    }
  }, [kernelFromPayload]);

  const runCell = useCallback(
    async (cellId: string): Promise<void> => {
      const id = sessionRef.current;
      const cell = cellsRef.current.find((c) => c.id === cellId);
      if (!cell || cell.type !== "code") return;
      if (!id) {
        setNotice("Start the kernel before running cells.");
        return;
      }
      setNotice(null);
      setCells((prev) => markRunning(prev, cellId));
      setBusyCellId(cellId);
      setKernelState("busy");
      const limit = timeoutS;
      let started: ActionPayload;
      try {
        started = await callAction(
          "kernel_run",
          { session_id: id, cell_id: cellId, code: cell.source, timeout_s: limit },
          (limit + 30) * 1000 + REQUEST_SLACK_MS,
        );
      } catch (err) {
        if (!mounted.current) return;
        failCell(cellId, "RequestFailed", requestErrorText(err, "The cell could not be sent to the kernel."));
        void refreshKernel();
        return;
      }
      if (!mounted.current) return;
      if (started.request !== "ok" || !started.run?.run_id) {
        failCell(cellId, "RunNotStarted", started.reason ?? "The cell did not start.");
        if (started.kernel) kernelFromPayload(started);
        return;
      }
      const runId = started.run.run_id;
      for (;;) {
        await new Promise((resolve) => window.setTimeout(resolve, POLL_MS));
        if (!mounted.current) return;
        let polled: ActionPayload;
        try {
          polled = await callAction("kernel_poll", { session_id: id, run_id: runId });
        } catch (err) {
          if (!mounted.current) return;
          failCell(cellId, "RequestFailed", requestErrorText(err, "The kernel stopped answering while the cell ran."));
          void refreshKernel();
          return;
        }
        if (!mounted.current) return;
        if (polled.request !== "ok" || !polled.run) {
          failCell(cellId, "RunLost", polled.reason ?? "The run was lost.");
          return;
        }
        if (polled.run.status !== "running") {
          setCells((prev) => applyRunResult(prev, cellId, polled.run ?? {}));
          if (polled.kernel) kernelFromPayload(polled);
          setBusyCellId(null);
          return;
        }
      }
    },
    [failCell, kernelFromPayload, refreshKernel, timeoutS],
  );

  const runAll = useCallback(async () => {
    for (const cell of cellsRef.current) {
      if (!mounted.current) return;
      if (cell.type !== "code" || !cell.source.trim()) continue;
      await runCell(cell.id);
    }
  }, [runCell]);

  const onCellKey = (cell: NotebookCell, e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.shiftKey) {
      e.preventDefault();
      void runCell(cell.id);
    } else if (e.key === "Enter" && e.shiftKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      void runCell(cell.id);
      const index = cellIndex(cellsRef.current, cell.id);
      if (index >= 0 && index < cellsRef.current.length - 1) {
        setFocusId(cellsRef.current[index + 1].id);
      } else {
        const inserted = insertCell(cellsRef.current, "code", cell.id);
        setCells(inserted.cells);
        setFocusId(inserted.id);
      }
    } else if (e.key === "Escape" && busyCellId === cell.id) {
      e.preventDefault();
      void interruptKernel();
    }
  };

  const addCell = (type: "code" | "markdown") => {
    const after = focusId ?? cellsRef.current[cellsRef.current.length - 1]?.id ?? null;
    const inserted = insertCell(cellsRef.current, type, after);
    setCells(inserted.cells);
    setFocusId(inserted.id);
    if (type === "markdown") setEditingId(inserted.id);
  };

  const replaceNotebook = (next: NotebookCell[]) => {
    setCells(next);
    setFocusId(null);
    setEditingId(null);
  };

  /** The name changes only when the replacement actually happens (a cancelled replace keeps the old name). */
  const requestReplace = (next: NotebookCell[], label: string, name: string) => {
    const hasWork = cellsRef.current.some((c) => c.source.trim() !== "");
    if (hasWork) {
      setPendingReplace({ cells: next, label, name });
      return;
    }
    setNotebookName(name);
    replaceNotebook(next);
  };

  const onFilePicked = async (file: File | undefined) => {
    if (!file) return;
    try {
      const parsed = parseNotebookText(await file.text());
      requestReplace(parsed.cells, file.name, file.name.replace(/\.ipynb$/i, "") || "bquant-notebook");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "This file could not be opened.");
    }
  };

  /**
   * Save as .ipynb. In the desktop app the native save dialog picks the location and the file is
   * written there; cancelling keeps the notebook as it is. In the browser build the file downloads.
   */
  const saveNotebook = async () => {
    setNotice(null);
    const text = notebookDocumentText(cellsRef.current, new Date().toISOString());
    const fileName = `${notebookName || "bquant-notebook"}.ipynb`;
    const outcome = await saveTextWithNativeDialog(fileName, text);
    if (!mounted.current) return;
    if (outcome.status === "cancelled") return;
    if (outcome.status === "saved") {
      toast.success(`Saved ${outcome.path}`);
      return;
    }
    if (outcome.status === "failed") {
      setNotice(outcome.message);
      return;
    }
    const blob = new Blob([text], { type: "application/x-ipynb+json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  /**
   * Open .ipynb. The desktop app shows the native open dialog and reads the chosen file; the
   * browser build uses the file input. The notebook is replaced only after the file parses.
   */
  const openNotebookFile = async () => {
    setNotice(null);
    const outcome = await pickNotebookWithNativeDialog();
    if (!mounted.current) return;
    if (outcome.status === "cancelled") return;
    if (outcome.status === "unavailable") {
      fileInput.current?.click();
      return;
    }
    if (outcome.status === "failed") {
      setNotice(outcome.message);
      return;
    }
    try {
      const parsed = parseNotebookText(outcome.text);
      requestReplace(parsed.cells, outcome.name, outcome.name.replace(/\.ipynb$/i, "") || "bquant-notebook");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : `${outcome.name} could not be read as a notebook.`);
    }
  };

  /** Save the notebook into the FILES store (the same nbformat 4 text as the download). */
  const saveToFiles = async () => {
    setNotice(null);
    const name = `${notebookName.trim() || "bquant-notebook"}.ipynb`;
    const result = await saveNotebookToFiles(name, notebookDocumentText(cellsRef.current, new Date().toISOString()));
    if (!mounted.current) return;
    if (!result.ok) {
      setNotice(result.reason);
      return;
    }
    toast.success(
      result.value.renamed
        ? `Saved to FILES as ${result.value.savedAs} (a file with that name already existed)`
        : `Saved to FILES as ${result.value.savedAs}`,
    );
  };

  /** List the notebooks in FILES so one can be opened. */
  const toggleFilesPanel = async () => {
    if (filesRows !== null) {
      setFilesRows(null);
      return;
    }
    setNotice(null);
    const result = await listNotebookFiles();
    if (!mounted.current) return;
    if (!result.ok) {
      setNotice(result.reason);
      return;
    }
    setFilesRows(result.value);
  };

  /** Open a notebook from FILES: read in full, parse, then replace (after confirmation when work is on screen). */
  const openFromFiles = async (name: string) => {
    setNotice(null);
    const read = await readNotebookFromFiles(name);
    if (!mounted.current) return;
    if (!read.ok) {
      setNotice(read.reason);
      return;
    }
    try {
      const parsed = parseNotebookText(read.value);
      setFilesRows(null);
      requestReplace(parsed.cells, name, name.replace(/\.ipynb$/i, "") || "bquant-notebook");
      setTab("notebook");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : `${name} could not be read as a notebook.`);
    }
  };

  const openExample = async (name: string, title: string) => {
    setNotice(null);
    let payload: ActionPayload;
    try {
      payload = await callAction("example", { name });
    } catch (err) {
      if (!mounted.current) return;
      setNotice(requestErrorText(err, "The example could not be loaded."));
      return;
    }
    if (!mounted.current) return;
    if (payload.request !== "ok") {
      setNotice(payload.reason ?? "The example could not be opened.");
      return;
    }
    try {
      const parsed = ipynbToCells(payload.notebook);
      requestReplace(parsed.cells, title, name.replace(/\.ipynb$/i, ""));
      setTab("notebook");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "The example could not be read.");
    }
  };

  // Stop the kernel process when the pane unmounts (no orphan subprocess).
  useEffect(() => {
    return () => {
      const id = sessionRef.current;
      if (id) callAction("kernel_stop", { session_id: id }).catch(() => undefined);
    };
  }, []);

  const label = kernelLabel(kernelState);
  const executed = cells.filter((c) => c.type === "code" && c.executionCount !== null).length;
  const lastCell = [...cells].reverse().find((c) => c.durationMs !== null) ?? null;
  const pythonVersion = kernel.python ?? lastCell?.python ?? null;

  const deleteTarget = pendingDelete ? cells.find((c) => c.id === pendingDelete) : undefined;

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title="BQuant Notebook"
          subtitle="Python cells on this machine · runs only after you start the kernel"
          trailing={
            <FunctionControlGroup>
              <Pill tone={label.tone} variant="soft" withDot={false}>
                {label.text}
              </Pill>
            </FunctionControlGroup>
          }
        />
        <PaneBody>
          <div className="u-grid-gap-14" style={{ display: "grid", gap: 10 }}>
            <Tabs
              variant="segmented"
              ariaLabel="BQuant sections"
              active={tab}
              onChange={(id) => setTab(id as TabId)}
              items={[
                { id: "notebook", label: "Notebook" },
                { id: "library", label: "Library" },
                { id: "readiness", label: "Readiness" },
              ]}
            />

            {tab === "notebook" ? (
              <NotebookTab
                cells={cells}
                kernelState={kernelState}
                kernelInfo={kernel}
                notice={notice}
                busyCellId={busyCellId}
                focusId={focusId}
                editingId={editingId}
                navOpen={navOpen}
                timeoutS={timeoutS}
                notebookName={notebookName}
                interpreters={interpreters}
                interpreterPath={interpreterPath}
                interpreterNote={interpreterNote}
                interpreterAsOf={interpreterAsOf}
                interpreterLoading={interpreterLoading}
                onInterpreterPath={setInterpreterPath}
                onOpenInterpreters={() => void loadInterpreters()}
                onStart={() => void startKernel()}
                onStop={() => void stopKernel()}
                onInterrupt={() => void interruptKernel()}
                onRunCell={(id) => void runCell(id)}
                onRunAll={() => void runAll()}
                onClearOutputs={() => setCells((prev) => clearAllOutputs(prev))}
                onAddCell={addCell}
                onMove={(id, delta) => setCells((prev) => moveCell(prev, id, delta))}
                onDuplicate={(id) => setCells((prev) => duplicateCell(prev, id))}
                onRename={(id, title) => setCells((prev) => renameCell(prev, id, title))}
                onReorder={(fromId, toId) =>
                  setCells((prev) => {
                    const to = cellIndex(prev, toId);
                    return to < 0 ? prev : reorderCell(prev, fromId, to);
                  })
                }
                onAskDelete={(id) => setPendingDelete(id)}
                onSource={(id, source) => setCells((prev) => setCellSource(prev, id, source))}
                onFocusCell={(id) => setFocusId(id)}
                onEditMarkdown={(id) => setEditingId(id)}
                onCellKey={onCellKey}
                onToggleNav={() => setNavOpen((v) => !v)}
                onTimeout={(value) => setTimeoutS(value)}
                onNameChange={setNotebookName}
                onOpenFile={() => void openNotebookFile()}
                onSave={() => void saveNotebook()}
                filesRows={filesRows}
                onSaveFiles={() => void saveToFiles()}
                onToggleFiles={() => void toggleFilesPanel()}
                onOpenFromFile={(name) => void openFromFiles(name)}
                onJumpTo={(id) => {
                  setFocusId(id);
                  setEditingId(null);
                }}
              />
            ) : null}
            {tab === "library" ? <LibraryTab onOpen={(name, title) => void openExample(name, title)} /> : null}
            {tab === "readiness" ? <ReadinessTab code={code} /> : null}
          </div>
          <input
            ref={fileInput}
            type="file"
            accept=".ipynb,application/json"
            aria-label="Open notebook file"
            style={{ display: "none" }}
            onChange={(e) => {
              void onFilePicked(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        </PaneBody>
        <PaneFooter>
          <StatusSection label="kernel" value={label.text.split(" · ")[0].toLowerCase()} />
          <StatusDivider />
          <StatusSection label="python" value={pythonVersion ?? "—"} />
          <StatusDivider />
          <StatusSection label="runs" value={executed} />
          <StatusDivider />
          <StatusSection label="last cell" value={lastCell?.durationMs != null ? `${lastCell.durationMs.toFixed(0)} ms` : "—"} />
          <StatusDivider />
          <StatusSection label="source" value="local Python kernel" />
        </PaneFooter>
      </Pane>
      <ConfirmDialog
        open={deleteTarget !== undefined}
        title="Delete this cell?"
        body="The cell's source and outputs are removed from this notebook. There is no undo."
        confirmLabel="Delete cell"
        destructive
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          if (pendingDelete) setCells((prev) => deleteCell(prev, pendingDelete));
          setPendingDelete(null);
        }}
      />
      <ConfirmDialog
        open={pendingReplace !== null}
        title="Replace the current notebook?"
        body={`Opening ${pendingReplace?.label ?? "this notebook"} replaces the cells on screen. Save the current notebook first if you want to keep it.`}
        confirmLabel="Replace"
        destructive
        onCancel={() => setPendingReplace(null)}
        onConfirm={() => {
          if (pendingReplace) {
            setNotebookName(pendingReplace.name);
            replaceNotebook(pendingReplace.cells);
          }
          setPendingReplace(null);
        }}
      />
    </div>
  );
}

/* ── notebook tab ─────────────────────────────────────────────────────── */

interface NotebookTabProps {
  cells: NotebookCell[];
  kernelState: KernelUiState;
  kernelInfo: KernelInfo;
  notice: string | null;
  busyCellId: string | null;
  focusId: string | null;
  editingId: string | null;
  navOpen: boolean;
  timeoutS: number;
  notebookName: string;
  interpreters: InterpreterRow[] | null;
  interpreterPath: string;
  interpreterNote: string | null;
  interpreterAsOf: string | null;
  interpreterLoading: boolean;
  onInterpreterPath: (path: string) => void;
  onOpenInterpreters: () => void;
  onStart: () => void;
  onStop: () => void;
  onInterrupt: () => void;
  onRunCell: (id: string) => void;
  onRunAll: () => void;
  onClearOutputs: () => void;
  onAddCell: (type: "code" | "markdown") => void;
  onMove: (id: string, delta: -1 | 1) => void;
  onDuplicate: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onReorder: (fromId: string, toId: string) => void;
  onAskDelete: (id: string) => void;
  onSource: (id: string, source: string) => void;
  onFocusCell: (id: string) => void;
  onEditMarkdown: (id: string | null) => void;
  onCellKey: (cell: NotebookCell, e: KeyboardEvent<HTMLTextAreaElement>) => void;
  onToggleNav: () => void;
  onTimeout: (value: number) => void;
  onNameChange: (name: string) => void;
  onOpenFile: () => void;
  onSave: () => void;
  filesRows: NotebookFileRow[] | null;
  onSaveFiles: () => void;
  onToggleFiles: () => void;
  onOpenFromFile: (name: string) => void;
  onJumpTo: (id: string) => void;
}

function NotebookTab(p: NotebookTabProps) {
  const started = p.kernelState === "idle" || p.kernelState === "busy";
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <div role="toolbar" aria-label="Notebook actions" style={toolbarStyle}>
        {started ? (
          <button type="button" className="btn" onClick={p.onStop}>
            Stop kernel
          </button>
        ) : (
          <button type="button" className="btn" onClick={p.onStart}>
            Start kernel
          </button>
        )}
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span style={mutedStyle}>Python</span>
          <select
            aria-label="Python environment"
            value={p.interpreterPath}
            disabled={started}
            onChange={(e) => p.onInterpreterPath(e.target.value)}
            onFocus={p.onOpenInterpreters}
            onMouseDown={p.onOpenInterpreters}
            title={p.interpreterAsOf ? `Detected ${p.interpreterAsOf}` : "Python environments are detected when you open this list"}
            style={{ ...selectStyle, maxWidth: 320 }}
          >
            <option value="">Default interpreter</option>
            {(p.interpreters ?? [])
              .filter((row) => row.usable)
              .map((row) => (
                <option key={row.path} value={row.path} title={row.path}>
                  {`Python ${row.version ?? "?"} · numpy ${row.numpy ?? "not installed"} · pandas ${row.pandas ?? "not installed"}`}
                </option>
              ))}
          </select>
          {p.interpreterLoading ? <span style={mutedStyle}>Detecting…</span> : null}
          {!p.interpreterLoading && p.interpreterAsOf ? (
            <span style={mutedStyle}>Detected {p.interpreterAsOf}</span>
          ) : null}
        </label>
        <button type="button" className="btn" onClick={p.onInterrupt} disabled={p.kernelState !== "busy"}>
          Interrupt
        </button>
        <button type="button" className="btn" onClick={p.onRunAll} disabled={!started}>
          Run all
        </button>
        <button type="button" className="btn" onClick={p.onClearOutputs}>
          Clear outputs
        </button>
        <button type="button" className="btn" onClick={() => p.onAddCell("code")}>
          + Code
        </button>
        <button type="button" className="btn" onClick={() => p.onAddCell("markdown")}>
          + Text
        </button>
        <button type="button" className="btn" onClick={p.onOpenFile}>
          Open .ipynb
        </button>
        <button type="button" className="btn" onClick={p.onSave}>
          Save .ipynb
        </button>
        <button type="button" className="btn" onClick={p.onSaveFiles}>
          Save to FILES
        </button>
        <button type="button" className="btn" aria-expanded={p.filesRows !== null} onClick={p.onToggleFiles}>
          Open from FILES
        </button>
        <button type="button" className="btn" aria-pressed={p.navOpen} onClick={p.onToggleNav}>
          Cells
        </button>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, marginLeft: "auto" }}>
          <span style={mutedStyle}>Cell limit</span>
          <select
            aria-label="Cell time limit"
            value={p.timeoutS}
            onChange={(e) => p.onTimeout(Number(e.target.value))}
            style={selectStyle}
          >
            {CELL_TIME_LIMITS_S.map((s) => (
              <option key={s} value={s}>
                {timeLimitLabel(s)}
              </option>
            ))}
          </select>
        </label>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span className="sr-only" style={srOnly}>
            Notebook name
          </span>
          <input
            aria-label="Notebook name"
            value={p.notebookName}
            onChange={(e) => p.onNameChange(e.target.value)}
            style={{ ...selectStyle, width: 150 }}
          />
        </label>
      </div>

      {p.kernelState === "dead" || p.kernelState === "stopped" ? (
        <div role="note" style={noteStyle}>
          Kernel is not running. Variables from before are gone; the next run starts a fresh process.
        </div>
      ) : null}
      {p.notice ? (
        <div role="alert" style={alertStyle}>
          {p.notice}
        </div>
      ) : null}
      {!started && p.interpreterNote ? (
        <div role="note" style={noteStyle}>
          {p.interpreterNote}
        </div>
      ) : null}
      {p.filesRows !== null ? (
        <section aria-label="Notebooks in FILES" style={noteStyle}>
          <strong>Notebooks in FILES</strong>
          {p.filesRows.length === 0 ? (
            <div style={mutedStyle}>No .ipynb files in FILES yet. Use Save to FILES first.</div>
          ) : (
            <ul style={{ listStyle: "none", padding: 0, margin: "6px 0 0", display: "grid", gap: 4 }}>
              {p.filesRows.map((row) => (
                <li key={row.name} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span style={monoStyle}>{row.name}</span>
                  <span style={mutedStyle}>{row.size_bytes.toLocaleString()} bytes</span>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => p.onOpenFromFile(row.name)}
                    aria-label={`Open ${row.name} from FILES`}
                    style={{ marginLeft: "auto" }}
                  >
                    Open
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
      {!started && p.kernelState === "not_started" ? (
        <div role="note" style={noteStyle}>
          Nothing runs until you start the kernel. It is a Python process on this machine, bound to this app and
          closed when you stop it or close the pane.
        </div>
      ) : null}

      <div style={{ display: "grid", gridTemplateColumns: p.navOpen ? "180px minmax(0, 1fr)" : "minmax(0, 1fr)", gap: 10 }}>
        {p.navOpen ? (
          <nav aria-label="Cell navigator" style={navStyle}>
            {p.cells.length === 0 ? <span style={mutedStyle}>No cells</span> : null}
            {p.cells.map((c, i) => (
              <button
                key={c.id}
                type="button"
                onClick={() => p.onJumpTo(c.id)}
                aria-current={p.focusId === c.id ? "true" : undefined}
                style={navItemStyle}
              >
                <span style={monoStyle}>
                  {i + 1}. {c.type === "markdown" ? "Text" : "Code"}
                </span>
                <span style={{ ...monoStyle, color: statusColor(c) }}>{statusWord(c, p.busyCellId)}</span>
              </button>
            ))}
          </nav>
        ) : null}

        <div style={{ display: "grid", gap: 10, minWidth: 0 }} aria-label="Notebook cells">
          {p.cells.length === 0 ? (
            <div style={noteStyle}>This notebook has no cells. Add a code or text cell above.</div>
          ) : null}
          {p.cells.map((cell, index) => (
            <CellView
              key={cell.id}
              cell={cell}
              index={index}
              total={p.cells.length}
              canRun={started && p.busyCellId === null}
              editing={p.editingId === cell.id}
              onRun={() => p.onRunCell(cell.id)}
              onMove={(d) => p.onMove(cell.id, d)}
              onDuplicate={() => p.onDuplicate(cell.id)}
              onRename={(title) => p.onRename(cell.id, title)}
              onDropFrom={(fromId) => p.onReorder(fromId, cell.id)}
              onDelete={() => p.onAskDelete(cell.id)}
              onSource={(s) => p.onSource(cell.id, s)}
              onFocus={() => p.onFocusCell(cell.id)}
              onEdit={() => p.onEditMarkdown(cell.id)}
              onDone={() => p.onEditMarkdown(null)}
              onKey={(e) => p.onCellKey(cell, e)}
              autoFocus={p.focusId === cell.id}
            />
          ))}
        </div>
      </div>
      {p.kernelInfo.packages ? (
        <div style={mutedStyle} aria-label="Kernel packages">
          {Object.entries(p.kernelInfo.packages)
            .map(([name, version]) => `${name} ${version ?? "not installed"}`)
            .join(" · ")}
        </div>
      ) : null}
    </div>
  );
}

function statusWord(cell: NotebookCell, busyCellId: string | null): string {
  if (cell.type === "markdown") return "text";
  if (cell.status === "running" || busyCellId === cell.id) return "running";
  if (cell.status === "ok") return "ok";
  if (cell.status === "error") return "error";
  return "idle";
}

function statusColor(cell: NotebookCell): string {
  if (cell.status === "ok") return "var(--positive)";
  if (cell.status === "error") return "var(--negative)";
  return "var(--text-mute)";
}

/** Drag payload type for reordering cells inside the notebook. */
const CELL_DRAG_TYPE = "application/x-bquant-cell";

interface CellViewProps {
  cell: NotebookCell;
  index: number;
  total: number;
  canRun: boolean;
  editing: boolean;
  autoFocus: boolean;
  onRun: () => void;
  onMove: (delta: -1 | 1) => void;
  onDuplicate: () => void;
  onRename: (title: string) => void;
  onDropFrom: (fromId: string) => void;
  onDelete: () => void;
  onSource: (source: string) => void;
  onFocus: () => void;
  onEdit: () => void;
  onDone: () => void;
  onKey: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
}

function CellView(p: CellViewProps) {
  const { cell } = p;
  const isMarkdown = cell.type === "markdown";
  const showEditor = !isMarkdown || p.editing || cell.source.trim() === "";
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  // Enter, Escape and blur can all end a rename. The flag stops the blur that
  // follows an Escape from saving the draft.
  const titleDone = useRef(false);
  const startRename = () => {
    titleDone.current = false;
    setTitleDraft(cell.title ?? "");
    setRenaming(true);
  };
  const finishRename = (save: boolean) => {
    if (titleDone.current) return;
    titleDone.current = true;
    if (save) p.onRename(titleDraft);
    setRenaming(false);
  };
  return (
    <section
      aria-label={`${isMarkdown ? "Text" : "Code"} cell ${p.index + 1}`}
      style={cellStyle}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        const fromId = e.dataTransfer.getData(CELL_DRAG_TYPE);
        if (!fromId) return;
        e.preventDefault();
        p.onDropFrom(fromId);
      }}
    >
      <header style={cellHeaderStyle}>
        <button
          type="button"
          className="btn"
          draggable
          aria-label={`Drag to reorder cell ${p.index + 1}`}
          title="Drag to reorder. The arrow buttons do the same from the keyboard."
          onDragStart={(e) => {
            e.dataTransfer.setData(CELL_DRAG_TYPE, cell.id);
            e.dataTransfer.effectAllowed = "move";
          }}
          style={{ cursor: "grab", paddingInline: 6 }}
        >
          ⠿
        </button>
        <span style={monoStyle}>
          [{isMarkdown ? "md" : cell.executionCount ?? " "}] {isMarkdown ? "Text" : "Code"} · {p.index + 1}/{p.total}
        </span>
        {renaming ? (
          <input
            aria-label={`Title of cell ${p.index + 1}`}
            value={titleDraft}
            maxLength={CELL_TITLE_MAX}
            autoFocus
            placeholder="Cell title"
            onChange={(e) => setTitleDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                finishRename(true);
              } else if (e.key === "Escape") {
                e.preventDefault();
                finishRename(false);
              }
            }}
            onBlur={() => finishRename(true)}
            style={{ ...selectStyle, minWidth: 160 }}
          />
        ) : cell.title ? (
          <strong style={{ fontSize: "var(--font-size-sm)" }}>{cell.title}</strong>
        ) : null}
        <span style={{ display: "inline-flex", gap: 4, marginLeft: "auto", flexWrap: "wrap" }}>
          <button type="button" className="btn" onClick={startRename} aria-label={`Rename cell ${p.index + 1}`}>
            Rename
          </button>
          {!isMarkdown ? (
            <button type="button" className="btn" onClick={p.onRun} disabled={!p.canRun} aria-label={`Run cell ${p.index + 1}`}>
              ▶ Run
            </button>
          ) : null}
          <button type="button" className="btn" onClick={() => p.onMove(-1)} disabled={p.index === 0} aria-label={`Move cell ${p.index + 1} up`}>
            ↑
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => p.onMove(1)}
            disabled={p.index >= p.total - 1}
            aria-label={`Move cell ${p.index + 1} down`}
          >
            ↓
          </button>
          <button type="button" className="btn" onClick={p.onDuplicate} aria-label={`Duplicate cell ${p.index + 1}`}>
            Duplicate
          </button>
          <button type="button" className="btn" onClick={p.onDelete} aria-label={`Delete cell ${p.index + 1}`}>
            Delete
          </button>
        </span>
      </header>
      {showEditor ? (
        <textarea
          aria-label={`${isMarkdown ? "Text" : "Code"} source ${p.index + 1}`}
          value={cell.source}
          spellCheck={false}
          rows={Math.min(14, Math.max(3, cell.source.split("\n").length))}
          autoFocus={p.autoFocus}
          onFocus={p.onFocus}
          onChange={(e) => p.onSource(e.target.value)}
          onKeyDown={p.onKey}
          onBlur={() => {
            if (isMarkdown && cell.source.trim() !== "") p.onDone();
          }}
          style={editorStyle}
          placeholder={isMarkdown ? "Markdown: # heading, - bullets, **bold**, `code`" : "Python. Ctrl+Enter runs this cell."}
        />
      ) : (
        <div
          role="button"
          tabIndex={0}
          aria-label={`Text cell ${p.index + 1}, press Enter to edit`}
          onClick={p.onEdit}
          onKeyDown={(e) => {
            if (e.key === "Enter") p.onEdit();
          }}
          className="bquant-markdown"
          style={markdownStyle}
          dangerouslySetInnerHTML={{ __html: renderMarkdown(cell.source) }}
        />
      )}
      {!isMarkdown && cell.resetNote ? <div style={mutedStyle}>{cell.resetNote}</div> : null}
      {!isMarkdown && cell.outputs.length > 0 ? <OutputList outputs={cell.outputs} index={p.index} /> : null}
      {!isMarkdown && cell.durationMs !== null ? (
        <div style={footnoteStyle}>
          {cell.durationMs.toFixed(0)} ms{cell.python ? ` · Python ${cell.python}` : ""}
        </div>
      ) : null}
    </section>
  );
}

function OutputList({ outputs, index }: { outputs: CellOutput[]; index: number }) {
  return (
    <div aria-label={`Outputs of cell ${index + 1}`} style={{ display: "grid", gap: 6 }}>
      {outputs.map((o, i) => {
        if (o.type === "html") {
          return (
            <iframe
              key={i}
              title={`HTML output ${i + 1} of cell ${index + 1}`}
              sandbox=""
              srcDoc={`<style>body{font:12px ui-monospace,monospace;color:#111;background:#fff;margin:6px}table{border-collapse:collapse}td,th{padding:2px 6px;border-bottom:1px solid #ddd;text-align:right}</style>${o.html ?? ""}`}
              style={{ width: "100%", height: 240, border: "1px solid var(--border-subtle)", borderRadius: 6, background: "#fff" }}
            />
          );
        }
        if (o.type === "png") {
          return (
            <img
              key={i}
              alt={`Figure ${i + 1} from cell ${index + 1}`}
              src={`data:image/png;base64,${o.data ?? ""}`}
              style={{ maxWidth: "100%", borderRadius: 6 }}
            />
          );
        }
        if (o.type === "error") {
          return (
            <pre key={i} style={{ ...outputStyle, color: "var(--negative)" }}>
              {`${o.ename ?? "Error"}: ${o.evalue ?? ""}${o.traceback ? `\n${o.traceback}` : ""}`}
            </pre>
          );
        }
        return (
          <pre key={i} style={{ ...outputStyle, color: o.type === "stderr" ? "var(--warn)" : "var(--text-primary)" }}>
            {o.text ?? ""}
          </pre>
        );
      })}
    </div>
  );
}

/* ── library tab ──────────────────────────────────────────────────────── */

const TIER_FILTERS = ["All", "Beginner", "Intermediate", "Hard"] as const;

function LibraryTab({ onOpen }: { onOpen: (name: string, title: string) => void }) {
  const [tier, setTier] = useState<(typeof TIER_FILTERS)[number]>("All");
  const { state, data, error, refetch } = useFunction<ActionPayload>({
    code: "BQUANT",
    params: { action: "examples" },
    autoRefreshMs: false,
  });
  const rows = useMemo(() => {
    const all = data?.data?.examples ?? [];
    return tier === "All" ? all : all.filter((r) => r.tier === tier);
  }, [data, tier]);

  const counts = useMemo(() => {
    const all = data?.data?.examples ?? [];
    return Object.fromEntries(TIER_FILTERS.map((t) => [t, t === "All" ? all.length : all.filter((r) => r.tier === t).length]));
  }, [data]);

  return (
    <div style={{ display: "grid", gap: 8 }}>
      <div role="group" aria-label="Filter by tier" style={toolbarStyle}>
        {TIER_FILTERS.map((t) => (
          <button key={t} type="button" className="btn" aria-pressed={tier === t} onClick={() => setTier(t)}>
            {t} <span style={mutedStyle}>{counts[t] ?? 0}</span>
          </button>
        ))}
      </div>
      <PaneState state={state} error={error} empty={rows.length === 0} emptyTitle="No example notebooks" emptyBody="No readable .ipynb examples are bundled with this build." onRetry={refetch}>
        <ul aria-label="Example notebooks" style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
          {rows.map((row) => (
            <li key={row.name} style={exampleRowStyle}>
              <div style={{ display: "grid", gap: 2, minWidth: 0 }}>
                <span style={{ color: "var(--text-primary)", fontWeight: 600 }}>{row.title}</span>
                <span style={mutedStyle}>
                  {row.name} · {row.cells} cells{row.topic ? ` · ${row.topic}` : ""}
                </span>
              </div>
              <Pill tone={row.tier === "Untagged" ? "muted" : "accent"} variant="soft" withDot={false}>
                {row.tier}
              </Pill>
              <button type="button" className="btn" disabled={!row.readable} onClick={() => onOpen(row.name, row.title)} aria-label={`Open ${row.title} as a copy`}>
                Open as copy
              </button>
            </li>
          ))}
        </ul>
      </PaneState>
    </div>
  );
}

/* ── readiness tab (the JupyterLab bridge probe) ─────────────────────── */

interface BQUANTRow {
  component?: string;
  status?: string;
  value?: string;
  action?: string;
}

interface BQUANTSummary {
  notebook_ready?: boolean;
  notebook_url?: string;
  examples_found?: number;
  preloaded_modules?: number;
}

interface BQUANTReadiness {
  status?: string;
  reason?: string | null;
  next_actions?: string[];
  rows?: BQUANTRow[];
  summary?: BQUANTSummary;
  methodology?: string;
}

function ReadinessTab({ code }: { code: string }) {
  const { state, data, error, refetch } = useFunction<BQUANTReadiness>({
    code,
    params: {},
  });

  const payload = data?.data;
  const status = payload?.status ?? "—";
  const configured = status === "ok";

  const COLS: DataGridColumn<BQUANTRow>[] = useMemo(
    () => [
      {
        key: "component",
        header: "Component",
        width: 170,
        sortable: true,
        render: (r) => <span style={monoStrongStyle}>{r.component ?? "—"}</span>,
      },
      {
        key: "status",
        header: "Readiness",
        width: 160,
        sortable: true,
        sortValue: (r) => readinessRank(r.status),
        render: (r) => {
          const s = r.status ?? "unknown";
          const tone =
            s === "configured" || s === "available" || s === "found"
              ? "positive"
              : s === "not_configured" || s === "missing"
                ? "negative"
                : "muted";
          return (
            <Pill tone={tone} variant="soft" withDot={false}>
              {s}
            </Pill>
          );
        },
      },
      {
        key: "value",
        header: "Detail",
        render: (r) => <span style={monoPrimaryStyle}>{r.value ?? "—"}</span>,
      },
      {
        key: "action",
        header: "What it needs",
        width: 300,
        render: (r) => <span style={bodyStyle}>{r.action ?? "—"}</span>,
      },
      {
        key: "copy",
        header: "",
        width: 74,
        render: (r) => (
          <button
            type="button"
            className="btn"
            title={`Copy ${r.component ?? "component"} value`}
            aria-label={`Copy ${r.component ?? "component"} value to clipboard`}
            onClick={() => copyTextToClipboard(r.value ?? r.action ?? "")}
            style={copyButtonStyle}
          >
            ⧉ copy
          </button>
        ),
      },
    ],
    [],
  );

  const rows = payload?.rows ?? [];

  return (
    <div style={{ display: "grid", gap: 8 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <Pill tone={configured ? "positive" : "negative"} variant="soft" withDot={false}>
          {configured ? "notebook ready" : "not configured"}
        </Pill>
        <LoadStatePill state={state} status={status} />
      </div>
      <PaneState
        state={state}
        error={error}
        empty={rows.length === 0}
        emptyTitle="No readiness manifest"
        emptyBody="BQUANT returned no readiness components — the notebook bridge is not installed."
        onRetry={refetch}
      >
        <div className="u-grid-gap-14" style={{ display: "grid", gap: 10 }}>
          {!configured ? (
            <div role="note" style={warnStyle} aria-label="BQUANT not-configured notice">
              <strong>BQuant is not configured.</strong> {payload?.reason ?? "No mounted Jupyter runtime was detected."} The
              Notebook tab does not need this bridge.
            </div>
          ) : null}
          <div role="note" style={noteStyle} aria-label="BQUANT would-render note">
            Once a Jupyter server is mounted by the ShowMe launcher and the notebook route answers its probe, the bridge is
            ready for {payload?.summary?.notebook_url ?? "/notebook"}. Readiness comes from the probe result, not from a
            flag. The Notebook tab does not need this bridge.
          </div>
          {(payload?.next_actions ?? []).length > 0 && !configured ? (
            <div style={actionsBoxStyle} aria-label="BQUANT next actions">
              <span style={sectionTitleStyle}>To enable BQuant</span>
              <ul style={actionsListStyle}>
                {(payload?.next_actions ?? []).map((a, i) => (
                  <li key={i}>{a}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <DataGrid
            columns={COLS}
            rows={rows}
            rowKey={(r, i) => `${r.component ?? "c"}-${i}`}
            density="compact"
            ariaLabel="BQUANT readiness checklist"
            defaultSortKey="component"
            defaultSortDir="none"
          />
        </div>
      </PaneState>
    </div>
  );
}

/* ── styles ────────────────────────────────────────────────────────── */

function readinessRank(status: string | undefined): number {
  const s = (status ?? "").toLowerCase();
  if (s === "configured" || s === "available" || s === "found" || s === "ok" || s === "ready") {
    return 0;
  }
  if (s === "not_configured" || s === "missing") return 1;
  return 2;
}

const toolbarStyle: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" };
const cellStyle: CSSProperties = {
  border: "1px solid var(--border-subtle)",
  borderRadius: 6,
  padding: "8px 10px",
  display: "grid",
  gap: 6,
  background: "var(--surface-1)",
  minWidth: 0,
};
const cellHeaderStyle: CSSProperties = { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" };
const editorStyle: CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-md)",
  color: "var(--text-primary)",
  background: "var(--bg)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  padding: 6,
  resize: "vertical",
};
const markdownStyle: CSSProperties = {
  color: "var(--text-primary)",
  fontSize: "var(--font-size-md)",
  lineHeight: 1.55,
  cursor: "text",
  minHeight: 20,
};
const outputStyle: CSSProperties = {
  margin: 0,
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-sm)",
  fontVariantNumeric: "tabular-nums",
  background: "var(--bg)",
  borderRadius: 4,
  padding: "6px 8px",
};
const footnoteStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  fontVariantNumeric: "tabular-nums",
};
const navStyle: CSSProperties = {
  display: "grid",
  gap: 4,
  alignContent: "start",
  border: "1px solid var(--border-subtle)",
  borderRadius: 6,
  padding: 6,
  maxHeight: 520,
  overflow: "auto",
};
const navItemStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  gap: 6,
  background: "transparent",
  border: "none",
  textAlign: "left",
  padding: "4px 6px",
  borderRadius: 4,
  color: "var(--text-primary)",
  cursor: "pointer",
};
const exampleRowStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "minmax(0,1fr) auto auto",
  alignItems: "center",
  gap: 10,
  border: "1px solid var(--border-subtle)",
  borderRadius: 6,
  padding: "8px 10px",
};
const selectStyle: CSSProperties = {
  fontSize: "var(--font-size-sm)",
  color: "var(--text-primary)",
  background: "var(--bg)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  padding: "2px 6px",
};
const mutedStyle: CSSProperties = { color: "var(--text-mute)", fontSize: "var(--font-size-sm)" };
const monoStyle: CSSProperties = { fontFamily: "JetBrains Mono, monospace", fontVariantNumeric: "tabular-nums", fontSize: "var(--font-size-sm)" };
const noteStyle: CSSProperties = {
  border: "1px solid var(--border-subtle)",
  borderRadius: 6,
  padding: "8px 10px",
  fontSize: "var(--font-size-md)",
  color: "var(--text-mute)",
};
const alertStyle: CSSProperties = {
  border: "1px solid var(--negative, var(--text-mute))",
  borderRadius: 6,
  padding: "8px 10px",
  color: "var(--text-primary)",
};
const srOnly: CSSProperties = { position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" };
const copyButtonStyle: CSSProperties = {
  fontSize: "var(--font-size-xs)",
  padding: "0 6px",
  height: 20,
  lineHeight: "20px",
  whiteSpace: "nowrap",
};
const warnStyle: CSSProperties = {
  border: "1px solid var(--negative, var(--text-mute))",
  borderRadius: 6,
  padding: "8px 10px",
  fontSize: "var(--font-size-md)",
  color: "var(--text-primary)",
};
const actionsBoxStyle: CSSProperties = {
  display: "grid",
  gap: 6,
  border: "1px solid var(--border-subtle)",
  borderRadius: 6,
  padding: "8px 10px",
};
const sectionTitleStyle: CSSProperties = {
  textTransform: "uppercase",
  letterSpacing: "0.08em",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  fontFamily: "JetBrains Mono, monospace",
};
const actionsListStyle: CSSProperties = {
  margin: 0,
  paddingLeft: 18,
  color: "var(--text-primary)",
  fontSize: "var(--font-size-md)",
  lineHeight: 1.6,
};
const bodyStyle: CSSProperties = { color: "var(--text-primary)" };
const monoStrongStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
  fontWeight: 600,
};
const monoPrimaryStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontVariantNumeric: "tabular-nums",
  color: "var(--text-primary)",
};
