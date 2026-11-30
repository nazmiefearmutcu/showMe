import { describe, expect, it } from "vitest";
import { canCloseFocusedPane, gridNode, gridTile, leaf, split } from "@/lib/workspace";

describe("canCloseFocusedPane", () => {
  it("is false for a lone leaf", () => {
    expect(canCloseFocusedPane(leaf("HOME"))).toBe(false);
  });

  it("is false for a single-tile grid (the only pane on screen)", () => {
    const tile = gridTile("HOME", { x: 0, y: 0, w: 12, h: 8 });
    expect(canCloseFocusedPane(gridNode([tile]))).toBe(false);
  });

  it("is true for a two-tile grid", () => {
    const a = gridTile("HOME", { x: 0, y: 0, w: 6, h: 8 });
    const b = gridTile("TOP", { x: 6, y: 0, w: 6, h: 8 });
    expect(canCloseFocusedPane(gridNode([a, b]))).toBe(true);
  });

  it("is true for a split with two leaves", () => {
    expect(canCloseFocusedPane(split("h", [leaf("HOME"), leaf("TOP")]))).toBe(true);
  });
});
