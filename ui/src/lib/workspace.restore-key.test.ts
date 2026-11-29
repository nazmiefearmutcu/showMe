import { describe, expect, it } from "vitest";
import {
  leaf,
  loadWorkspace,
  paneStateKey,
  sanitizeRestoreKey,
  serializeWorkspace,
  useWorkspace,
  type LeafNode,
} from "./workspace";

function leavesOf(node: ReturnType<typeof serializeWorkspace>["tree"]): LeafNode[] {
  if (node.kind === "leaf") return [node];
  return node.children.flatMap(leavesOf);
}

describe("per-pane restore key", () => {
  it("gives every new pane its own well-formed key", () => {
    const a = leaf("BRIEF");
    const b = leaf("BRIEF");
    expect(sanitizeRestoreKey(a.restoreKey)).toBe(a.restoreKey);
    expect(a.restoreKey).not.toBe(b.restoreKey);
  });

  it("keeps the key when a layout is loaded, although the pane id changes", () => {
    const before = serializeWorkspace();
    const sourceLeaf = leavesOf(before.tree)[0];
    const key = sourceLeaf.restoreKey;
    loadWorkspace({
      tree: { ...sourceLeaf, restoreKey: key },
      focusedId: sourceLeaf.id,
      savedAt: new Date().toISOString(),
    });
    const after = leavesOf(useWorkspace.getState().tree)[0];
    expect(after.restoreKey).toBe(key);
    expect(after.id).not.toBe(sourceLeaf.id);
  });

  it("gives a fresh key when a loaded pane has a malformed one", () => {
    loadWorkspace({
      tree: { kind: "leaf", id: "x", code: "GP", restoreKey: "bad key!" } as LeafNode,
      focusedId: "x",
      savedAt: new Date().toISOString(),
    });
    const restored = leavesOf(useWorkspace.getState().tree)[0];
    expect(sanitizeRestoreKey(restored.restoreKey)).toBe(restored.restoreKey);
    expect(restored.restoreKey).not.toBe("bad key!");
  });

  it("namespaces pane state by restore key", () => {
    expect(paneStateKey("r-abcdef0123456789", "brief.section")).toBe(
      "showme.pane.r-abcdef0123456789.brief.section",
    );
    expect(sanitizeRestoreKey("../etc")).toBeUndefined();
  });
});
