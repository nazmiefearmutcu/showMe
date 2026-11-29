import { describe, expect, it } from "vitest";
import { SheetHistory } from "./history";
import { Workbook } from "./workbook";

function setup(): { wb: Workbook; h: SheetHistory } {
  const wb = new Workbook();
  return { wb, h: new SheetHistory(wb) };
}

describe("SheetHistory", () => {
  it("undoes and redoes a labelled edit", () => {
    const { wb, h } = setup();
    h.run("Edit A1", (w) => w.setCell("Sheet1", 0, 0, 5));
    expect(h.undoLabel).toBe("Edit A1");
    expect(h.undo()).toBe("Edit A1");
    expect(wb.getValue("Sheet1", 0, 0)).toBeNull();
    expect(h.redoLabel).toBe("Edit A1");
    expect(h.redo()).toBe("Edit A1");
    expect(wb.getValue("Sheet1", 0, 0)).toBe(5);
  });

  it("walks back through several edits in order", () => {
    const { wb, h } = setup();
    h.run("first", (w) => w.setCell("Sheet1", 0, 0, 1));
    h.run("second", (w) => w.setCell("Sheet1", 0, 0, 2));
    expect(h.undo()).toBe("second");
    expect(wb.getValue("Sheet1", 0, 0)).toBe(1);
    expect(h.undo()).toBe("first");
    expect(wb.getValue("Sheet1", 0, 0)).toBeNull();
    expect(h.canUndo).toBe(false);
  });

  it("discards redo history when a new edit is made", () => {
    const { h } = setup();
    h.run("a", (w) => w.setCell("Sheet1", 0, 0, 1));
    h.undo();
    expect(h.canRedo).toBe(true);
    h.run("b", (w) => w.setCell("Sheet1", 0, 0, 2));
    expect(h.canRedo).toBe(false);
  });

  it("leaves the workbook and stacks untouched when a mutation throws", () => {
    const { wb, h } = setup();
    h.run("keep", (w) => w.setCell("Sheet1", 0, 0, 1));
    expect(() =>
      h.run("bad", (w) => {
        w.setCell("Sheet1", 1, 1, 9);
        w.setCell("Sheet1", 2, 2, "=1+");
      }),
    ).toThrow();
    expect(wb.getValue("Sheet1", 1, 1)).toBeNull();
    expect(h.undoLabel).toBe("keep");
  });

  it("returns undefined when there is nothing to undo or redo", () => {
    const { h } = setup();
    expect(h.undo()).toBeUndefined();
    expect(h.redo()).toBeUndefined();
  });

  it("caps the undo depth", () => {
    const wb = new Workbook();
    const h = new SheetHistory(wb, 2);
    h.run("1", (w) => w.setCell("Sheet1", 0, 0, 1));
    h.run("2", (w) => w.setCell("Sheet1", 0, 0, 2));
    h.run("3", (w) => w.setCell("Sheet1", 0, 0, 3));
    expect(h.undo()).toBe("3");
    expect(h.undo()).toBe("2");
    expect(h.undo()).toBeUndefined();
  });

  it("undoes structural changes too", () => {
    const { wb, h } = setup();
    wb.setCell("Sheet1", 0, 0, 4);
    h.run("Insert row", (w) => w.insertRows("Sheet1", 0, 1));
    expect(wb.getValue("Sheet1", 1, 0)).toBe(4);
    h.undo();
    expect(wb.getValue("Sheet1", 0, 0)).toBe(4);
  });

  it("clear empties both stacks", () => {
    const { h } = setup();
    h.run("a", (w) => w.setCell("Sheet1", 0, 0, 1));
    h.clear();
    expect(h.canUndo).toBe(false);
  });
});
