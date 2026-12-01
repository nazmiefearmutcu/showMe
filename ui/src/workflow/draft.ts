/**
 * Workflow draft persistence (per viewer, browser storage).
 *
 * Drafts are a per-viewer convenience: a saved workflow graph that survives a
 * reload. Storage can be blocked or full, so every access is guarded and
 * failures return a reason instead of throwing.
 */
import { exportWorkflow, importWorkflow } from "./serialize";
import type { NodeCatalog, WorkflowGraph } from "./types";

export const DRAFT_STORAGE_KEY = "showme.nodeflow.draft.v1";

export interface StoredDraft {
  savedAt: string;
  json: string;
}

export interface DraftStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type DraftResult<T> = { ok: true; value: T } | { ok: false; reason: string };

/** localStorage when the browser allows it, otherwise null (no throw). */
export function browserDraftStorage(): DraftStorage | null {
  try {
    const storage = globalThis.localStorage as DraftStorage | undefined;
    return storage ?? null;
  } catch {
    return null;
  }
}

export function saveDraft(
  storage: DraftStorage | null,
  graph: WorkflowGraph,
  now: () => string = () => new Date().toISOString(),
): DraftResult<StoredDraft> {
  if (!storage)
    return {
      ok: false,
      reason: "Browser storage is unavailable; the draft was not saved.",
    };
  const draft: StoredDraft = { savedAt: now(), json: exportWorkflow(graph) };
  try {
    storage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
    return { ok: true, value: draft };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `Could not save the draft: ${message}` };
  }
}

export function loadDraft(
  storage: DraftStorage | null,
  catalog: NodeCatalog,
): DraftResult<{ draft: StoredDraft; graph: WorkflowGraph; warnings: string[] }> {
  if (!storage) return { ok: false, reason: "Browser storage is unavailable." };
  let raw: string | null;
  try {
    raw = storage.getItem(DRAFT_STORAGE_KEY);
  } catch {
    return { ok: false, reason: "Browser storage could not be read." };
  }
  if (raw === null) return { ok: false, reason: "No saved draft." };
  let draft: StoredDraft;
  try {
    draft = JSON.parse(raw) as StoredDraft;
  } catch {
    return { ok: false, reason: "The saved draft is not valid JSON." };
  }
  if (typeof draft?.json !== "string")
    return { ok: false, reason: "The saved draft is malformed." };
  const imported = importWorkflow(draft.json, catalog);
  if (!imported.graph)
    return {
      ok: false,
      reason: imported.error ?? "The saved draft could not be imported.",
    };
  return { ok: true, value: { draft, graph: imported.graph, warnings: imported.warnings } };
}

/** Lightweight description of the saved draft for listings (no graph import). */
export interface DraftSummary {
  savedAt: string;
  name: string;
  nodeCount: number | null;
}

/**
 * Read the saved draft's listing fields without importing the graph. Returns
 * null when nothing is saved, storage is blocked, or the payload is unreadable.
 * `nodeCount` is null when the saved JSON does not carry a node list.
 */
export function readDraftSummary(storage: DraftStorage | null): DraftSummary | null {
  if (!storage) return null;
  let raw: string | null;
  try {
    raw = storage.getItem(DRAFT_STORAGE_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  try {
    const draft = JSON.parse(raw) as Partial<StoredDraft>;
    if (typeof draft?.savedAt !== "string" || typeof draft?.json !== "string") return null;
    const body = JSON.parse(draft.json) as { name?: unknown; nodes?: unknown };
    return {
      savedAt: draft.savedAt,
      name: typeof body?.name === "string" && body.name.trim() ? body.name : "Untitled workflow",
      nodeCount: Array.isArray(body?.nodes) ? body.nodes.length : null,
    };
  } catch {
    return null;
  }
}
