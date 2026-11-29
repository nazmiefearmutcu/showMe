import { describe, expect, it } from "vitest";
import type { SerializedWorkspace } from "./workspace";
import {
  buildWorkspaceFile,
  parseWorkspaceFile,
  workspaceFileName,
} from "./workspace-file";

const TREE = {
  type: "leaf",
  id: "p1",
  code: "GP",
} as unknown as SerializedWorkspace["tree"];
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
});
