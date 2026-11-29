/**
 * Workspace codec and autosave transport for the SHEET pane.
 *
 * The workbook is saved as plain JSON (version 1): raw cell inputs (formulas keep
 * their text), sheet names, column widths and the freeze flag. Values are never
 * stored, so a reload recalculates them from the formulas.
 */
import { sidecarFetch } from "@/lib/sidecar";
import { Workbook, type RawInput, type WorkbookSnapshot } from "./index";

export const WORKSPACE_VERSION = 1 as const;

/** Column widths per sheet: { [sheetName]: { [col]: width } }. */
export type ColumnWidths = Record<string, Record<string, number>>;

export interface WorkspaceSheet {
  readonly name: string;
  /** [row, col, raw] with 0-based coordinates. */
  readonly cells: ReadonlyArray<readonly [number, number, RawInput]>;
  readonly widths?: Readonly<Record<string, number>>;
}

export interface WorkspaceDoc {
  readonly version: typeof WORKSPACE_VERSION;
  readonly saved_at?: string;
  readonly active?: string;
  readonly frozen_top_row?: boolean;
  readonly sheets: readonly WorkspaceSheet[];
}

export class WorkspaceFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceFormatError";
  }
}

export interface DocExtras {
  readonly active?: string;
  readonly frozenTopRow?: boolean;
  readonly widths?: ColumnWidths;
}

/** Serialises the workbook. Cells come from the engine snapshot, sorted by sheet then position. */
export function workbookToDoc(wb: Workbook, extras: DocExtras = {}): WorkspaceDoc {
  const snap = wb.snapshot();
  const bySheet = new Map<string, Array<[number, number, RawInput]>>();
  for (const name of snap.sheets) bySheet.set(name, []);
  for (const c of snap.cells) {
    bySheet.get(c.sheet)?.push([c.row, c.col, c.raw]);
  }
  const sheets: WorkspaceSheet[] = snap.sheets.map((name) => {
    const widths = extras.widths?.[name];
    return {
      name,
      cells: bySheet.get(name) ?? [],
      ...(widths && Object.keys(widths).length > 0 ? { widths: { ...widths } } : {}),
    };
  });
  const active =
    extras.active && snap.sheets.includes(extras.active) ? extras.active : snap.sheets[0];
  return {
    version: WORKSPACE_VERSION,
    active,
    frozen_top_row: extras.frozenTopRow === true,
    sheets,
  };
}

/** Rebuilds an engine workbook from a valid document. Throws WorkspaceFormatError on bad data. */
export function docToWorkbook(doc: WorkspaceDoc): Workbook {
  const snapshot: WorkbookSnapshot = {
    sheets: doc.sheets.map((s) => s.name),
    cells: doc.sheets.flatMap((s) =>
      s.cells.map(([row, col, raw]) => ({ sheet: s.name, row, col, raw })),
    ),
  };
  const wb = new Workbook();
  try {
    wb.restore(snapshot);
  } catch (err) {
    throw new WorkspaceFormatError(
      err instanceof Error
        ? `The saved workspace is invalid: ${err.message}`
        : "The saved workspace is invalid.",
    );
  }
  return wb;
}

function isRawInput(v: unknown): v is RawInput {
  return (
    v === null ||
    typeof v === "string" ||
    typeof v === "boolean" ||
    (typeof v === "number" && Number.isFinite(v))
  );
}

/** Checks the shape of a document read from disk. Unknown fields are dropped, not trusted. */
export function parseWorkspaceDoc(input: unknown): WorkspaceDoc {
  if (input === null || typeof input !== "object") {
    throw new WorkspaceFormatError("The saved workspace is not an object.");
  }
  const obj = input as Record<string, unknown>;
  if (obj.version !== WORKSPACE_VERSION) {
    throw new WorkspaceFormatError("The saved workspace has an unknown version.");
  }
  if (!Array.isArray(obj.sheets) || obj.sheets.length === 0) {
    throw new WorkspaceFormatError("The saved workspace has no sheets.");
  }
  const sheets: WorkspaceSheet[] = obj.sheets.map((raw) => {
    if (raw === null || typeof raw !== "object")
      throw new WorkspaceFormatError("A saved sheet is malformed.");
    const s = raw as Record<string, unknown>;
    if (typeof s.name !== "string")
      throw new WorkspaceFormatError("A saved sheet has no name.");
    if (!Array.isArray(s.cells))
      throw new WorkspaceFormatError(`Sheet "${s.name}" has no cell list.`);
    const cells = s.cells.map((c) => {
      if (!Array.isArray(c) || c.length !== 3)
        throw new WorkspaceFormatError(`Sheet "${s.name}" has a malformed cell.`);
      const [row, col, value] = c as unknown[];
      if (
        !Number.isInteger(row) ||
        !Number.isInteger(col) ||
        (row as number) < 0 ||
        (col as number) < 0
      ) {
        throw new WorkspaceFormatError(`Sheet "${s.name}" has a cell outside the grid.`);
      }
      if (!isRawInput(value))
        throw new WorkspaceFormatError(`Sheet "${s.name}" has an unsupported cell value.`);
      return [row as number, col as number, value] as const;
    });
    let widths: Record<string, number> | undefined;
    if (s.widths && typeof s.widths === "object") {
      widths = {};
      for (const [k, v] of Object.entries(s.widths as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v) && /^\d+$/.test(k)) widths[k] = v;
      }
    }
    return { name: s.name, cells, ...(widths ? { widths } : {}) };
  });
  return {
    version: WORKSPACE_VERSION,
    ...(typeof obj.saved_at === "string" ? { saved_at: obj.saved_at } : {}),
    ...(typeof obj.active === "string" ? { active: obj.active } : {}),
    frozen_top_row: obj.frozen_top_row === true,
    sheets,
  };
}

export function widthsOf(doc: WorkspaceDoc): ColumnWidths {
  const out: ColumnWidths = {};
  for (const s of doc.sheets) {
    if (s.widths) out[s.name] = { ...s.widths };
  }
  return out;
}

export interface RemoteLoad {
  readonly doc: WorkspaceDoc | null;
}

/** Reads the autosaved workspace. Rejects with the backend's message when the file is unreadable. */
export async function loadWorkspaceRemote(): Promise<RemoteLoad> {
  const res = await sidecarFetch<{ workspace: unknown }>("/api/sheet/workspace");
  if (res.workspace === null || res.workspace === undefined) return { doc: null };
  return { doc: parseWorkspaceDoc(res.workspace) };
}

/** Writes the autosaved workspace. Returns the backend's save stamp. */
export async function saveWorkspaceRemote(
  doc: WorkspaceDoc,
): Promise<{ saved_at: string }> {
  const res = await sidecarFetch<{ ok: boolean; saved_at: string }>(
    "/api/sheet/workspace",
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace: doc }),
    },
  );
  return { saved_at: res.saved_at };
}
