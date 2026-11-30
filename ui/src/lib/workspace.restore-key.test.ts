import { beforeEach, describe, expect, it } from "vitest";
import {
  leaf,
  loadWorkspace,
  childrenOf,
  paneStateKey,
  sanitizeRestoreKey,
  serializeWorkspace,
  useWorkspace,
  type LeafNode,
} from "./workspace";
import { clearPresets, listPresets, loadPreset, savePreset } from "./presets";
import { buildWorkspaceFile, parseWorkspaceFile } from "./workspace-file";

function leavesOf(node: ReturnType<typeof serializeWorkspace>["tree"]): LeafNode[] {
  if (node.kind === "leaf") return [node];
  return childrenOf(node).flatMap(leavesOf);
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

  it("gives two panes that carry the same key distinct keys on load", () => {
    const shared = "r-abcdef0123456789";
    loadWorkspace({
      tree: {
        kind: "split",
        id: "s",
        direction: "h",
        sizes: [0.5, 0.5],
        children: [
          { kind: "leaf", id: "a", code: "EVTS", restoreKey: shared },
          { kind: "leaf", id: "b", code: "EVTS", restoreKey: shared },
        ],
      },
      focusedId: "a",
      savedAt: new Date().toISOString(),
    });
    const keys = leavesOf(useWorkspace.getState().tree).map((l) => l.restoreKey);
    expect(keys[0]).toBe(shared);
    expect(keys[1]).not.toBe(shared);
    expect(sanitizeRestoreKey(keys[1])).toBe(keys[1]);
  });
});

describe("pane state survives layout switches", () => {
  const STATE_NAME = "type-filter";

  beforeEach(() => {
    clearPresets();
    localStorage.clear();
    useWorkspace.getState().resetTo("HOME");
  });

  it("keeps a pane's saved state through savePreset and loadPreset", async () => {
    useWorkspace.getState().resetTo("EVTS", "AAPL");
    const source = leavesOf(serializeWorkspace().tree)[0];
    const key = source.restoreKey as string;
    localStorage.setItem(paneStateKey(key, STATE_NAME), JSON.stringify("earnings"));

    await savePreset("events");
    useWorkspace.getState().resetTo("HOME");
    expect(await loadPreset("events")).toBe(true);

    const restored = leavesOf(useWorkspace.getState().tree)[0];
    expect(restored.restoreKey).toBe(key);
    expect(restored.id).not.toBe(source.id);
    expect(
      JSON.parse(localStorage.getItem(paneStateKey(restored.restoreKey as string, STATE_NAME)) ?? "null"),
    ).toBe("earnings");
    expect((await listPresets()).map((p) => p.name)).toEqual(["events"]);
  });

  it("keeps a pane's saved state through a workspace file round trip", () => {
    useWorkspace.getState().resetTo("CONX", "MSFT");
    const source = leavesOf(serializeWorkspace().tree)[0];
    const key = source.restoreKey as string;
    localStorage.setItem(paneStateKey(key, STATE_NAME), JSON.stringify("ipo"));

    const text = JSON.stringify(buildWorkspaceFile("Connectors desk", serializeWorkspace()));
    const parsed = parseWorkspaceFile(text);
    if (!parsed.ok) throw new Error(parsed.error);
    loadWorkspace(parsed.layout);

    const restored = leavesOf(useWorkspace.getState().tree)[0];
    expect(restored.restoreKey).toBe(key);
    expect(
      JSON.parse(localStorage.getItem(paneStateKey(restored.restoreKey as string, STATE_NAME)) ?? "null"),
    ).toBe("ipo");
  });

  it("gives a file's pane a fresh key when the file carries none", () => {
    const text = JSON.stringify({
      format: "showme.workspace",
      version: 1,
      name: "Bare",
      exported_at: new Date().toISOString(),
      layout: {
        tree: { kind: "leaf", id: "p", code: "GP" },
        focusedId: "p",
        savedAt: new Date().toISOString(),
      },
    });
    const parsed = parseWorkspaceFile(text);
    if (!parsed.ok) throw new Error(parsed.error);
    loadWorkspace(parsed.layout);
    const restored = leavesOf(useWorkspace.getState().tree)[0];
    expect(sanitizeRestoreKey(restored.restoreKey)).toBe(restored.restoreKey);
  });
});
