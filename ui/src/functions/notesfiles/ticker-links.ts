/**
 * Ticker links for notes: the panes a $TICKER chip can open, and the pure
 * helpers that pick a link group for the note's pane.
 *
 * Linking reuses the workspace link groups (PaneChrome, lib/workspace): the
 * note joins a group and its symbol is broadcast to the panes in that group.
 * Nothing here copies that logic; it only chooses the group and counts the
 * panes that will follow.
 */
import { LINK_GROUP_IDS, type LeafNode, type LinkGroupId, type WorkspaceNode, childrenOf } from "@/lib/workspace";

export interface TickerTarget {
  /** Function code in the registry. */
  code: string;
  label: string;
}

/** Panes a ticker chip offers. Every code is a registered pane. */
export const TICKER_TARGETS: readonly TickerTarget[] = [
  { code: "DES", label: "Description" },
  { code: "FA", label: "Equity research" },
  { code: "AIM", label: "Equity trading" },
  { code: "NI", label: "News" },
  { code: "WATCH", label: "Watchlist" },
  { code: "BMTX", label: "Backtest" },
];

/** Every leaf in the tree, in layout order. */
export function collectLeaves(node: WorkspaceNode): LeafNode[] {
  if (node.kind === "leaf") return [node];
  return childrenOf(node).flatMap((child) => collectLeaves(child));
}

/**
 * The NOTE pane a link action applies to: the focused pane when it is a NOTE,
 * otherwise the first NOTE pane in the layout. Null when no NOTE pane is open.
 */
export function findNoteLeafId(
  tree: WorkspaceNode,
  focusedId: string | null | undefined,
): string | null {
  const leaves = collectLeaves(tree);
  const focused = focusedId ? leaves.find((l) => l.id === focusedId) : undefined;
  if (focused?.code === "NOTE") return focused.id;
  return leaves.find((l) => l.code === "NOTE")?.id ?? null;
}

/**
 * The NOTE leaf a link action applies to. A NOTE pane passes its own leaf id (from
 * PaneLeafContext), so the chip that was clicked always links its own pane. Without a
 * usable own leaf (no workspace around the pane) it falls back to findNoteLeafId.
 */
export function resolveNoteLeafId(
  tree: WorkspaceNode,
  ownLeafId: string | null | undefined,
  focusedId: string | null | undefined,
): string | null {
  if (ownLeafId) {
    const own = collectLeaves(tree).find((l) => l.id === ownLeafId);
    if (own?.code === "NOTE") return own.id;
  }
  return findNoteLeafId(tree, focusedId);
}

/**
 * The group a note joins: its current group when it already has one; otherwise
 * the group the other panes already use (the first one in order); otherwise A.
 */
export function pickLinkGroup(tree: WorkspaceNode, leafId: string): LinkGroupId {
  const leaves = collectLeaves(tree);
  const own = leaves.find((l) => l.id === leafId)?.linkGroup;
  if (own && (LINK_GROUP_IDS as readonly string[]).includes(own)) return own as LinkGroupId;
  for (const group of LINK_GROUP_IDS) {
    if (leaves.some((l) => l.id !== leafId && l.linkGroup === group)) return group;
  }
  return LINK_GROUP_IDS[0];
}

/** Other panes that follow the group's symbol (the note itself is not counted). */
export function countGroupFollowers(
  tree: WorkspaceNode,
  leafId: string,
  group: string,
): number {
  return collectLeaves(tree).filter((l) => l.id !== leafId && l.linkGroup === group).length;
}
