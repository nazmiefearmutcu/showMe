/**
 * Shareable workspace files: a saved layout as a standalone JSON document
 * (`format: "showme.workspace"`). Import validates the envelope and the
 * layout's shape before anything touches the live workspace.
 */
import type { SerializedWorkspace } from "./workspace";

export const WORKSPACE_FILE_FORMAT = "showme.workspace";
export const WORKSPACE_FILE_VERSION = 1;

export interface WorkspaceFile {
  format: typeof WORKSPACE_FILE_FORMAT;
  version: typeof WORKSPACE_FILE_VERSION;
  name: string;
  exported_at: string;
  layout: SerializedWorkspace;
}

export type WorkspaceImport =
  { ok: true; name: string; layout: SerializedWorkspace } | { ok: false; error: string };

const MAX_NAME = 80;

export function buildWorkspaceFile(
  name: string,
  layout: SerializedWorkspace,
  now: Date = new Date(),
): WorkspaceFile {
  const clean = name.trim().slice(0, MAX_NAME) || "Layout";
  return {
    format: WORKSPACE_FILE_FORMAT,
    version: WORKSPACE_FILE_VERSION,
    name: clean,
    exported_at: now.toISOString(),
    layout,
  };
}

export function workspaceFileName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug || "layout"}.showme-workspace.json`;
}

/** Parse and validate a workspace file. Never throws. */
export function parseWorkspaceFile(text: string): WorkspaceImport {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, error: "The file is not valid JSON." };
  }
  if (!data || typeof data !== "object") {
    return { ok: false, error: "The file is not a ShowMe workspace." };
  }
  const file = data as Record<string, unknown>;
  if (file.format !== WORKSPACE_FILE_FORMAT) {
    return { ok: false, error: "The file is not a ShowMe workspace." };
  }
  if (file.version !== WORKSPACE_FILE_VERSION) {
    return {
      ok: false,
      error: `Unsupported workspace file version ${String(file.version)}.`,
    };
  }
  const layout = file.layout as Record<string, unknown> | undefined;
  if (
    !layout ||
    typeof layout !== "object" ||
    !layout.tree ||
    typeof layout.tree !== "object" ||
    typeof layout.focusedId !== "string"
  ) {
    return { ok: false, error: "The workspace file has no usable layout." };
  }
  const name = typeof file.name === "string" ? file.name.trim().slice(0, MAX_NAME) : "";
  return {
    ok: true,
    name: name || "Imported layout",
    layout: {
      tree: layout.tree as SerializedWorkspace["tree"],
      focusedId: layout.focusedId,
      savedAt:
        typeof layout.savedAt === "string" ? layout.savedAt : new Date().toISOString(),
    },
  };
}
