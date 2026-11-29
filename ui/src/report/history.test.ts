import { describe, expect, it } from "vitest";
import {
  canRedo,
  canUndo,
  commit,
  createHistory,
  HISTORY_LIMIT,
  redo,
  reset,
  undo,
} from "./history";

describe("undo and redo history", () => {
  it("starts with nothing to undo or redo", () => {
    const h = createHistory("a");
    expect(canUndo(h)).toBe(false);
    expect(canRedo(h)).toBe(false);
    expect(undo(h)).toBe(h);
    expect(redo(h)).toBe(h);
  });

  it("undoes and redoes committed edits in order", () => {
    let h = createHistory("a");
    h = commit(h, "b");
    h = commit(h, "c");
    expect(h.present).toBe("c");
    h = undo(h);
    expect(h.present).toBe("b");
    h = undo(h);
    expect(h.present).toBe("a");
    expect(canUndo(h)).toBe(false);
    h = redo(h);
    expect(h.present).toBe("b");
    h = redo(h);
    expect(h.present).toBe("c");
    expect(canRedo(h)).toBe(false);
  });

  it("a new edit after an undo clears the redo branch", () => {
    let h = createHistory("a");
    h = commit(h, "b");
    h = undo(h);
    h = commit(h, "x");
    expect(canRedo(h)).toBe(false);
    expect(h.present).toBe("x");
  });

  it("ignores a commit that does not change the reference", () => {
    const value = { n: 1 };
    const h = createHistory(value);
    expect(commit(h, value)).toBe(h);
  });

  it("coalesces repeated edits with the same key into one undo step", () => {
    let h = createHistory("");
    h = commit(h, "h", "title");
    h = commit(h, "he", "title");
    h = commit(h, "hel", "title");
    expect(h.past).toEqual([""]);
    expect(h.present).toBe("hel");
    h = undo(h);
    expect(h.present).toBe("");
  });

  it("a different key starts a new undo step", () => {
    let h = createHistory("");
    h = commit(h, "a", "title");
    h = commit(h, "a1", "body");
    expect(h.past).toEqual(["", "a"]);
  });

  it("bounds the past to the limit, dropping the oldest snapshots", () => {
    let h = createHistory(0, 3);
    for (let i = 1; i <= 10; i++) h = commit(h, i);
    expect(h.past).toEqual([7, 8, 9]);
    expect(h.present).toBe(10);
  });

  it("keeps the default limit of 200 steps", () => {
    let h = createHistory(0);
    for (let i = 1; i <= HISTORY_LIMIT + 50; i++) h = commit(h, i);
    expect(h.past).toHaveLength(HISTORY_LIMIT);
    expect(h.past[0]).toBe(50);
  });

  it("reset starts a fresh history with no steps", () => {
    let h = createHistory("a");
    h = commit(h, "b");
    const fresh = reset("z");
    expect(fresh.present).toBe("z");
    expect(canUndo(fresh)).toBe(false);
    expect(h.past).toEqual(["a"]);
  });
});
