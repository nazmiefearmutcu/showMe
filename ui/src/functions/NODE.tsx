/**
 * NODE — Workflow Editor. A canvas for building PAPER-by-default workflows
 * from showMe data functions, transforms, logic, alerts and orders.
 *
 * Canvas: pan (drag background), zoom (wheel), drag nodes, connect typed
 * ports, select/move/delete, copy/paste/duplicate, undo/redo, minimap.
 * Run toolbar: PAPER banner; LIVE needs a typed confirmation for that run.
 * Honesty: missing values are gaps (null), every run states its mode and
 * time, and function nodes report provider failures instead of zeros.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  Pane,
  PaneHeader,
  PaneFooter,
  Pill,
  Tabs,
  Toolbar,
  ToolbarGroup,
  ToolbarSpacer,
  copyTextToClipboard,
} from "@/design-system";
import { useAppStore } from "@/lib/store";
import { runFunction } from "@/lib/functions";
import {
  DEFAULT_VIEWPORT,
  NODE_WIDTH,
  PORT_GAP,
  PORT_START_Y,
  edgePath,
  fitViewport,
  graphBounds,
  groupPalette,
  nearestInputPort,
  nodeHeight,
  portPosition,
  previewOutput,
  screenToWorld,
  stateStyle,
  zoomAt,
  type Point,
  type Viewport,
} from "@/workflow/canvas-geom";
import { buildNodeCatalog, FUNCTION_KIND_PREFIX } from "@/workflow/catalog";
import { fetchManifests, manifestStore, useManifestStore } from "@/manifest/registry";
import {
  addNode,
  connect,
  commitHistory,
  copySubgraph,
  createHistory,
  duplicateSubgraph,
  emptyGraph,
  moveNode,
  pasteSubgraph,
  redoHistory,
  removeEdges,
  removeNodes,
  undoHistory,
  updateNode,
  type Clipboard,
  type GraphHistory,
  type PortRef,
} from "@/workflow/graph-ops";
import {
  LIVE_CONFIRMATION_TEXT,
  formatRunLog,
  liveGate,
  runGraph,
  type NodeState,
  type RunResult,
} from "@/workflow/execute";
import { payloadFromEnvelope, type RunMode } from "@/workflow/executors";
import {
  WORKFLOW_TEMPLATES,
  type TemplateCategory,
  type WorkflowTemplate,
} from "@/workflow/templates";
import { exportWorkflow, importWorkflow } from "@/workflow/serialize";
import { browserDraftStorage, loadDraft, saveDraft } from "@/workflow/draft";
import { isRecord } from "@/workflow/types";
import type {
  JsonValue,
  NodeCatalog,
  NodeDef,
  NodeInstance,
  ParamSpec,
  WorkflowGraph,
} from "@/workflow/types";

const CATEGORY_LABEL: Record<TemplateCategory, string> = {
  research: "Research",
  trading: "Trading",
  risk: "Risk",
  reporting: "Reporting",
};
const CATEGORIES: TemplateCategory[] = ["research", "trading", "risk", "reporting"];
const MINIMAP_W = 160;
const MINIMAP_H = 100;
const LABEL_MAX_CHARS = 24;
const FALLBACK_W = 800;
const FALLBACK_H = 500;

type DragState =
  | { kind: "pan"; sx: number; sy: number; tx: number; ty: number }
  | { kind: "move"; sx: number; sy: number; k: number; origin: Record<string, Point> }
  | { kind: "connect" };

interface Connecting {
  from: PortRef;
  cursor: Point;
}

const button: CSSProperties = {
  fontSize: 12,
  padding: "4px 9px",
  borderRadius: 4,
  border: "1px solid var(--border-strong)",
  background: "var(--surface-1)",
  color: "var(--text-primary)",
  cursor: "pointer",
};
const primaryButton: CSSProperties = {
  ...button,
  border: "1px solid var(--accent)",
  background: "var(--accent)",
  color: "var(--bg)",
};
const dangerButton: CSSProperties = {
  ...button,
  border: "1px solid var(--negative)",
  background: "var(--negative)",
  color: "var(--bg)",
};
const muted: CSSProperties = { color: "var(--text-mute)", fontSize: 11 };
const input: CSSProperties = {
  width: "100%",
  fontSize: 12,
  padding: "3px 6px",
  background: "var(--surface-1)",
  color: "var(--text-primary)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  boxSizing: "border-box",
};
const sectionTitle: CSSProperties = {
  fontSize: 11,
  margin: "8px 0 4px",
  color: "var(--text-mute)",
  textTransform: "uppercase",
};
const overlay: CSSProperties = {
  position: "fixed",
  inset: 0,
  background: "rgba(0,0,0,0.45)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  zIndex: 50,
};
const dialogBox: CSSProperties = {
  background: "var(--surface-2)",
  color: "var(--text-primary)",
  border: "1px solid var(--border-strong)",
  borderRadius: 8,
  padding: 16,
  width: "min(520px, 92vw)",
  maxHeight: "86vh",
  overflow: "auto",
};

function displayName(node: NodeInstance, def: NodeDef | undefined): string {
  const text = node.label?.trim() || def?.label || node.kind;
  return text.length > LABEL_MAX_CHARS ? `${text.slice(0, LABEL_MAX_CHARS - 1)}…` : text;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toneColor(tone: string): string {
  switch (tone) {
    case "positive":
      return "var(--positive)";
    case "negative":
      return "var(--negative)";
    case "accent":
      return "var(--accent)";
    case "warn":
      return "var(--warn)";
    default:
      return "var(--text-mute)";
  }
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable
  );
}

function svgSize(svg: SVGSVGElement | null): { w: number; h: number } {
  const rect = svg?.getBoundingClientRect();
  return { w: rect?.width || FALLBACK_W, h: rect?.height || FALLBACK_H };
}

export function NODEPane() {
  const functionIndex = useAppStore((s) => s.functionIndex);
  // Manifests give function nodes typed params and result types. They load
  // in the background; until then function nodes keep the JSON params fallback.
  const manifestVersion = useManifestStore((s) => s.version);
  const manifests = useMemo(() => {
    // The store version is the cache key: a load or clear produces a new list.
    void manifestVersion;
    return manifestStore.all();
  }, [manifestVersion]);
  useEffect(() => {
    if (manifestStore.all().length === 0) {
      void fetchManifests().catch(() => undefined);
    }
  }, []);
  const catalog: NodeCatalog = useMemo(
    () => buildNodeCatalog(functionIndex, manifests),
    [functionIndex, manifests],
  );
  const defs = useMemo<ReadonlyMap<string, NodeDef>>(() => catalog, [catalog]);
  const functionCount = useMemo(
    () =>
      [...catalog.keys()].filter((kind) => kind.startsWith(FUNCTION_KIND_PREFIX)).length,
    [catalog],
  );

  const [history, setHistory] = useState<GraphHistory>(() =>
    createHistory(emptyGraph("nodeflow-1", "Untitled workflow")),
  );
  const graph = history.present;
  const [selected, setSelected] = useState<string[]>([]);
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  const [view, setView] = useState<Viewport>(DEFAULT_VIEWPORT);
  const [clip, setClip] = useState<Clipboard | null>(null);
  const [connecting, setConnecting] = useState<Connecting | null>(null);
  const [liveStates, setLiveStates] = useState<Record<string, NodeState>>({});
  const [result, setResult] = useState<RunResult | null>(null);
  const [running, setRunning] = useState(false);
  const [ranAt, setRanAt] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [leftTab, setLeftTab] = useState<"palette" | "templates">("palette");
  const [liveOpen, setLiveOpen] = useState(false);
  const [liveText, setLiveText] = useState("");
  const [deployOpen, setDeployOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const svgRef = useRef<SVGSVGElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const startGraphRef = useRef<WorkflowGraph | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const gate = useMemo(() => liveGate(graph, catalog), [graph, catalog]);
  const selectedIds = useMemo(
    () => selected.filter((id) => graph.nodes.some((node) => node.id === id)),
    [selected, graph],
  );
  const primaryId = selectedIds.length === 1 ? selectedIds[0] : null;
  const primaryNode = primaryId
    ? graph.nodes.find((node) => node.id === primaryId)
    : undefined;
  const primaryDef = primaryNode ? defs.get(primaryNode.kind) : undefined;
  const groups = useMemo(() => groupPalette(catalog.values(), query), [catalog, query]);

  const stateOf = (id: string): NodeState | undefined =>
    liveStates[id] ?? result?.nodes[id]?.state;

  const commit = useCallback((next: WorkflowGraph) => {
    setHistory((h) => commitHistory(h, next));
  }, []);

  const viewCenter = (): Point => {
    const { w, h } = svgSize(svgRef.current);
    return screenToWorld(view, w / 2, h / 2);
  };

  const worldFromClient = (clientX: number, clientY: number): Point => {
    const rect = svgRef.current?.getBoundingClientRect();
    return screenToWorld(view, clientX - (rect?.left ?? 0), clientY - (rect?.top ?? 0));
  };

  // Native wheel listener so the page does not scroll while zooming.
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const factor = event.deltaY < 0 ? 1.1 : 1 / 1.1;
      setView((v) =>
        zoomAt(v, event.clientX - rect.left, event.clientY - rect.top, factor),
      );
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const addAt = (kind: string, point: Point) => {
    try {
      const added = addNode(graph, catalog, kind, {
        x: Math.round(point.x),
        y: Math.round(point.y),
      });
      commit(added.graph);
      setSelected([added.nodeId]);
      setSelectedEdge(null);
    } catch (error) {
      setNotice(errorText(error));
    }
  };

  const deleteSelection = () => {
    if (selectedEdge) {
      commit(removeEdges(graph, [selectedEdge]));
      setSelectedEdge(null);
      return;
    }
    if (selectedIds.length === 0) return;
    commit(removeNodes(graph, selectedIds));
    setSelected([]);
  };

  const copySelection = () => {
    if (selectedIds.length === 0) return;
    setClip(copySubgraph(graph, selectedIds));
  };

  const pasteClip = () => {
    if (!clip || clip.nodes.length === 0) return;
    const pasted = pasteSubgraph(graph, clip);
    commit(pasted.graph);
    // Re-base the clipboard on what was just pasted, so the next paste steps
    // further away instead of stacking on the same spot.
    setClip(copySubgraph(pasted.graph, Object.values(pasted.idMap)));
    setSelected(Object.values(pasted.idMap));
    setSelectedEdge(null);
  };

  const duplicateSelection = () => {
    if (selectedIds.length === 0) return;
    const copied = duplicateSubgraph(graph, selectedIds);
    commit(copied.graph);
    setSelected(Object.values(copied.idMap));
    setSelectedEdge(null);
  };

  const nudgeSelection = (dx: number, dy: number) => {
    if (selectedIds.length === 0) return;
    let next = graph;
    for (const id of selectedIds) {
      const node = next.nodes.find((n) => n.id === id);
      if (node) next = moveNode(next, id, node.x + dx, node.y + dy);
    }
    commit(next);
  };

  const fitView = () => {
    const { w, h } = svgSize(svgRef.current);
    setView(fitViewport(graphBounds(graph, defs), w, h));
  };

  const execute = async (
    mode: RunMode,
    options: { liveConfirmation?: string; fromNodeId?: string } = {},
  ) => {
    if (running) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setLiveStates({});
    setNotice(null);
    try {
      const outcome = await runGraph(graph, catalog, {
        mode,
        liveConfirmation: options.liveConfirmation,
        fromNodeId: options.fromNodeId,
        cachedOutputs: options.fromNodeId ? result?.outputs : undefined,
        signal: controller.signal,
        runFunction: async (code, params: Record<string, JsonValue>) => {
          const response = await runFunction<unknown>(code, {
            params: params as Record<string, unknown>,
            signal: controller.signal,
          });
          return payloadFromEnvelope(response);
        },
        onEvent: (event) => setLiveStates((s) => ({ ...s, [event.nodeId]: event.state })),
      });
      setResult(outcome);
      setRanAt(new Date().toISOString());
      if (outcome.status === "refused" && outcome.refusedReason) {
        setNotice(outcome.refusedReason);
      }
    } catch (error) {
      setNotice(`Run failed: ${errorText(error)}`);
    } finally {
      abortRef.current = null;
      setRunning(false);
    }
  };

  const applyTemplate = (template: WorkflowTemplate) => {
    commit(template.graph);
    setSelected([]);
    setSelectedEdge(null);
    setResult(null);
    setRanAt(null);
    const { w, h } = svgSize(svgRef.current);
    setView(fitViewport(graphBounds(template.graph, defs), w, h));
    setLeftTab("palette");
  };

  const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.button !== 0) return;
    const target = event.target as Element;
    const portOut = target.getAttribute("data-port-out");
    const portId = target.getAttribute("data-port-id");
    const svg = svgRef.current;
    if (portOut && portId) {
      setConnecting({
        from: { node: portOut, port: portId },
        cursor: worldFromClient(event.clientX, event.clientY),
      });
      dragRef.current = { kind: "connect" };
      svg?.setPointerCapture(event.pointerId);
      return;
    }
    const nodeEl = target.closest("[data-node]");
    if (nodeEl) {
      const id = nodeEl.getAttribute("data-node") ?? "";
      let ids: string[];
      if (event.shiftKey) {
        ids = selectedIds.includes(id)
          ? selectedIds.filter((s) => s !== id)
          : [...selectedIds, id];
      } else {
        ids = selectedIds.includes(id) ? selectedIds : [id];
      }
      setSelected(ids);
      setSelectedEdge(null);
      const origin: Record<string, Point> = {};
      for (const node of graph.nodes) {
        if (ids.includes(node.id)) origin[node.id] = { x: node.x, y: node.y };
      }
      startGraphRef.current = graph;
      dragRef.current = {
        kind: "move",
        sx: event.clientX,
        sy: event.clientY,
        k: view.k,
        origin,
      };
      svg?.setPointerCapture(event.pointerId);
      return;
    }
    const edgeEl = target.closest("[data-edge]");
    if (edgeEl) {
      setSelectedEdge(edgeEl.getAttribute("data-edge"));
      setSelected([]);
      return;
    }
    if (!event.shiftKey) {
      setSelected([]);
      setSelectedEdge(null);
    }
    dragRef.current = {
      kind: "pan",
      sx: event.clientX,
      sy: event.clientY,
      tx: view.tx,
      ty: view.ty,
    };
    svg?.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    if (drag.kind === "pan") {
      const dx = event.clientX - drag.sx;
      const dy = event.clientY - drag.sy;
      setView((v) => ({ ...v, tx: drag.tx + dx, ty: drag.ty + dy }));
      return;
    }
    if (drag.kind === "move") {
      const base = startGraphRef.current;
      if (!base) return;
      const dx = (event.clientX - drag.sx) / drag.k;
      const dy = (event.clientY - drag.sy) / drag.k;
      const moved: WorkflowGraph = {
        ...base,
        nodes: base.nodes.map((node) => {
          const origin = drag.origin[node.id];
          return origin
            ? { ...node, x: Math.round(origin.x + dx), y: Math.round(origin.y + dy) }
            : node;
        }),
      };
      setHistory((h) => ({ ...h, present: moved }));
      return;
    }
    const cursor = worldFromClient(event.clientX, event.clientY);
    setConnecting((c) => (c ? { ...c, cursor } : c));
  };

  const onPointerUp = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    svgRef.current?.releasePointerCapture?.(event.pointerId);
    if (!drag) return;
    if (drag.kind === "move") {
      const base = startGraphRef.current;
      startGraphRef.current = null;
      if (base) setHistory((h) => commitHistory({ ...h, present: base }, h.present));
      return;
    }
    if (drag.kind === "connect" && connecting) {
      const target = nearestInputPort(graph, defs, connecting.cursor, 16 / view.k);
      setConnecting(null);
      if (!target) return;
      const linked = connect(graph, catalog, connecting.from, target);
      if (linked.ok) commit(linked.graph);
      else setNotice(linked.reason);
      return;
    }
    setConnecting(null);
  };

  const onDropPalette = (event: ReactDragEvent<SVGSVGElement>) => {
    event.preventDefault();
    const kind = event.dataTransfer.getData("text/plain");
    if (!kind || !catalog.has(kind)) return;
    addAt(kind, worldFromClient(event.clientX, event.clientY));
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isTypingTarget(event.target)) return;
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (event.key === "Escape") {
      setSelected([]);
      setSelectedEdge(null);
      setConnecting(null);
      return;
    }
    if (mod && key === "z" && !event.shiftKey) {
      event.preventDefault();
      setHistory((h) => undoHistory(h));
      return;
    }
    if (mod && ((key === "z" && event.shiftKey) || key === "y")) {
      event.preventDefault();
      setHistory((h) => redoHistory(h));
      return;
    }
    if (mod && key === "c") {
      event.preventDefault();
      copySelection();
      return;
    }
    if (mod && key === "v") {
      event.preventDefault();
      pasteClip();
      return;
    }
    if (mod && key === "d") {
      event.preventDefault();
      duplicateSelection();
      return;
    }
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      deleteSelection();
      return;
    }
    const step = event.shiftKey ? 10 : 1;
    if (event.key === "ArrowLeft") nudgeSelection(-step, 0);
    else if (event.key === "ArrowRight") nudgeSelection(step, 0);
    else if (event.key === "ArrowUp") nudgeSelection(0, -step);
    else if (event.key === "ArrowDown") nudgeSelection(0, step);
    else return;
    event.preventDefault();
  };

  const liveReady = !gate.requiresConfirmation || liveText === LIVE_CONFIRMATION_TEXT;
  const confirmLive = () => {
    if (!liveReady || running) return;
    const typed = liveText;
    setLiveOpen(false);
    setLiveText("");
    void execute("live", { liveConfirmation: typed });
  };

  const saveDraftNow = () => {
    const saved = saveDraft(browserDraftStorage(), graph);
    setNotice(saved.ok ? `Draft saved ${saved.value.savedAt}.` : saved.reason);
  };

  const restoreDraft = () => {
    const loaded = loadDraft(browserDraftStorage(), catalog);
    if (!loaded.ok) {
      setNotice(loaded.reason);
      return;
    }
    commit(loaded.value.graph);
    setSelected([]);
    setResult(null);
    setNotice(
      loaded.value.warnings.length > 0
        ? `Draft restored with warnings: ${loaded.value.warnings.join("; ")}`
        : `Draft restored (saved ${loaded.value.draft.savedAt}).`,
    );
  };

  const importNow = () => {
    const imported = importWorkflow(importText, catalog);
    if (!imported.graph) {
      setNotice(imported.error ?? "Import failed.");
      return;
    }
    commit(imported.graph);
    setSelected([]);
    setResult(null);
    const skipped = Object.entries(imported.skippedNodes)
      .map(([kind, count]) => `${count} x ${kind}`)
      .join(", ");
    const parts = [
      "Imported in PAPER mode.",
      skipped ? `Skipped unknown nodes: ${skipped}.` : "",
      imported.skippedEdgeCount > 0 ? `Dropped ${imported.skippedEdgeCount} edge(s).` : "",
      ...imported.warnings,
    ].filter((p) => p !== "");
    setNotice(parts.join(" "));
  };

  const exportCopy = () => {
    const ok = copyTextToClipboard(exportWorkflow(graph));
    setNotice(
      ok
        ? "Workflow JSON copied."
        : "Clipboard unavailable; copy the JSON from the import box instead.",
    );
  };

  // Minimap geometry: the union of graph bounds and the visible world rectangle.
  const { w: svgW, h: svgH } = svgSize(svgRef.current);
  const bounds = graphBounds(graph, defs);
  const viewRect = {
    x: -view.tx / view.k,
    y: -view.ty / view.k,
    w: svgW / view.k,
    h: svgH / view.k,
  };
  const miniBounds = {
    minX: Math.min(bounds?.minX ?? viewRect.x, viewRect.x),
    minY: Math.min(bounds?.minY ?? viewRect.y, viewRect.y),
    maxX: Math.max(bounds?.maxX ?? viewRect.x + viewRect.w, viewRect.x + viewRect.w),
    maxY: Math.max(bounds?.maxY ?? viewRect.y + viewRect.h, viewRect.y + viewRect.h),
  };
  const miniScale = Math.min(
    MINIMAP_W / Math.max(1, miniBounds.maxX - miniBounds.minX),
    MINIMAP_H / Math.max(1, miniBounds.maxY - miniBounds.minY),
  );
  const toMini = (x: number, y: number): Point => ({
    x: (x - miniBounds.minX) * miniScale,
    y: (y - miniBounds.minY) * miniScale,
  });
  const viewMini = toMini(viewRect.x, viewRect.y);

  const onMinimapClick = (event: ReactPointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const wx = (event.clientX - rect.left) / miniScale + miniBounds.minX;
    const wy = (event.clientY - rect.top) / miniScale + miniBounds.minY;
    setView((v) => ({ ...v, tx: svgW / 2 - wx * v.k, ty: svgH / 2 - wy * v.k }));
  };

  const selectedResult = primaryId ? result?.nodes[primaryId] : undefined;
  const selectedOutput = primaryId ? result?.outputs[primaryId] : undefined;

  const connectingStart = (() => {
    if (!connecting) return null;
    const fromNode = graph.nodes.find((n) => n.id === connecting.from.node);
    return fromNode
      ? portPosition(fromNode, defs.get(fromNode.kind), "out", connecting.from.port)
      : null;
  })();

  return (
    <Pane>
      <PaneHeader
        code="NODE"
        title="Workflow Editor"
        subtitle="PAPER by default. Function nodes read showMe data at run time; gaps stay gaps."
        trailing={
          <Pill tone={result?.mode === "live" ? "negative" : "accent"} withDot={false}>
            {result?.mode === "live" ? "LIVE run" : "PAPER"}
          </Pill>
        }
      />
      <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
        <Toolbar>
          <ToolbarGroup>
            <button
              type="button"
              style={primaryButton}
              disabled={running}
              onClick={() => void execute("paper")}
            >
              Run PAPER
            </button>
            <button
              type="button"
              style={button}
              disabled={running}
              onClick={() => {
                setLiveText("");
                setLiveOpen(true);
              }}
            >
              Run LIVE…
            </button>
            {running ? (
              <button
                type="button"
                style={dangerButton}
                onClick={() => abortRef.current?.abort()}
              >
                Stop
              </button>
            ) : null}
          </ToolbarGroup>
          <ToolbarGroup>
            <button
              type="button"
              style={button}
              onClick={() => setHistory((h) => undoHistory(h))}
              disabled={history.past.length === 0}
            >
              Undo
            </button>
            <button
              type="button"
              style={button}
              onClick={() => setHistory((h) => redoHistory(h))}
              disabled={history.future.length === 0}
            >
              Redo
            </button>
            <button type="button" style={button} onClick={fitView}>
              Fit view
            </button>
          </ToolbarGroup>
          <ToolbarSpacer />
          <button type="button" style={button} onClick={() => setDeployOpen(true)}>
            Deploy…
          </button>
        </Toolbar>

        <div
          role="status"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "6px 10px",
            borderBottom: "1px solid var(--border-subtle)",
            fontSize: 12,
            flexWrap: "wrap",
          }}
        >
          <Pill tone="accent" withDot={false}>
            PAPER
          </Pill>
          <span>{gate.banner}</span>
          {result?.status === "refused" && result.refusedReason ? (
            <span style={{ color: "var(--negative)" }}>
              Refused: {result.refusedReason}
            </span>
          ) : null}
          {ranAt ? (
            <span style={muted}>Last run {new Date(ranAt).toLocaleTimeString()}</span>
          ) : null}
        </div>
        {notice ? (
          <div
            role="alert"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "6px 10px",
              fontSize: 12,
              color: "var(--warn)",
              borderBottom: "1px solid var(--border-subtle)",
            }}
          >
            <span>{notice}</span>
            <ToolbarSpacer />
            <button type="button" style={button} onClick={() => setNotice(null)}>
              Dismiss
            </button>
          </div>
        ) : null}

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "230px minmax(0, 1fr) 270px",
            minHeight: 0,
            flex: 1,
          }}
        >
          <aside
            style={{
              borderRight: "1px solid var(--border-subtle)",
              padding: 8,
              overflow: "auto",
              minHeight: 0,
            }}
            aria-label="Node palette"
          >
            <Tabs
              variant="segmented"
              ariaLabel="Palette or templates"
              active={leftTab}
              onChange={(id) => setLeftTab(id === "templates" ? "templates" : "palette")}
              items={[
                { id: "palette", label: "Nodes" },
                { id: "templates", label: "Templates" },
              ]}
            />
            {leftTab === "palette" ? (
              <div style={{ marginTop: 8 }}>
                <input
                  aria-label="Search nodes"
                  placeholder="Search nodes"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  style={input}
                />
                <p style={{ ...muted, margin: "6px 0" }}>
                  {functionCount === 0
                    ? "Data function nodes appear once the showMe function index loads. Built-in nodes work now."
                    : `${functionCount} data functions available. Drag onto the canvas or click to add.`}
                </p>
                {groups.map((g) => (
                  <section key={g.group} aria-label={g.group}>
                    <h3 style={sectionTitle}>{g.group}</h3>
                    {g.defs.map((def) => (
                      <button
                        key={def.kind}
                        type="button"
                        draggable
                        title={def.description}
                        aria-label={`Add ${def.label}`}
                        onDragStart={(e) => e.dataTransfer.setData("text/plain", def.kind)}
                        onClick={() => addAt(def.kind, viewCenter())}
                        style={{
                          ...button,
                          display: "block",
                          width: "100%",
                          textAlign: "left",
                          marginBottom: 3,
                        }}
                      >
                        {def.label}
                        {def.moneyMoving ? (
                          <span style={{ color: "var(--warn)" }}> (order)</span>
                        ) : null}
                      </button>
                    ))}
                  </section>
                ))}
                {groups.length === 0 ? (
                  <p style={muted}>No node matches the search.</p>
                ) : null}
              </div>
            ) : (
              <div style={{ marginTop: 8 }}>
                {CATEGORIES.map((category) => (
                  <section key={category} style={{ marginBottom: 10 }}>
                    <h3 style={sectionTitle}>{CATEGORY_LABEL[category]}</h3>
                    {WORKFLOW_TEMPLATES.filter((t) => t.category === category).map(
                      (template) => (
                        <div
                          key={template.id}
                          style={{
                            borderTop: "1px solid var(--border-subtle)",
                            padding: "6px 0",
                          }}
                        >
                          <strong style={{ fontSize: 12 }}>{template.title}</strong>
                          <p style={{ fontSize: 11, margin: "3px 0" }}>
                            {template.summary}
                          </p>
                          <details>
                            <summary style={muted}>Method and applicability</summary>
                            <p style={{ fontSize: 11 }}>{template.math}</p>
                            <p style={{ fontSize: 11 }}>{template.applicability}</p>
                          </details>
                          <button
                            type="button"
                            style={{ ...button, marginTop: 4 }}
                            onClick={() => applyTemplate(template)}
                          >
                            Use template
                          </button>
                        </div>
                      ),
                    )}
                  </section>
                ))}
                <p style={muted}>
                  A template replaces the canvas. Undo restores the previous graph.
                </p>
              </div>
            )}
          </aside>

          <div style={{ position: "relative", minWidth: 0, minHeight: 300 }}>
            <div
              role="application"
              aria-label="Workflow canvas. Arrow keys move the selection, Delete removes it, Ctrl+Z undoes."
              tabIndex={0}
              onKeyDown={onKeyDown}
              style={{ position: "absolute", inset: 0, outline: "none" }}
            >
              <svg
                ref={svgRef}
                style={{
                  width: "100%",
                  height: "100%",
                  display: "block",
                  background: "var(--bg)",
                  touchAction: "none",
                }}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
                onDragOver={(e) => e.preventDefault()}
                onDrop={onDropPalette}
              >
                <g transform={`translate(${view.tx} ${view.ty}) scale(${view.k})`}>
                  {graph.edges.map((edge) => {
                    const fromNode = graph.nodes.find((n) => n.id === edge.from);
                    const toNode = graph.nodes.find((n) => n.id === edge.to);
                    if (!fromNode || !toNode) return null;
                    const a = portPosition(
                      fromNode,
                      defs.get(fromNode.kind),
                      "out",
                      edge.fromPort,
                    );
                    const b = portPosition(
                      toNode,
                      defs.get(toNode.kind),
                      "in",
                      edge.toPort,
                    );
                    if (!a || !b) return null;
                    const isSel = selectedEdge === edge.id;
                    return (
                      <g key={edge.id} data-edge={edge.id}>
                        <path
                          d={edgePath(a, b)}
                          fill="none"
                          stroke="transparent"
                          strokeWidth={10}
                        />
                        <path
                          d={edgePath(a, b)}
                          fill="none"
                          style={{ stroke: isSel ? "var(--accent)" : "var(--text-mute)" }}
                          strokeWidth={isSel ? 2.2 : 1.4}
                          pointerEvents="none"
                        />
                      </g>
                    );
                  })}
                  {connecting && connectingStart ? (
                    <path
                      d={edgePath(connectingStart, connecting.cursor)}
                      fill="none"
                      style={{ stroke: "var(--accent)" }}
                      strokeDasharray="4 3"
                      pointerEvents="none"
                    />
                  ) : null}
                  {graph.nodes.map((node) => {
                    const def = defs.get(node.kind);
                    const h = nodeHeight(def);
                    const isSel = selectedIds.includes(node.id);
                    const style = stateStyle(stateOf(node.id));
                    const reason = result?.nodes[node.id]?.reason;
                    return (
                      <g
                        key={node.id}
                        data-node={node.id}
                        transform={`translate(${node.x} ${node.y})`}
                        opacity={node.disabled ? 0.45 : 1}
                      >
                        <rect
                          width={NODE_WIDTH}
                          height={h}
                          rx={6}
                          style={{
                            fill: "var(--surface-2)",
                            stroke: isSel ? "var(--accent)" : "var(--border-strong)",
                          }}
                          strokeWidth={isSel ? 2 : 1}
                        />
                        <text
                          x={10}
                          y={17}
                          fontSize={12}
                          style={{ fill: "var(--text-primary)" }}
                        >
                          {displayName(node, def)}
                        </text>
                        <circle
                          cx={NODE_WIDTH - 14}
                          cy={13}
                          r={4}
                          style={{ fill: toneColor(style.tone) }}
                        >
                          <title>
                            {reason ? `${style.label}: ${reason}` : style.label}
                          </title>
                        </circle>
                        {(def?.inputs ?? []).map((port, i) => (
                          <g key={`in-${port.id}`}>
                            <circle
                              cx={0}
                              cy={PORT_START_Y + i * PORT_GAP}
                              r={5}
                              style={{
                                fill: "var(--surface-1)",
                                stroke: "var(--text-mute)",
                              }}
                            />
                            <text
                              x={9}
                              y={PORT_START_Y + i * PORT_GAP + 4}
                              fontSize={10}
                              style={{ fill: "var(--text-mute)" }}
                            >
                              {port.label}
                            </text>
                          </g>
                        ))}
                        {(def?.outputs ?? []).map((port, i) => (
                          <g key={`out-${port.id}`}>
                            <circle
                              cx={NODE_WIDTH}
                              cy={PORT_START_Y + i * PORT_GAP}
                              r={5}
                              data-port-out={node.id}
                              data-port-id={port.id}
                              style={{ fill: "var(--accent)", cursor: "crosshair" }}
                            />
                            <text
                              x={NODE_WIDTH - 9}
                              y={PORT_START_Y + i * PORT_GAP + 4}
                              fontSize={10}
                              textAnchor="end"
                              style={{ fill: "var(--text-mute)" }}
                            >
                              {port.label}
                            </text>
                          </g>
                        ))}
                      </g>
                    );
                  })}
                </g>
              </svg>
              {graph.nodes.length === 0 ? (
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    pointerEvents: "none",
                  }}
                >
                  <p style={muted}>
                    Add a node from the palette, or start from a template.
                  </p>
                </div>
              ) : null}
              <svg
                width={MINIMAP_W}
                height={MINIMAP_H}
                role="img"
                aria-label="Minimap. Click to centre the view."
                onPointerDown={onMinimapClick}
                style={{
                  position: "absolute",
                  right: 8,
                  bottom: 8,
                  background: "var(--surface-1)",
                  border: "1px solid var(--border-subtle)",
                  borderRadius: 4,
                  cursor: "pointer",
                }}
              >
                {graph.nodes.map((node) => {
                  const p = toMini(node.x, node.y);
                  return (
                    <rect
                      key={node.id}
                      x={p.x}
                      y={p.y}
                      width={NODE_WIDTH * miniScale}
                      height={nodeHeight(defs.get(node.kind)) * miniScale}
                      style={{ fill: "var(--text-mute)" }}
                    />
                  );
                })}
                <rect
                  x={viewMini.x}
                  y={viewMini.y}
                  width={viewRect.w * miniScale}
                  height={viewRect.h * miniScale}
                  fill="none"
                  style={{ stroke: "var(--accent)" }}
                />
              </svg>
            </div>
          </div>

          <aside
            style={{
              borderLeft: "1px solid var(--border-subtle)",
              padding: 8,
              overflow: "auto",
              minHeight: 0,
            }}
            aria-label="Node inspector"
          >
            {primaryNode ? (
              <NodeInspector
                key={primaryNode.id}
                node={primaryNode}
                def={primaryDef}
                running={running}
                onChange={(patch) => commit(updateNode(graph, primaryNode.id, patch))}
                onRunFrom={() => void execute("paper", { fromNodeId: primaryNode.id })}
                output={selectedOutput}
                nodeResult={selectedResult}
              />
            ) : (
              <div>
                <h3 style={{ fontSize: 12, margin: "0 0 6px" }}>
                  {selectedIds.length > 1
                    ? `${selectedIds.length} nodes selected`
                    : "Nothing selected"}
                </h3>
                <p style={muted}>
                  Select one node to edit it, see its output, or run from it. Shift-click
                  adds to the selection. Ctrl+C, Ctrl+V and Ctrl+D copy, paste and
                  duplicate.
                </p>
                <div style={{ marginTop: 8, display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    style={button}
                    disabled={selectedIds.length === 0}
                    onClick={duplicateSelection}
                  >
                    Duplicate
                  </button>
                  <button type="button" style={button} disabled={!clip} onClick={pasteClip}>
                    Paste
                  </button>
                  <button
                    type="button"
                    style={dangerButton}
                    disabled={selectedIds.length === 0 && !selectedEdge}
                    onClick={deleteSelection}
                  >
                    Delete
                  </button>
                </div>
              </div>
            )}
          </aside>
        </div>

        <div
          role="log"
          aria-label="Run log"
          style={{
            borderTop: "1px solid var(--border-subtle)",
            maxHeight: 150,
            overflow: "auto",
            padding: "6px 10px",
            fontFamily: "var(--font-mono, monospace)",
            fontSize: 11,
            fontVariantNumeric: "tabular-nums",
            color: "var(--text-primary)",
          }}
        >
          {running ? (
            <div>
              Running… {Object.keys(liveStates).length} of {graph.nodes.length} nodes
              reported.
            </div>
          ) : result ? (
            <>
              <div
                style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}
              >
                <span>
                  {result.mode.toUpperCase()} run: {result.status}
                </span>
                <ToolbarSpacer />
                <button
                  type="button"
                  style={button}
                  onClick={() => copyTextToClipboard(formatRunLog(result.log))}
                >
                  Copy log
                </button>
              </div>
              {result.log.map((entry, i) => (
                <div
                  key={i}
                  style={{
                    color:
                      entry.level === "error"
                        ? "var(--negative)"
                        : entry.level === "warn"
                          ? "var(--warn)"
                          : undefined,
                  }}
                >
                  {new Date(entry.at).toLocaleTimeString()} {entry.level.toUpperCase().padEnd(5)}{" "}
                  {entry.nodeId ?? "-"} {entry.message}
                </div>
              ))}
            </>
          ) : (
            <div style={muted}>
              No run yet. Run PAPER to simulate the workflow; the log appears here.
            </div>
          )}
        </div>
        <PaneFooter>
          <span style={muted}>
            Source: showMe function index ({functionCount} functions) and the local workflow
            engine. As of {ranAt ? new Date(ranAt).toLocaleString() : "not run yet"}.
            Function nodes read live data each time the workflow runs.
          </span>
        </PaneFooter>
      </div>

      {liveOpen ? (
        <div
          style={overlay}
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setLiveOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="node-live-title"
            style={dialogBox}
            onKeyDown={(e) => {
              if (e.key === "Escape") setLiveOpen(false);
            }}
          >
            <h2 id="node-live-title" style={{ fontSize: 14, margin: "0 0 8px" }}>
              Run LIVE for this run only
            </h2>
            <p style={{ fontSize: 12 }}>
              {gate.requiresConfirmation
                ? `${gate.moneyNodeIds.length} order node(s) would send real orders. This confirmation applies to this run only and is not stored. Type LIVE to continue.`
                : "This workflow has no enabled order nodes, so nothing in it can send a real order."}
            </p>
            {gate.requiresConfirmation ? (
              <input
                aria-label="Type LIVE to confirm"
                value={liveText}
                onChange={(e) => setLiveText(e.target.value)}
                style={input}
                autoFocus
              />
            ) : null}
            <div
              style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 12 }}
            >
              <button type="button" style={button} onClick={() => setLiveOpen(false)}>
                Cancel
              </button>
              <button
                type="button"
                style={dangerButton}
                disabled={!liveReady}
                onClick={confirmLive}
              >
                Run LIVE
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {deployOpen ? (
        <div
          style={overlay}
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setDeployOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="node-deploy-title"
            style={dialogBox}
            onKeyDown={(e) => {
              if (e.key === "Escape") setDeployOpen(false);
            }}
          >
            <h2 id="node-deploy-title" style={{ fontSize: 14, margin: "0 0 8px" }}>
              Deploy workflow
            </h2>
            <p style={{ fontSize: 12 }}>
              Save a draft in this browser, or run it once in PAPER mode. Running here never
              sends a real order.
            </p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="button" style={primaryButton} onClick={saveDraftNow}>
                Save draft
              </button>
              <button type="button" style={button} onClick={restoreDraft}>
                Load draft
              </button>
              <button
                type="button"
                style={primaryButton}
                disabled={running}
                onClick={() => {
                  setDeployOpen(false);
                  void execute("paper");
                }}
              >
                Run once (PAPER)
              </button>
              <button type="button" style={button} onClick={exportCopy}>
                Copy JSON
              </button>
            </div>
            <label style={{ display: "block", fontSize: 12, marginTop: 12 }}>
              Import workflow JSON (unknown nodes are skipped and counted; imports start
              PAPER)
              <textarea
                aria-label="Workflow JSON"
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                rows={6}
                style={{ ...input, fontFamily: "var(--font-mono, monospace)" }}
              />
            </label>
            <div
              style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 8 }}
            >
              <button
                type="button"
                style={button}
                disabled={importText.trim() === ""}
                onClick={importNow}
              >
                Import
              </button>
              <button type="button" style={button} onClick={() => setDeployOpen(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </Pane>
  );
}

function NodeInspector({
  node,
  def,
  running,
  onChange,
  onRunFrom,
  output,
  nodeResult,
}: {
  node: NodeInstance;
  def: NodeDef | undefined;
  running: boolean;
  onChange: (patch: {
    params?: Record<string, JsonValue>;
    continueOnFail?: boolean;
    disabled?: boolean;
    label?: string;
  }) => void;
  onRunFrom: () => void;
  output: Record<string, unknown> | undefined;
  nodeResult: { state: NodeState; reason: string | null; error: string | null } | undefined;
}) {
  return (
    <div>
      <h3 style={{ fontSize: 13, margin: "0 0 2px" }}>{def?.label ?? node.kind}</h3>
      <div style={muted}>{node.kind}</div>
      <p style={{ fontSize: 11, margin: "6px 0" }}>
        {def?.description ?? "Unknown node type: it stays on the canvas but cannot run."}
      </p>
      <label style={{ display: "block", fontSize: 12, marginBottom: 6 }}>
        Label
        <input
          defaultValue={node.label ?? ""}
          onBlur={(e) => {
            const value = e.currentTarget.value.trim();
            if (value !== (node.label ?? "")) onChange({ label: value });
          }}
          style={input}
        />
      </label>
      <label style={{ display: "flex", gap: 6, fontSize: 12 }}>
        <input
          type="checkbox"
          checked={node.continueOnFail}
          onChange={(e) => onChange({ continueOnFail: e.target.checked })}
        />
        Continue when this node fails
      </label>
      <label style={{ display: "flex", gap: 6, fontSize: 12, marginBottom: 8 }}>
        <input
          type="checkbox"
          checked={node.disabled}
          onChange={(e) => onChange({ disabled: e.target.checked })}
        />
        Disabled (skipped on every run)
      </label>
      {def?.freeParams ? (
        <FreeParams
          key={`free-${node.id}-${JSON.stringify(node.params)}`}
          node={node}
          onChange={(params) => onChange({ params })}
        />
      ) : (
        (def?.params ?? []).map((spec) => (
          <ParamInput
            key={`${node.id}-${spec.key}`}
            spec={spec}
            value={node.params[spec.key] ?? spec.defaultValue ?? null}
            onCommit={(value) =>
              onChange({ params: { ...node.params, [spec.key]: value } })
            }
          />
        ))
      )}
      <div
        style={{
          marginTop: 10,
          display: "flex",
          gap: 6,
          alignItems: "center",
          flexWrap: "wrap",
        }}
      >
        <button type="button" style={button} disabled={running} onClick={onRunFrom}>
          Run from here
        </button>
        <span style={muted}>PAPER; reuses upstream outputs</span>
      </div>
      {nodeResult ? (
        <div style={{ marginTop: 8, fontSize: 11 }}>
          <div>
            State: {nodeResult.state}
            {nodeResult.reason ? ` (${nodeResult.reason})` : ""}
          </div>
          {nodeResult.error ? (
            <div style={{ color: "var(--negative)" }}>{nodeResult.error}</div>
          ) : null}
        </div>
      ) : null}
      <h4 style={sectionTitle}>Output</h4>
      <pre
        style={{
          fontSize: 11,
          margin: 0,
          whiteSpace: "pre-wrap",
          fontVariantNumeric: "tabular-nums",
          color: "var(--text-primary)",
        }}
      >
        {output === undefined
          ? "No output yet. Run the workflow to see it."
          : previewOutput(output)}
      </pre>
    </div>
  );
}

function FreeParams({
  node,
  onChange,
}: {
  node: NodeInstance;
  onChange: (params: Record<string, JsonValue>) => void;
}) {
  const [text, setText] = useState(() => JSON.stringify(node.params, null, 2));
  const [error, setError] = useState<string | null>(null);
  return (
    <label style={{ display: "block", fontSize: 12 }}>
      Parameters (JSON object passed to the function)
      <textarea
        value={text}
        rows={5}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          try {
            const parsed: unknown = JSON.parse(text.trim() === "" ? "{}" : text);
            if (!isRecord(parsed)) throw new Error("Parameters must be a JSON object.");
            setError(null);
            onChange(parsed as Record<string, JsonValue>);
          } catch (err) {
            setError(errorText(err));
          }
        }}
        style={{ ...input, fontFamily: "var(--font-mono, monospace)" }}
      />
      {error ? (
        <span role="alert" style={{ color: "var(--negative)", fontSize: 11 }}>
          {error}
        </span>
      ) : null}
    </label>
  );
}

function ParamInput({
  spec,
  value,
  onCommit,
}: {
  spec: ParamSpec;
  value: JsonValue;
  onCommit: (value: JsonValue) => void;
}) {
  if (spec.type === "boolean") {
    return (
      <label style={{ display: "flex", gap: 6, fontSize: 12, marginBottom: 6 }}>
        <input
          type="checkbox"
          checked={value === true}
          onChange={(e) => onCommit(e.target.checked)}
        />
        {spec.label}
      </label>
    );
  }
  if (spec.type === "select") {
    // Options are shown as text; the chosen option's typed value is stored, so a
    // numeric option (25, 50) reaches the function as a number.
    const labels = spec.options ?? [];
    const values: readonly JsonValue[] = spec.optionValues ?? labels;
    const selected = values.findIndex((v) => v === value);
    return (
      <label style={{ display: "block", fontSize: 12, marginBottom: 6 }}>
        {spec.label}
        {spec.required ? " *" : ""}
        <select
          value={selected >= 0 ? String(selected) : ""}
          title={spec.description}
          onChange={(e) => {
            const index = Number(e.target.value);
            if (Number.isInteger(index) && index >= 0 && index < values.length) {
              onCommit(values[index] as JsonValue);
            }
          }}
          style={input}
        >
          {selected < 0 ? <option value="">Choose…</option> : null}
          {labels.map((option, index) => (
            <option key={`${option}-${index}`} value={String(index)}>
              {option}
            </option>
          ))}
        </select>
      </label>
    );
  }
  if (spec.type === "number") {
    return (
      <label style={{ display: "block", fontSize: 12, marginBottom: 6 }}>
        {spec.label}
        {spec.unit ? ` (${spec.unit})` : ""}
        {spec.required ? " *" : ""}
        <input
          key={String(value)}
          type="number"
          min={spec.min}
          max={spec.max}
          step={spec.step ?? "any"}
          title={spec.description}
          defaultValue={typeof value === "number" ? value : ""}
          onBlur={(e) => {
            const raw = e.currentTarget.value.trim();
            const parsed = raw === "" ? NaN : Number(raw);
            const next: JsonValue = Number.isFinite(parsed) ? parsed : null;
            if (next !== value) onCommit(next);
          }}
          style={input}
        />
      </label>
    );
  }
  return (
    <label style={{ display: "block", fontSize: 12, marginBottom: 6 }}>
      {spec.label}
      {spec.required ? " *" : ""}
      <input
        key={String(value)}
        title={spec.description}
        defaultValue={
          typeof value === "string" || typeof value === "number" ? String(value) : ""
        }
        placeholder={spec.type === "field" ? "column name" : undefined}
        onBlur={(e) => {
          const next = e.currentTarget.value;
          const shown =
            typeof value === "string" || typeof value === "number" ? String(value) : "";
          if (next !== shown) onCommit(next);
        }}
        style={input}
      />
    </label>
  );
}
