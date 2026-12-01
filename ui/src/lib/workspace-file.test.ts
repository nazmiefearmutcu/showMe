import { describe, expect, it } from "vitest";
import type { SerializedWorkspace } from "./workspace";
import {
  buildWorkspaceFile,
  parseWorkspaceFile,
  workspaceFileName,
} from "./workspace-file";

/* A real pane is a leaf with kind "leaf" (the old fixture lacked it and only
   passed because nothing checked the tree). */
const TREE: SerializedWorkspace["tree"] = {
  kind: "leaf",
  id: "p1",
  code: "GP",
};
const LAYOUT: SerializedWorkspace = {
  tree: TREE,
  focusedId: "p1",
  savedAt: "2026-11-01T00:00:00.000Z",
};

describe("workspace file", () => {
  it("round-trips a layout", () => {
    const text = JSON.stringify(
      buildWorkspaceFile("  Morning desk ", LAYOUT, new Date("2026-11-29T00:00:00Z")),
    );
    const result = parseWorkspaceFile(text);
    expect(result).toEqual({ ok: true, name: "Morning desk", layout: LAYOUT });
  });

  it("builds a slug file name and a fallback for blank names", () => {
    expect(workspaceFileName("Morning Desk!")).toBe("morning-desk.showme-workspace.json");
    expect(workspaceFileName("   ")).toBe("layout.showme-workspace.json");
    expect(buildWorkspaceFile("  ", LAYOUT).name).toBe("Layout");
  });

  it("rejects files of another kind, other versions, and broken layouts", () => {
    expect(parseWorkspaceFile("nope").ok).toBe(false);
    expect(parseWorkspaceFile(JSON.stringify({ format: "showme.connections" })).ok).toBe(
      false,
    );
    expect(
      parseWorkspaceFile(
        JSON.stringify({ format: "showme.workspace", version: 2, layout: LAYOUT }),
      ),
    ).toMatchObject({ ok: false });
    expect(
      parseWorkspaceFile(
        JSON.stringify({
          format: "showme.workspace",
          version: 1,
          layout: { focusedId: "x" },
        }),
      ),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/no usable layout/) });
  });

  it("refuses a pane tree that the workspace cannot load", () => {
    const bad = (tree: unknown) =>
      parseWorkspaceFile(
        JSON.stringify({
          format: "showme.workspace",
          version: 1,
          name: "x",
          layout: { tree, focusedId: "p1" },
        }),
      );
    expect(bad({ kind: "leaf", id: "p1", code: "<script>" })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/Pane code/),
    });
    expect(bad({ kind: "leaf", id: "p1", code: "GP", symbol: "a b" })).toMatchObject({ ok: false });
    expect(bad({ kind: "split", id: "s", direction: "x", children: [], sizes: [] })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/direction/),
    });
    expect(
      bad({ kind: "split", id: "s", direction: "h", children: [TREE], sizes: [1, 2] }),
    ).toMatchObject({ ok: false, error: expect.stringMatching(/sizes/) });
    expect(bad({ type: "leaf", id: "p1", code: "GP" })).toMatchObject({ ok: false });
  });

  it("bounds the nesting depth", () => {
    let deep: unknown = { kind: "leaf", id: "d", code: "GP" };
    for (let i = 0; i < 14; i += 1) {
      deep = { kind: "split", id: `s${i}`, direction: "v", children: [deep], sizes: [1] };
    }
    const result = parseWorkspaceFile(
      JSON.stringify({ format: "showme.workspace", version: 1, layout: { tree: deep, focusedId: "d" } }),
    );
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/too deeply/) });
  });

  it("drops unknown fields and keeps a well-formed restore key", () => {
    const restoreKey = "r-abcdef0123456789";
    const result = parseWorkspaceFile(
      JSON.stringify({
        format: "showme.workspace",
        version: 1,
        name: "Desk",
        layout: {
          tree: { kind: "leaf", id: "p1", code: "gp", restoreKey, evil: "x", linkGroup: "Z" },
          focusedId: "p1",
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const tree = result.layout.tree as unknown as Record<string, unknown>;
    expect(tree.code).toBe("GP");
    expect(tree.restoreKey).toBe(restoreKey);
    expect(tree).not.toHaveProperty("evil");
    expect(tree).not.toHaveProperty("linkGroup");
  });
});
