import { beforeEach, describe, expect, it, vi } from "vitest";

const refresh = vi.hoisted(() => ({
  refreshAllPanes: vi.fn(() => ({ refreshed: 0, skipped: 0 })),
}));
vi.mock("./refresh-all", () => refresh);

import { listPaletteActions } from "./palette-actions";

beforeEach(() => refresh.refreshAllPanes.mockClear());

describe("palette: Refresh all panes", () => {
  it("is listed in the workspace group and runs the global refresh", () => {
    const action = listPaletteActions().find((a) => a.id === "workspace.refresh-all");
    expect(action).toBeDefined();
    expect(action?.name).toBe("Refresh all panes");
    expect(action?.group).toBe("workspace");
    action?.run();
    expect(refresh.refreshAllPanes).toHaveBeenCalledTimes(1);
  });
});
