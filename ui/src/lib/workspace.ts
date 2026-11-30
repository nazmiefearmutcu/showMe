/**
 * Workspace tree — first-party multi-pane state.
 *
 * The tree is a recursive structure of:
 *   leaf  → { id, kind: "leaf", code, symbol? }
 *   split → { id, kind: "split", direction: "h"|"v", children, sizes }
 *
 * `sizes` always sums to ~1.0 and matches `children.length`. The renderer
 * (shell/Workspace.tsx) walks this tree and lays panes out.
 *
 * Round 15 keeps the pane content addressed by `code`+`symbol`, looked up
 * via the same `resolvePane` registry as the single-pane router. The hash
 * router still owns navigation; it pushes route changes into the *focused*
 * leaf so ⌘K and the sidebar remain symmetric with single-pane mode.
 */
import { createContext, useContext, useEffect, useState } from "react";
import { create } from "zustand";
import { normalizeSymbolInput } from "./symbols";
import {
  compact,
  findFreeSlot,
  LAYOUT_VERSION,
  moveItem,
  normalize as normalizeGridItems,
  resizeItem,
  type GridItem,
} from "../panes/welcome-grid/layout-math";

export type Direction = "h" | "v";

/**
 * Canonical symbol-link groups. Link groups are a small, fixed vocabulary
 * (A–D) so a persisted group id is always verifiable; anything else is
 * sanitized away on restore (see `isLinkGroupId`).
 */
export const LINK_GROUP_IDS = ["A", "B", "C", "D"] as const;
export type LinkGroupId = (typeof LINK_GROUP_IDS)[number];

export function isLinkGroupId(value: unknown): value is LinkGroupId {
  return typeof value === "string" && (LINK_GROUP_IDS as readonly string[]).includes(value);
}

export interface LeafNode {
  id: string;
  kind: "leaf";
  code: string;
  symbol?: string;
  /** Symbol-link group: leaves sharing a non-empty group rebind in lockstep. */
  linkGroup?: string;
  /**
   * Stable per-pane key. Pane ids are regenerated whenever a layout is loaded,
   * but the restore key travels with the pane through save, load and export,
   * so per-pane state can be found again after a preset switch or a file import.
   */
  restoreKey?: string;
}

const RESTORE_KEY = /^r-[a-z0-9]{8,40}$/;

/** A fresh restore key for a pane. */
export function newRestoreKey(): string {
  const body = nextId().replace(/^n-/, "").slice(0, 16);
  return `r-${body}`;
}

/** A pane's restore key when it is well formed, otherwise undefined. */
export function sanitizeRestoreKey(value: unknown): string | undefined {
  return typeof value === "string" && RESTORE_KEY.test(value) ? value : undefined;
}

/** Storage key for state a pane keeps across layout changes (never shared between panes). */
export function paneStateKey(restoreKey: string, name: string): string {
  return `showme.pane.${restoreKey}.${name}`;
}

export interface SplitNode {
  id: string;
  kind: "split";
  direction: Direction;
  children: WorkspaceNode[];
  sizes: number[];
}

/**
 * A tile on a free-form grid. A tile is a leaf (same code, symbol, link group
 * and restore key as any pane) with 12-column geometry in grid cells, so focus,
 * symbol linking and pane state work on tiles exactly as on split leaves.
 */
export interface GridTile extends LeafNode {
  x: number;
  y: number;
  w: number;
  h: number;
  minW: number;
  minH: number;
}

/**
 * Free-form 12-column grid of tiles (drag, corner resize, collision swap and
 * vertical compaction). The grid math is shared with the home widget grid
 * (panes/welcome-grid/layout-math.ts); this node only stores the geometry.
 */
export interface GridNode {
  id: string;
  kind: "grid";
  tiles: GridTile[];
}

export type WorkspaceNode = LeafNode | SplitNode | GridNode;

/** Direct children of a node: split children, grid tiles, none for a leaf. */
export function childrenOf(node: WorkspaceNode): WorkspaceNode[] {
  if (node.kind === "leaf") return [];
  if (node.kind === "grid") return node.tiles;
  return node.children;
}

/**
 * CRITICAL #3 (UI-Shell-Bundle UB) — node-id generator.
 *
 * The old implementation paired a module-scoped `_id` counter with a 4-char
 * random suffix. That breaks down across multi-window Tauri shells because
 * the counter only protects within a single JS realm — two webviews can
 * (and did) hand out `n1-abcd` simultaneously, then collide when one
 * workspace is serialized into the other's persistence file. The 4-char
 * suffix is also a 1-in-1.6M collision risk per realm given the small
 * working set sizes (≤30 leaves).
 *
 * Switching to a 16-char crypto-random suffix gives ~2^80 of entropy per
 * id and removes the counter dependency entirely. In jsdom (vitest) and
 * older webviews where `crypto.randomUUID` is missing we fall back to
 * `crypto.getRandomValues` + base36 — same entropy budget. Last-resort
 * `Math.random` keeps the function pure on truly broken environments.
 */
function nextId(): string {
  const g = typeof globalThis === "undefined" ? undefined : (globalThis as { crypto?: Crypto });
  const c = g?.crypto;
  if (c && typeof c.randomUUID === "function") {
    return `n-${c.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  }
  if (c && typeof c.getRandomValues === "function") {
    const buf = new Uint8Array(10);
    c.getRandomValues(buf);
    let out = "";
    for (let i = 0; i < buf.length; i += 1) out += buf[i].toString(36).padStart(2, "0");
    return `n-${out.slice(0, 16)}`;
  }
  // Defensive last-resort — keep entropy high enough to avoid the 4-char
  // birthday problem from the legacy generator.
  return `n-${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`;
}

export function leaf(code: string, symbol?: string): LeafNode {
  return {
    id: nextId(),
    kind: "leaf",
    code: code.toUpperCase(),
    symbol,
    restoreKey: newRestoreKey(),
  };
}

export function split(
  direction: Direction,
  children: WorkspaceNode[],
  sizes?: number[],
): SplitNode {
  const n = children.length;
  const equal = Array.from({ length: n }, () => 1 / n);
  return {
    id: nextId(),
    kind: "split",
    direction,
    children,
    sizes: sizes && sizes.length === n ? normalize(sizes) : equal,
  };
}

export function normalize(sizes: number[]): number[] {
  const sum = sizes.reduce((s, v) => s + Math.max(v, 0), 0);
  if (sum <= 0) return sizes.map(() => 1 / sizes.length);
  return sizes.map((v) => Math.max(v, 0) / sum);
}

/**
 * Upper bound on tiles in one grid. Persistence (workspace-persist) and the
 * workspace file (workspace-file) both reject larger grids, so the add path
 * must stop at the same cap or a layout would save but never load again.
 */
export const MAX_GRID_TILES = 64;

/** Default tile geometry used when a tile is added without a size. */
export const DEFAULT_TILE_SIZE = { w: 6, h: 8, minW: 3, minH: 3 } as const;

export interface TileGeometry {
  x: number;
  y: number;
  w: number;
  h: number;
  minW?: number;
  minH?: number;
}

/** A grid tile for a pane code. Geometry is normalized when the grid is built. */
export function gridTile(code: string, geometry: TileGeometry, symbol?: string): GridTile {
  const base = leaf(code, symbol);
  return {
    ...base,
    x: geometry.x,
    y: geometry.y,
    w: geometry.w,
    h: geometry.h,
    minW: geometry.minW ?? DEFAULT_TILE_SIZE.minW,
    minH: geometry.minH ?? DEFAULT_TILE_SIZE.minH,
  };
}

/** A grid node from tiles; geometry is clamped, de-collided and compacted. */
export function gridNode(tiles: GridTile[]): GridNode {
  return { id: nextId(), kind: "grid", tiles: sanitizeGridTiles(tiles) };
}

function tilesToItems(tiles: GridTile[]): GridItem[] {
  return tiles.map((t) => ({
    id: t.id,
    kind: t.code,
    x: t.x,
    y: t.y,
    w: t.w,
    h: t.h,
    minW: t.minW,
    minH: t.minH,
  }));
}

function applyItems(tiles: GridTile[], items: GridItem[]): GridTile[] {
  const byId = new Map(items.map((it) => [it.id, it] as const));
  return tiles.map((t) => {
    const g = byId.get(t.id);
    return g ? { ...t, x: g.x, y: g.y, w: g.w, h: g.h, minW: g.minW, minH: g.minH } : t;
  });
}

/**
 * Clamp geometry, resolve overlaps and compact. Untrusted or hand-edited
 * tiles are made valid here, never rejected. Duplicate ids are dropped.
 */
export function sanitizeGridTiles(tiles: GridTile[]): GridTile[] {
  const seen = new Set<string>();
  const unique = tiles.filter((t) => {
    if (seen.has(t.id)) return false;
    seen.add(t.id);
    return true;
  });
  return applyItems(unique, normalizeGridItems(tilesToItems(unique)));
}

/** Layout of one grid after a move/resize/add, as a tile list. */
function gridWith(grid: GridNode, tiles: GridTile[]): GridNode {
  return { ...grid, tiles };
}

/** The grid node that contains a tile id, or null. */
export function gridContaining(node: WorkspaceNode, tileId: string): GridNode | null {
  if (node.kind === "grid") return node.tiles.some((t) => t.id === tileId) ? node : null;
  for (const c of childrenOf(node)) {
    const hit = gridContaining(c, tileId);
    if (hit) return hit;
  }
  return null;
}

function mapGrid(
  node: WorkspaceNode,
  gridId: string,
  fn: (grid: GridNode) => GridNode,
): WorkspaceNode {
  if (node.kind === "grid") return node.id === gridId ? fn(node) : node;
  if (node.kind === "split") {
    return { ...node, children: node.children.map((c) => mapGrid(c, gridId, fn)) };
  }
  return node;
}

/** A pending change to one grid tile: a move to a cell, or a resize. */
export type GridTileOp =
  | { kind: "move"; tileId: string; x: number; y: number }
  | { kind: "resize"; tileId: string; w: number; h: number };

/**
 * Tiles after one move or resize: other tiles are pushed aside and everything
 * compacts upward. Pure; used for the live drag preview and the committed
 * store action, so both show the same layout.
 */
export function gridTilesAfter(tiles: GridTile[], op: GridTileOp): GridTile[] {
  const layout = { version: LAYOUT_VERSION, items: tilesToItems(tiles) };
  const next =
    op.kind === "move"
      ? moveItem(layout, op.tileId, op.x, op.y)
      : resizeItem(layout, op.tileId, op.w, op.h);
  return applyItems(tiles, next.items);
}

/** Move a tile to a cell (other tiles are pushed aside, then compacted). Pure. */
export function moveGridTileInTree(
  tree: WorkspaceNode,
  gridId: string,
  tileId: string,
  x: number,
  y: number,
): WorkspaceNode {
  return mapGrid(tree, gridId, (grid) =>
    gridWith(grid, gridTilesAfter(grid.tiles, { kind: "move", tileId, x, y })),
  );
}

/** Resize a tile (respecting its minimum size). Pure. */
export function resizeGridTileInTree(
  tree: WorkspaceNode,
  gridId: string,
  tileId: string,
  w: number,
  h: number,
): WorkspaceNode {
  return mapGrid(tree, gridId, (grid) =>
    gridWith(grid, gridTilesAfter(grid.tiles, { kind: "resize", tileId, w, h })),
  );
}

/**
 * Add a tile for a pane code in the first free slot of a grid. Returns the
 * tree and the new tile's id; a grid already at MAX_GRID_TILES is returned
 * unchanged with an empty id. Pure.
 */
export function addGridTileInTree(
  tree: WorkspaceNode,
  gridId: string,
  code: string,
  symbol?: string,
): { tree: WorkspaceNode; tileId: string } {
  let tileId = "";
  const next = mapGrid(tree, gridId, (grid) => {
    if (grid.tiles.length >= MAX_GRID_TILES) return grid;
    const size = DEFAULT_TILE_SIZE;
    const items = tilesToItems(grid.tiles);
    const slot = findFreeSlot(items, size.w, size.h);
    const tile = gridTile(code, { ...slot, w: size.w, h: size.h, minW: size.minW, minH: size.minH }, symbol);
    tileId = tile.id;
    return gridWith(grid, sanitizeGridTiles([...grid.tiles, tile]));
  });
  return { tree: next, tileId };
}

/** Remove one tile from a grid; the rest compact upward. Null when the grid empties. */
function removeGridTile(grid: GridNode, id: string): GridNode | null {
  if (!grid.tiles.some((t) => t.id === id)) return grid;
  const remaining = grid.tiles.filter((t) => t.id !== id);
  if (remaining.length === 0) return null;
  return gridWith(grid, applyItems(remaining, compact(tilesToItems(remaining))));
}

// HIGH #9 (UI-Shell-Bundle UB) — `resetTo` subscribers.
//
// When the workspace tree is wholesale replaced (preset switch, S11
// migration self-heal, programmatic reset) any in-flight pane fetches
// and lingering AbortControllers used to outlive the unmount and write
// back into stores belonging to leaves that no longer existed. The
// public `onWorkspaceReset` hook lets feature modules (sidecar request
// queue, pin store, link-group registry) register a cleanup callback
// that fires *before* the tree is swapped. Synchronous to keep React's
// commit cycle untangled.
type ResetSubscriber = () => void;
const resetSubscribers = new Set<ResetSubscriber>();

export function onWorkspaceReset(fn: ResetSubscriber): () => void {
  resetSubscribers.add(fn);
  return () => resetSubscribers.delete(fn);
}

function runResetSubscribers(): void {
  for (const fn of resetSubscribers) {
    try {
      fn();
    } catch (err) {
      console.warn("onWorkspaceReset subscriber threw", err);
    }
  }
}

interface WorkspaceState {
  tree: WorkspaceNode;
  focusedId: string;
  setTree: (tree: WorkspaceNode, focusedId?: string) => void;
  setFocused: (id: string) => void;
  /** Replace the focused leaf's code/symbol (route-driven). */
  setFocusedTarget: (code: string, symbol?: string) => void;
  /** Replace a specific leaf's code/symbol from in-pane controls. */
  setLeafTarget: (leafId: string, code: string, symbol?: string) => void;
  /** Toggle the symbol-link group on the focused leaf. */
  setLeafLinkGroup: (leafId: string, linkGroup?: string) => void;
  /**
   * Assign the same symbol-link group to EVERY leaf ("Link all panes").
   * `undefined` clears all links ("Clear all links"). No symbol rebinding
   * happens here — group membership only takes effect on the next symbol
   * change, matching the existing link semantics.
   */
  setAllLinkGroups: (linkGroup?: string) => void;
  /** Split the focused leaf in half along `direction`, opening a new leaf with `code`. */
  splitFocused: (direction: Direction, target?: { code: string; symbol?: string }) => void;
  /** Close the focused leaf; collapses parent split if only 1 sibling remains. */
  closeFocused: () => boolean;
  /** Reset workspace to a single leaf. */
  resetTo: (code: string, symbol?: string) => void;
  /** Update sizes on a split node (called from drag handles). */
  setSplitSizes: (splitId: string, sizes: number[]) => void;
  /** Move a grid tile to a cell (drag or arrow keys). */
  moveGridTile: (gridId: string, tileId: string, x: number, y: number) => void;
  /** Resize a grid tile (corner handle or Shift+arrow). */
  resizeGridTile: (gridId: string, tileId: string, w: number, h: number) => void;
  /** Add a tile for a pane code to a grid, in the first free slot. */
  addGridTile: (gridId: string, code: string, symbol?: string) => void;
}

// S10 dashboard-restore: cold boot lands on the single HOME leaf, which
// `Workspace.tsx` renders via the native `<Welcome />` dashboard. The
// S09 design-export cockpit (`PrChart` / `SITUATION BRIEFING` /
// `SIDECAR :8421`) is permanently neutered by the HOME branch — HOME is
// safe and native again, so it's the right cold-boot surface. Markets
// Overview stays as an explicit preset (`loadBuiltinPreset("markets-
// overview")`), not the default behavior.
const root = leaf("HOME");

export const useWorkspace = create<WorkspaceState>((set, get) => ({
  tree: root,
  focusedId: root.id,
  setTree: (tree, focusedId) =>
    set({ tree, focusedId: focusedId ?? firstLeafId(tree) }),
  setFocused: (id) => set({ focusedId: id }),
  setFocusedTarget: (code, symbol) =>
    set((s) => {
      const focused = findLeaf(s.tree, s.focusedId);
      let next = updateLeaf(s.tree, s.focusedId, code, symbol);
      // If the focused leaf belongs to a link group, rebroadcast the
      // symbol to every other leaf in the same group (their code stays).
      if (focused?.linkGroup && symbol) {
        next = broadcastSymbolToGroup(next, focused.linkGroup, symbol, focused.id);
      }
      return { tree: next };
    }),
  setLeafTarget: (leafId, code, symbol) =>
    set((s) => {
      const leaf = findLeaf(s.tree, leafId);
      let next = updateLeaf(s.tree, leafId, code, symbol);
      if (leaf?.linkGroup && symbol) {
        next = broadcastSymbolToGroup(next, leaf.linkGroup, symbol, leaf.id);
      }
      return { tree: next };
    }),
  setLeafLinkGroup: (leafId, linkGroup) =>
    set((s) => ({
      tree: replaceNode(s.tree, leafId, (n) =>
        n.kind === "leaf" ? { ...n, linkGroup: linkGroup || undefined } : n,
      ),
    })),
  setAllLinkGroups: (linkGroup) =>
    set((s) => ({ tree: setAllLinkGroupsInTree(s.tree, linkGroup) })),
  splitFocused: (direction, target) => {
    const { tree, focusedId } = get();
    const focused = findLeaf(tree, focusedId);
    if (!focused) return;
    // A grid tile cannot be split in two (the grid has no split children), so
    // splitting a tile adds a new tile for the same target to its grid.
    const grid = gridContaining(tree, focusedId);
    if (grid) {
      get().addGridTile(grid.id, target?.code ?? focused.code, target?.symbol ?? focused.symbol);
      return;
    }
    const spawn = leaf(target?.code ?? focused.code, target?.symbol ?? focused.symbol);
    const next = replaceNode(tree, focusedId, () =>
      split(direction, [{ ...focused }, spawn]),
    );
    set({ tree: next, focusedId: spawn.id });
  },
  closeFocused: () => {
    const { tree, focusedId } = get();
    const next = removeLeaf(tree, focusedId);
    if (!next) return false;
    set({ tree: next, focusedId: firstLeafId(next) });
    return true;
  },
  resetTo: (code, symbol) => {
    // HIGH #9: notify subscribers that the previous tree is being
    // discarded. The hook lets in-flight pane fetches abort and lets
    // pinned/link bindings drop references to leaf ids that are about
    // to disappear. Errors in subscribers must not block the reset.
    try {
      runResetSubscribers();
    } catch (err) {
      console.warn("workspace.resetTo subscriber threw", err);
    }
    const root = leaf(code, symbol);
    set({ tree: root, focusedId: root.id });
  },
  setSplitSizes: (splitId, sizes) =>
    set((s) => ({ tree: updateSplitSizes(s.tree, splitId, sizes) })),
  moveGridTile: (gridId, tileId, x, y) =>
    set((s) => ({ tree: moveGridTileInTree(s.tree, gridId, tileId, x, y) })),
  resizeGridTile: (gridId, tileId, w, h) =>
    set((s) => ({ tree: resizeGridTileInTree(s.tree, gridId, tileId, w, h) })),
  addGridTile: (gridId, code, symbol) => {
    const { tree } = get();
    const next = addGridTileInTree(tree, gridId, code, symbol);
    set({ tree: next.tree, focusedId: next.tileId || get().focusedId });
  },
}));

// ── Pure helpers ─────────────────────────────────────────────────────────

export function firstLeafId(node: WorkspaceNode): string {
  if (node.kind === "leaf") return node.id;
  const [first] = childrenOf(node);
  return first ? firstLeafId(first) : node.id;
}

/** Number of panes (leaves and grid tiles) in a tree. */
export function leafCount(node: WorkspaceNode): number {
  if (node.kind === "leaf") return 1;
  return childrenOf(node).reduce((sum, c) => sum + leafCount(c), 0);
}

/**
 * True when closing the focused pane would actually remove something. A lone
 * leaf or a single-tile grid is the only pane on screen; `removeLeaf` returns
 * null for it, so closing it is a silent no-op and callers must not swallow
 * the input for it.
 */
export function canCloseFocusedPane(node: WorkspaceNode): boolean {
  return leafCount(node) > 1;
}

export function findLeaf(node: WorkspaceNode, id: string): LeafNode | null {
  if (node.kind === "leaf") return node.id === id ? node : null;
  for (const c of childrenOf(node)) {
    const hit = findLeaf(c, id);
    if (hit) return hit;
  }
  return null;
}

export function findParent(
  node: WorkspaceNode,
  childId: string,
  parent: SplitNode | null = null,
): SplitNode | null {
  if (node.kind === "leaf") return node.id === childId ? parent : null;
  // Grid tiles have no split parent; a grid is a leaf container, not a split.
  if (node.kind === "grid") return null;
  for (const c of node.children) {
    if (c.id === childId) return node;
    const hit = findParent(c, childId, node);
    if (hit) return hit;
  }
  return null;
}

function replaceNode(
  node: WorkspaceNode,
  id: string,
  replacer: (n: WorkspaceNode) => WorkspaceNode,
): WorkspaceNode {
  if (node.id === id) return replacer(node);
  if (node.kind === "split") {
    return {
      ...node,
      children: node.children.map((c) => replaceNode(c, id, replacer)),
    };
  }
  if (node.kind === "grid") {
    return {
      ...node,
      tiles: node.tiles.map((t) => {
        if (t.id !== id) return t;
        const r = replacer(t);
        // A tile keeps its geometry; only the leaf fields can change.
        return r.kind === "leaf" ? { ...t, ...r } : t;
      }),
    };
  }
  return node;
}

function updateLeaf(
  node: WorkspaceNode,
  id: string,
  code: string,
  symbol?: string,
): WorkspaceNode {
  return replaceNode(node, id, (n) => {
    if (n.kind !== "leaf") return n;
    const normalizedSymbol = normalizeSymbolInput(symbol);
    return { ...n, code: code.toUpperCase(), symbol: normalizedSymbol || undefined };
  });
}

/**
 * Apply one link group to every leaf in the tree (or clear all groups when
 * `linkGroup` is falsy). Pure — the store action wraps it. Only touches
 * `linkGroup`; codes/symbols are left exactly as they are.
 */
export function setAllLinkGroupsInTree(
  node: WorkspaceNode,
  linkGroup?: string,
): WorkspaceNode {
  if (node.kind === "leaf") return { ...node, linkGroup: linkGroup || undefined };
  if (node.kind === "grid") {
    return { ...node, tiles: node.tiles.map((t) => ({ ...t, linkGroup: linkGroup || undefined })) };
  }
  return { ...node, children: node.children.map((c) => setAllLinkGroupsInTree(c, linkGroup)) };
}

/**
 * HIGH #10 (UI-Shell-Bundle UB) — cycle-safe link-group broadcast.
 *
 * The legacy version was a pure tree walk that assumed `node` is a real
 * tree. In practice a defensive `visited` set is still cheap and rules
 * out a category of bugs where a malformed persisted tree (or a future
 * graph-style structure) would otherwise recurse forever. We also cap
 * the number of leaves we touch per single broadcast to `MAX_BROADCAST_
 * LEAVES`, so a single setFocusedTarget can never spend more than that
 * many writes on linked siblings even if the tree balloons.
 */
const MAX_BROADCAST_LEAVES = 20;

export function broadcastSymbolToGroup(
  node: WorkspaceNode,
  group: string,
  symbol: string,
  originId: string,
  visited?: Set<string>,
  counter?: { count: number },
): WorkspaceNode {
  const seen = visited ?? new Set<string>();
  const ctr = counter ?? { count: 0 };
  if (seen.has(node.id)) return node; // already walked — bail (cycle)
  seen.add(node.id);
  if (node.kind === "leaf") {
    if (node.id !== originId && node.linkGroup === group) {
      if (ctr.count >= MAX_BROADCAST_LEAVES) return node;
      ctr.count += 1;
      return { ...node, symbol: normalizeSymbolInput(symbol) || undefined };
    }
    return node;
  }
  if (node.kind === "grid") {
    return {
      ...node,
      tiles: node.tiles.map(
        (t) => broadcastSymbolToGroup(t, group, symbol, originId, seen, ctr) as GridTile,
      ),
    };
  }
  return {
    ...node,
    children: node.children.map((c) =>
      broadcastSymbolToGroup(c, group, symbol, originId, seen, ctr),
    ),
  };
}

function updateSplitSizes(
  node: WorkspaceNode,
  splitId: string,
  sizes: number[],
): WorkspaceNode {
  return replaceNode(node, splitId, (n) => {
    if (n.kind !== "split") return n;
    return { ...n, sizes: normalize(sizes) };
  });
}

/**
 * Remove the leaf with id. If its parent ends up with one child, replace
 * the parent with that surviving child (collapse). Returns null if the
 * removal would empty the tree (caller should keep a fallback leaf).
 */
export function removeLeaf(
  node: WorkspaceNode,
  id: string,
): WorkspaceNode | null {
  if (node.kind === "leaf") return node.id === id ? null : node;
  if (node.kind === "grid") return removeGridTile(node, id);
  // Recurse into children, carrying each survivor's pre-removal size so the
  // redistribution below can stay proportional.
  const newChildren: WorkspaceNode[] = [];
  const survivorSizes: number[] = [];
  let collapsed = false;
  for (let i = 0; i < node.children.length; i += 1) {
    const r = removeLeaf(node.children[i], id);
    if (r === null) {
      collapsed = true;
      continue;
    }
    newChildren.push(r);
    survivorSizes.push(node.sizes[i] ?? 1 / node.children.length);
  }
  if (newChildren.length === 0) return null;
  if (newChildren.length === 1) return newChildren[0]; // collapse
  if (collapsed) {
    // Re-distribute the removed pane's share proportionally to the
    // survivors' pre-removal sizes. The old code split EQUALLY, so closing
    // one pane of a 0.5/0.3/0.2 row silently flattened the rest to 0.5/0.5
    // and destroyed the user's layout on every ⌘W.
    const total = survivorSizes.reduce((s, v) => s + v, 0);
    const sizes =
      total > 0
        ? survivorSizes.map((v) => v / total)
        : Array.from({ length: survivorSizes.length }, () => 1 / survivorSizes.length);
    return { ...node, children: newChildren, sizes };
  }
  return { ...node, children: newChildren };
}

// ── Serialization (presets / window-state) ───────────────────────────────

export interface SerializedWorkspace {
  tree: WorkspaceNode;
  focusedId: string;
  savedAt: string;
}

export function serializeWorkspace(): SerializedWorkspace {
  const { tree, focusedId } = useWorkspace.getState();
  return {
    tree: deepClone(tree),
    focusedId,
    savedAt: new Date().toISOString(),
  };
}

export function loadWorkspace(state: SerializedWorkspace): void {
  if (!state || !state.tree) return;
  // HIGH #9 — preset switch / poison self-heal goes through this code
  // path; run the same reset subscribers so the previous tree's pane
  // requests, link-group bindings, and pinned ids can be cleaned.
  try {
    runResetSubscribers();
  } catch (err) {
    console.warn("loadWorkspace reset subscribers threw", err);
  }
  // Rebuild ids so we don't collide with the live tree.
  const tree = remapIds(state.tree);
  // After remap, focusedId is stale — fall back to first leaf.
  useWorkspace.getState().setTree(tree, firstLeafId(tree));
}

function remapIds(node: WorkspaceNode, seenKeys: Set<string> = new Set()): WorkspaceNode {
  if (node.kind === "grid") {
    // Tiles keep their geometry; ids and restore keys are regenerated like any leaf.
    const tiles = node.tiles.map((t) => remapIds(t, seenKeys) as GridTile);
    return { ...node, id: nextId(), tiles: sanitizeGridTiles(tiles) };
  }
  if (node.kind === "leaf") {
    const symbol = normalizeSymbolInput(node.symbol);
    // Persisted/imported trees can carry a malformed link group (legacy
    // id, number, arbitrary string). Only the fixed A–D vocabulary is a
    // real group; anything else is sanitized away rather than surviving
    // into linking behavior.
    const linkGroup = isLinkGroupId(node.linkGroup) ? node.linkGroup : undefined;
    // The restore key is kept when it is well formed; a missing, malformed
    // or repeated one (a hand-edited or doubly imported file) gets a fresh
    // key, so two panes never share saved state.
    let restoreKey = sanitizeRestoreKey(node.restoreKey);
    if (!restoreKey || seenKeys.has(restoreKey)) restoreKey = newRestoreKey();
    seenKeys.add(restoreKey);
    return { ...node, id: nextId(), symbol: symbol || undefined, linkGroup, restoreKey };
  }
  return {
    ...node,
    id: nextId(),
    children: node.children.map((child) => remapIds(child, seenKeys)),
  };
}

// ── Per-pane state (survives layout switches) ────────────────────────────

/** The restore key of the leaf a pane renders in; null outside a leaf. */
export const PaneRestoreKeyContext = createContext<string | null>(null);

/** Type guard for a fixed vocabulary of string values (for usePaneState). */
export function oneOf<T extends string>(options: readonly T[]): (value: unknown) => value is T {
  return (value: unknown): value is T =>
    typeof value === "string" && (options as readonly string[]).includes(value);
}

/** Type guard for free text (a filter or search string) kept by usePaneState. */
export function isText(value: unknown): value is string {
  return typeof value === "string";
}

/** Stored value for a pane key, or the fallback when absent, unreadable or invalid. Never throws. */
export function readPaneState<T>(
  storageKey: string | null,
  fallback: T,
  validate?: (value: unknown) => value is T,
): T {
  if (!storageKey) return fallback;
  try {
    if (typeof localStorage === "undefined") return fallback;
    const raw = localStorage.getItem(storageKey);
    if (raw === null) return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (validate && !validate(parsed)) return fallback;
    return parsed as T;
  } catch {
    return fallback;
  }
}

/** Persist a pane's value. A blocked or full storage just means the value is not remembered. */
export function writePaneState(storageKey: string, value: unknown): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(storageKey, JSON.stringify(value));
  } catch {
    // Quota exceeded or storage disabled: the pane keeps working in memory.
  }
}

interface PaneStateEntry<T> {
  key: string | null;
  value: T;
  dirty: boolean;
}

/**
 * Per-pane UI state (a filter, a selection, a search string) that survives
 * preset loads and file imports. The value is saved under the leaf's restore
 * key, so the same pane brings its state back after the layout is loaded
 * again. Outside a leaf there is no key and the hook behaves like useState.
 * Storage errors are swallowed, so the pane still works without persistence.
 */
export function usePaneState<T>(
  name: string,
  fallback: T,
  validate?: (value: unknown) => value is T,
): [T, (next: T | ((prev: T) => T)) => void] {
  const restoreKey = useContext(PaneRestoreKeyContext);
  const storageKey = restoreKey ? paneStateKey(restoreKey, name) : null;
  const [entry, setEntry] = useState<PaneStateEntry<T>>(() => ({
    key: storageKey,
    value: readPaneState(storageKey, fallback, validate),
    dirty: false,
  }));
  // The pane moved onto another restore key (a layout was loaded): read that key's value.
  if (entry.key !== storageKey) {
    setEntry({ key: storageKey, value: readPaneState(storageKey, fallback, validate), dirty: false });
  }
  const value = entry.key === storageKey ? entry.value : readPaneState(storageKey, fallback, validate);

  useEffect(() => {
    if (storageKey && entry.dirty && entry.key === storageKey) {
      writePaneState(storageKey, entry.value);
    }
  }, [storageKey, entry]);

  const set = (next: T | ((prev: T) => T)) => {
    setEntry((prev) => {
      const base =
        prev.key === storageKey ? prev.value : readPaneState(storageKey, fallback, validate);
      const resolved = typeof next === "function" ? (next as (prev: T) => T)(base) : next;
      return { key: storageKey, value: resolved, dirty: true };
    });
  };
  return [value, set];
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
