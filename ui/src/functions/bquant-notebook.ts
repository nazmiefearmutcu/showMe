/**
 * BQUANT notebook model — pure helpers (no React, no network).
 *
 * The pane keeps cells in this shape. Cell sources persist per viewer in
 * localStorage (a convenience, wrapped in try/catch); outputs are not persisted
 * because the kernel that produced them is gone after a reload. Notebooks move
 * in and out as standard nbformat 4 .ipynb JSON (cell ids preserved).
 */

export type CellType = "code" | "markdown";
export type CellStatus = "idle" | "running" | "ok" | "error";

export interface CellOutput {
  type: "stdout" | "stderr" | "text" | "html" | "png" | "error";
  text?: string;
  html?: string;
  /** base64 PNG payload for type "png". */
  data?: string;
  ename?: string;
  evalue?: string;
  traceback?: string;
}

export interface NotebookCell {
  id: string;
  type: CellType;
  source: string;
  outputs: CellOutput[];
  status: CellStatus;
  executionCount: number | null;
  durationMs: number | null;
  python: string | null;
  resetNote: string | null;
}

/** The result record the backend returns for one cell run (kernel_poll). */
export interface CellRunRecord {
  run_id?: string;
  cell_id?: string | null;
  status?: string;
  outputs?: CellOutput[];
  execution_count?: number | null;
  duration_ms?: number | null;
  python?: string | null;
  reset_note?: string | null;
  kernel_state?: string;
}

export const NOTEBOOK_STORAGE_KEY = "showme.bquant.notebook.v1";
/** Per-cell limits offered in the pane (one to thirty minutes, as in the desktop reference). */
export const CELL_TIME_LIMITS_S = [60, 120, 300, 600, 900, 1800] as const;

let idSeq = 0;

export function newCellId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  idSeq += 1;
  return `cell-${Date.now().toString(36)}-${idSeq}`;
}

export function createCell(type: CellType, source = ""): NotebookCell {
  return {
    id: newCellId(),
    type,
    source,
    outputs: [],
    status: "idle",
    executionCount: null,
    durationMs: null,
    python: null,
    resetNote: null,
  };
}

export function cellIndex(cells: NotebookCell[], id: string): number {
  return cells.findIndex((c) => c.id === id);
}

/** Insert a new cell after `afterId` (or at the end). Returns the new list and the new cell id. */
export function insertCell(
  cells: NotebookCell[],
  type: CellType,
  afterId: string | null = null,
): { cells: NotebookCell[]; id: string } {
  const cell = createCell(type);
  const at = afterId ? cellIndex(cells, afterId) : -1;
  const next = [...cells];
  if (at < 0) next.push(cell);
  else next.splice(at + 1, 0, cell);
  return { cells: next, id: cell.id };
}

export function moveCell(cells: NotebookCell[], id: string, delta: -1 | 1): NotebookCell[] {
  const from = cellIndex(cells, id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= cells.length) return cells;
  const next = [...cells];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** Copy a cell (source only; outputs and run state start fresh) right after the original. */
export function duplicateCell(cells: NotebookCell[], id: string): NotebookCell[] {
  const at = cellIndex(cells, id);
  if (at < 0) return cells;
  const source = cells[at];
  const copy = createCell(source.type, source.source);
  const next = [...cells];
  next.splice(at + 1, 0, copy);
  return next;
}

export function deleteCell(cells: NotebookCell[], id: string): NotebookCell[] {
  return cells.filter((c) => c.id !== id);
}

export function setCellSource(
  cells: NotebookCell[],
  id: string,
  source: string,
): NotebookCell[] {
  return cells.map((c) => (c.id === id ? { ...c, source } : c));
}

export function clearAllOutputs(cells: NotebookCell[]): NotebookCell[] {
  return cells.map((c) => ({
    ...c,
    outputs: [],
    status: "idle" as const,
    executionCount: null,
    durationMs: null,
    python: null,
    resetNote: null,
  }));
}

export function markRunning(cells: NotebookCell[], id: string): NotebookCell[] {
  return cells.map((c) => (c.id === id ? { ...c, status: "running", outputs: [] } : c));
}

const CELL_OK = "ok";

/** Apply a finished run to its cell. Runs that never finished are reported as errors, never as success. */
export function applyRunResult(
  cells: NotebookCell[],
  id: string,
  run: CellRunRecord,
): NotebookCell[] {
  return cells.map((c) => {
    if (c.id !== id) return c;
    const status: CellStatus = run.status === CELL_OK ? "ok" : "error";
    return {
      ...c,
      status,
      outputs: Array.isArray(run.outputs) ? run.outputs : [],
      executionCount:
        typeof run.execution_count === "number" ? run.execution_count : c.executionCount,
      durationMs: typeof run.duration_ms === "number" ? run.duration_ms : null,
      python: run.python ?? c.python,
      resetNote: run.reset_note ?? null,
    };
  });
}

/* ── nbformat 4 (.ipynb) ─────────────────────────────────────────────── */

export interface IpynbOutput {
  output_type: string;
  name?: string;
  text?: string | string[];
  data?: Record<string, string | string[]>;
  metadata?: Record<string, unknown>;
  execution_count?: number | null;
  ename?: string;
  evalue?: string;
  traceback?: string[];
}

export interface IpynbCell {
  cell_type: CellType;
  id: string;
  metadata: Record<string, unknown>;
  source: string | string[];
  execution_count?: number | null;
  outputs?: IpynbOutput[];
}

export interface IpynbNotebook {
  cells: IpynbCell[];
  metadata: Record<string, unknown>;
  nbformat: 4;
  nbformat_minor: number;
}

// Terminal colour codes that tracebacks carry; they are not text.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function splitSource(text: string): string[] {
  if (text === "") return [];
  return text.split(/(?<=\n)/);
}

function joinSource(source: string | string[] | undefined): string {
  if (Array.isArray(source)) return source.join("");
  return typeof source === "string" ? source : "";
}

function toIpynbOutput(out: CellOutput, executionCount: number | null): IpynbOutput | null {
  switch (out.type) {
    case "stdout":
      return { output_type: "stream", name: "stdout", text: splitSource(out.text ?? "") };
    case "stderr":
      return { output_type: "stream", name: "stderr", text: splitSource(out.text ?? "") };
    case "text":
      return {
        output_type: "execute_result",
        data: { "text/plain": splitSource(out.text ?? "") },
        metadata: {},
        execution_count: executionCount,
      };
    case "html":
      return {
        output_type: "execute_result",
        data: {
          "text/html": splitSource(out.html ?? ""),
          "text/plain": splitSource(out.text ?? ""),
        },
        metadata: {},
        execution_count: executionCount,
      };
    case "png":
      return {
        output_type: "display_data",
        data: { "image/png": out.data ?? "" },
        metadata: {},
      };
    case "error":
      return {
        output_type: "error",
        ename: out.ename ?? "Error",
        evalue: out.evalue ?? "",
        traceback: (out.traceback ?? "").split("\n"),
      };
    default:
      return null;
  }
}

export function notebookToIpynb(
  cells: NotebookCell[],
  metadata: Record<string, unknown> = {},
): IpynbNotebook {
  return {
    cells: cells.map((c): IpynbCell => {
      if (c.type === "markdown") {
        return {
          cell_type: "markdown",
          id: c.id,
          metadata: {},
          source: splitSource(c.source),
        };
      }
      const outputs = c.outputs
        .map((o) => toIpynbOutput(o, c.executionCount))
        .filter((o): o is IpynbOutput => o !== null);
      return {
        cell_type: "code",
        id: c.id,
        metadata: {},
        execution_count: c.executionCount,
        outputs,
        source: splitSource(c.source),
      };
    }),
    metadata: {
      kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
      language_info: { name: "python" },
      ...metadata,
    },
    nbformat: 4,
    nbformat_minor: 5,
  };
}

const VALID_ID = /^[A-Za-z0-9_-]{1,64}$/;

function fromIpynbOutput(raw: IpynbOutput): CellOutput | null {
  if (raw.output_type === "stream") {
    return {
      type: raw.name === "stderr" ? "stderr" : "stdout",
      text: joinSource(raw.text),
    };
  }
  if (raw.output_type === "error") {
    return {
      type: "error",
      ename: raw.ename ?? "Error",
      evalue: raw.evalue ?? "",
      traceback: (raw.traceback ?? []).join("\n").replace(ANSI, ""),
    };
  }
  if (raw.output_type === "execute_result" || raw.output_type === "display_data") {
    const data = raw.data ?? {};
    if (typeof data["image/png"] !== "undefined") {
      return { type: "png", data: joinSource(data["image/png"]).replace(/\s+/g, "") };
    }
    if (typeof data["text/html"] !== "undefined") {
      return {
        type: "html",
        html: joinSource(data["text/html"]),
        text: joinSource(data["text/plain"]),
      };
    }
    if (typeof data["text/plain"] !== "undefined") {
      return { type: "text", text: joinSource(data["text/plain"]) };
    }
  }
  return null;
}

export interface ParsedNotebook {
  cells: NotebookCell[];
  metadata: Record<string, unknown>;
}

/** Parse nbformat 4 JSON. Throws a readable Error for anything that is not a notebook. */
export function ipynbToCells(raw: unknown): ParsedNotebook {
  if (!raw || typeof raw !== "object")
    throw new Error("This file is not a notebook (no JSON object).");
  const nb = raw as Partial<IpynbNotebook>;
  if (nb.nbformat !== 4 || !Array.isArray(nb.cells)) {
    throw new Error("This file is not an nbformat 4 notebook.");
  }
  const seen = new Set<string>();
  const cells: NotebookCell[] = nb.cells.map((c) => {
    const type: CellType = c.cell_type === "markdown" ? "markdown" : "code";
    const id =
      typeof c.id === "string" && VALID_ID.test(c.id) && !seen.has(c.id)
        ? c.id
        : newCellId();
    seen.add(id);
    const outputs =
      type === "code" && Array.isArray(c.outputs)
        ? c.outputs.map(fromIpynbOutput).filter((o): o is CellOutput => o !== null)
        : [];
    const hasError = outputs.some((o) => o.type === "error");
    return {
      id,
      type,
      source: joinSource(c.source),
      outputs,
      status: type === "code" && outputs.length > 0 ? (hasError ? "error" : "ok") : "idle",
      executionCount: typeof c.execution_count === "number" ? c.execution_count : null,
      durationMs: null,
      python: null,
      resetNote: null,
    };
  });
  return { cells, metadata: (nb.metadata as Record<string, unknown>) ?? {} };
}

/* ── per-viewer persistence (sources only) ───────────────────────────── */

export function serializeSources(cells: NotebookCell[]): string {
  return JSON.stringify({
    version: 1,
    cells: cells.map((c) => ({ id: c.id, type: c.type, source: c.source })),
  });
}

/** Restore saved sources. Returns null when the stored value is missing or not ours. */
export function restoreSources(raw: string | null | undefined): NotebookCell[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { version?: number; cells?: unknown };
    if (parsed.version !== 1 || !Array.isArray(parsed.cells)) return null;
    const cells: NotebookCell[] = [];
    for (const item of parsed.cells) {
      if (!item || typeof item !== "object") return null;
      const { type, source } = item as { type?: unknown; source?: unknown };
      if ((type !== "code" && type !== "markdown") || typeof source !== "string")
        return null;
      cells.push(createCell(type, source));
    }
    return cells.length > 0 ? cells : null;
  } catch {
    return null;
  }
}

/* ── markdown (escaped; no raw HTML from notebook text ever reaches the DOM) ── */

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function inline(text: string): string {
  return escapeHtml(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

/** Small, safe Markdown subset: headings, paragraphs, bullets, fenced code, bold and inline code. */
export function renderMarkdown(source: string): string {
  const out: string[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];
  let code: string[] | null = null;

  const flushParagraph = () => {
    if (paragraph.length) {
      out.push(`<p>${inline(paragraph.join(" "))}</p>`);
      paragraph = [];
    }
  };
  const flushList = () => {
    if (list.length) {
      out.push(`<ul>${list.map((item) => `<li>${inline(item)}</li>`).join("")}</ul>`);
      list = [];
    }
  };

  for (const line of source.split(/\r?\n/)) {
    if (code !== null) {
      if (/^```/.test(line)) {
        out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
        code = null;
      } else {
        code.push(line);
      }
      continue;
    }
    if (/^```/.test(line)) {
      flushParagraph();
      flushList();
      code = [];
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1].length;
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
    } else if (bullet) {
      flushParagraph();
      list.push(bullet[1]);
    } else if (line.trim() === "") {
      flushParagraph();
      flushList();
    } else {
      flushList();
      paragraph.push(line.trim());
    }
  }
  if (code !== null) out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
  flushParagraph();
  flushList();
  return out.join("\n");
}

/** Time limit label for the picker, e.g. 60 -> "1 min". */
export function timeLimitLabel(seconds: number): string {
  return seconds >= 60 ? `${seconds / 60} min` : `${seconds} s`;
}
