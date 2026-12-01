/**
 * Shareable workspace files: a saved layout as a standalone JSON document
 * (`format: "showme.workspace"`). Import validates the envelope and the whole
 * pane tree before anything touches the live workspace: depth, node count,
 * pane codes, symbols, split sizes and link groups. A file that fails any of
 * these is refused with a reason, and unknown extra fields are dropped.
 */
import type { GridTile, LeafNode, SerializedWorkspace, SplitNode, WorkspaceNode } from "./workspace";
import { MAX_GRID_TILES, isLinkGroupId, sanitizeGridTiles, sanitizeRestoreKey } from "./workspace";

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
const MAX_DEPTH = 12;
const MAX_NODES = 200;
const MAX_CHILDREN = 8;
const MAX_CODE = 32;
const CODE = /^[A-Z0-9_-]+$/;
const SYMBOL = /^[A-Za-z0-9._:=^/-]{1,40}$/;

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

type Check = { ok: true } | { ok: false; error: string };

function checkTree(node: unknown, depth: number, budget: { nodes: number }): Check {
  if (depth > MAX_DEPTH) return { ok: false, error: "The layout is nested too deeply." };
  budget.nodes -= 1;
  if (budget.nodes < 0) return { ok: false, error: "The layout holds too many panes." };
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    return { ok: false, error: "The layout has a pane that is not an object." };
  }
  const n = node as Record<string, unknown>;
  if (typeof n.id !== "string" || n.id.length === 0 || n.id.length > 80) {
    return { ok: false, error: "The layout has a pane without a valid id." };
  }
  if (n.kind === "leaf") {
    if (typeof n.code !== "string" || n.code.length > MAX_CODE || !CODE.test(n.code.toUpperCase())) {
      return { ok: false, error: `Pane code "${String(n.code)}" is not valid.` };
    }
    if (n.symbol !== undefined && (typeof n.symbol !== "string" || !SYMBOL.test(n.symbol))) {
      return { ok: false, error: `Pane symbol "${String(n.symbol)}" is not valid.` };
    }
    return { ok: true };
  }
  if (n.kind === "grid") {
    if (!Array.isArray(n.tiles) || n.tiles.length === 0 || n.tiles.length > MAX_GRID_TILES) {
      return { ok: false, error: `A grid must hold between 1 and ${MAX_GRID_TILES} tiles.` };
    }
    for (const tile of n.tiles) {
      const t = tile as unknown as Record<string, unknown>;
      if (t.kind !== "leaf") return { ok: false, error: "A grid holds only tiles." };
      const r = checkTree(tile, depth + 1, budget);
      if (!r.ok) return r;
      for (const key of ["x", "y", "w", "h", "minW", "minH"]) {
        if (typeof t[key] !== "number" || !Number.isFinite(t[key] as number)) {
          return { ok: false, error: "A grid tile has an invalid position or size." };
        }
      }
    }
    return { ok: true };
  }
  if (n.kind === "split") {
    if (n.direction !== "h" && n.direction !== "v") {
      return { ok: false, error: "A split has no valid direction." };
    }
    if (!Array.isArray(n.children) || n.children.length === 0 || n.children.length > MAX_CHILDREN) {
      return { ok: false, error: `A split must hold between 1 and ${MAX_CHILDREN} panes.` };
    }
    if (!Array.isArray(n.sizes) || n.sizes.length !== n.children.length) {
      return { ok: false, error: "A split's sizes do not match its panes." };
    }
    if (!n.sizes.every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)) {
      return { ok: false, error: "A split has an invalid size." };
    }
    for (const child of n.children) {
      const r = checkTree(child, depth + 1, budget);
      if (!r.ok) return r;
    }
    return { ok: true };
  }
  return { ok: false, error: "The layout has a pane of unknown kind." };
}

/** Keep only the fields the workspace understands. */
function sanitizeLeaf(node: LeafNode): LeafNode {
  const leafNode: LeafNode = {
    id: node.id,
    kind: "leaf",
    code: node.code.toUpperCase(),
    restoreKey: sanitizeRestoreKey(node.restoreKey),
  };
  if (typeof node.symbol === "string") leafNode.symbol = node.symbol;
  if (isLinkGroupId(node.linkGroup)) leafNode.linkGroup = node.linkGroup;
  return leafNode;
}

function sanitizeTree(node: WorkspaceNode): WorkspaceNode {
  if (node.kind === "leaf") return sanitizeLeaf(node);
  if (node.kind === "grid") {
    const tiles = node.tiles.map((t) => ({
      ...sanitizeLeaf(t),
      x: t.x,
      y: t.y,
      w: t.w,
      h: t.h,
      minW: t.minW,
      minH: t.minH,
    })) as GridTile[];
    return { id: node.id, kind: "grid", tiles: sanitizeGridTiles(tiles) };
  }
  const split: SplitNode = {
    id: node.id,
    kind: "split",
    direction: node.direction,
    children: node.children.map(sanitizeTree),
    sizes: node.sizes.slice(),
  };
  return split;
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
  const check = checkTree(layout.tree, 0, { nodes: MAX_NODES });
  if (!check.ok) return { ok: false, error: check.error };
  const name = typeof file.name === "string" ? file.name.trim().slice(0, MAX_NAME) : "";
  return {
    ok: true,
    name: name || "Imported layout",
    layout: {
      tree: sanitizeTree(layout.tree as WorkspaceNode),
      focusedId: layout.focusedId,
      savedAt:
        typeof layout.savedAt === "string" ? layout.savedAt : new Date().toISOString(),
    },
  };
}
