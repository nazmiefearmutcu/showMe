/**
 * BQUANT ↔ FILES store bridge. Notebooks saved here live in the managed file
 * store under the app data folder (the same store FILES lists), so they stay
 * with the app and show up in FILES. Every call returns a reason instead of
 * throwing, so the pane can show the store's own words.
 */
import { runFunction } from "@/lib/functions";

export interface NotebookFileRow {
  name: string;
  size_bytes: number;
  modified: string;
}

export type NotebookFilesResult<T> = { ok: true; value: T } | { ok: false; reason: string };

function failure(err: unknown, fallback: string): { ok: false; reason: string } {
  return {
    ok: false,
    reason: err instanceof Error && err.message ? err.message : fallback,
  };
}

/** Notebook files currently in the store. */
export async function listNotebookFiles(): Promise<NotebookFilesResult<NotebookFileRow[]>> {
  try {
    const res = await runFunction<{
      status?: string;
      reason?: string;
      rows?: NotebookFileRow[];
    }>("FILES", {
      params: { action: "list", type: "ipynb" },
      timeoutMs: 15_000,
    });
    const data = res?.data;
    if (!data || data.status === "input_error" || data.status === "write_error") {
      return { ok: false, reason: data?.reason ?? "The file store did not answer." };
    }
    return { ok: true, value: Array.isArray(data.rows) ? data.rows : [] };
  } catch (err) {
    return failure(err, "The file store is unavailable.");
  }
}

/** Save notebook text to the store under `name` (never overwrites: a clash is renamed by the store). */
export async function saveNotebookToFiles(
  name: string,
  content: string,
): Promise<NotebookFilesResult<{ savedAs: string; renamed: boolean }>> {
  try {
    const res = await runFunction<{
      status?: string;
      reason?: string;
      saved_as?: string;
      renamed_to_avoid_overwrite?: boolean;
    }>("FILES", {
      params: { action: "save_as", name, content, encoding: "text" },
      timeoutMs: 30_000,
    });
    const data = res?.data;
    if (!data || data.status !== "saved" || typeof data.saved_as !== "string") {
      return { ok: false, reason: data?.reason ?? "The notebook was not saved to FILES." };
    }
    return {
      ok: true,
      value: { savedAs: data.saved_as, renamed: data.renamed_to_avoid_overwrite === true },
    };
  } catch (err) {
    return failure(err, "The notebook was not saved to FILES.");
  }
}

/**
 * Read a stored notebook in full. Refuses binary files, empty files and anything
 * the store would only show in part, so a notebook is never opened cut short.
 */
export async function readNotebookFromFiles(
  name: string,
): Promise<NotebookFilesResult<string>> {
  try {
    const res = await runFunction<{
      status?: string;
      reason?: string;
      text?: string | null;
      binary?: boolean;
      empty?: boolean;
      truncated?: boolean;
    }>("FILES", {
      params: { action: "preview", name, full: true },
      timeoutMs: 30_000,
    });
    const data = res?.data;
    if (!data || data.status !== "ok") {
      return { ok: false, reason: data?.reason ?? `${name} could not be read from FILES.` };
    }
    if (data.binary)
      return { ok: false, reason: `${name} is a binary file, not a notebook.` };
    if (data.empty || typeof data.text !== "string") {
      return { ok: false, reason: `${name} is empty, so there is no notebook to open.` };
    }
    if (data.truncated)
      return { ok: false, reason: `${name} is too large to open in full.` };
    return { ok: true, value: data.text };
  } catch (err) {
    return failure(err, `${name} could not be read from FILES.`);
  }
}
