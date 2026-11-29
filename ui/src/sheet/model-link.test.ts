import { beforeEach, describe, expect, it } from "vitest";
import { parseCellPart } from "./address";
import {
  getModelOutput,
  listModelOutputs,
  publishModelOutputs,
  resetModelOutputsForTests,
  subscribeModelOutputs,
} from "./model-outputs";
import { Workbook } from "./workbook";

function put(wb: Workbook, addr: string, input: string | number | null): void {
  const p = parseCellPart(addr);
  if (!p) throw new Error(`bad address ${addr}`);
  wb.setCell("Sheet1", p.row, p.col, input);
}

function valueAt(wb: Workbook, addr: string): unknown {
  const p = parseCellPart(addr);
  if (!p) throw new Error(`bad address ${addr}`);
  const v = wb.getValue("Sheet1", p.row, p.col);
  return typeof v === "object" && v !== null ? v.code : v;
}

beforeEach(() => resetModelOutputsForTests());

describe("model output registry", () => {
  it("stores only finite numbers and keeps the as-of time", () => {
    publishModelOutputs(
      "dcf",
      {
        fair_value_per_share: 41.5,
        equity_value: Number.NaN,
        wacc: null,
        terminal_value_share: 0.6,
      },
      "2026-11-29T09:00:00Z",
    );
    expect(getModelOutput("DCF", "fair_value_per_share")?.value).toBe(41.5);
    expect(getModelOutput("DCF", "fair_value_per_share")?.asOf).toBe(
      "2026-11-29T09:00:00Z",
    );
    expect(getModelOutput("DCF", "equity_value")).toBeUndefined();
    expect(getModelOutput("DCF", "wacc")).toBeUndefined();
    expect(listModelOutputs().map((o) => o.name)).toEqual([
      "fair_value_per_share",
      "terminal_value_share",
    ]);
  });

  it("clears a code's outputs when the pane publishes null, and leaves other codes alone", () => {
    publishModelOutputs("DCF", { fair_value_per_share: 10 }, null);
    publishModelOutputs("WACC", { wacc: 0.09 }, null);
    publishModelOutputs("DCF", null, null);
    expect(getModelOutput("DCF", "fair_value_per_share")).toBeUndefined();
    expect(getModelOutput("WACC", "wacc")?.value).toBe(0.09);
  });

  it("notifies subscribers on change and stops after unsubscribe", () => {
    let calls = 0;
    const off = subscribeModelOutputs(() => {
      calls++;
    });
    publishModelOutputs("WACC", { wacc: 0.1 }, null);
    off();
    publishModelOutputs("WACC", { wacc: 0.11 }, null);
    expect(calls).toBe(1);
  });
});

describe("MODEL() in the sheet", () => {
  it("reads a published output and gives #N/A when nothing was published", () => {
    const wb = new Workbook();
    put(wb, "A1", '=MODEL("DCF","fair_value_per_share")');
    expect(valueAt(wb, "A1")).toBe("#N/A");
    publishModelOutputs("DCF", { fair_value_per_share: 42 }, null);
    wb.refreshModelOutputs();
    expect(valueAt(wb, "A1")).toBe(42);
  });

  it("updates dependent formulas when a pane republishes", () => {
    const wb = new Workbook();
    publishModelOutputs("DCF", { fair_value_per_share: 40 }, null);
    put(wb, "A1", '=MODEL("DCF","fair_value_per_share")');
    put(wb, "B1", "=A1*2");
    expect(valueAt(wb, "B1")).toBe(80);
    publishModelOutputs("DCF", { fair_value_per_share: 55 }, null);
    wb.refreshModelOutputs();
    expect(valueAt(wb, "A1")).toBe(55);
    expect(valueAt(wb, "B1")).toBe(110);
  });

  it("does nothing when no formula uses MODEL", () => {
    const wb = new Workbook();
    put(wb, "A1", 5);
    expect(() => wb.refreshModelOutputs()).not.toThrow();
    expect(valueAt(wb, "A1")).toBe(5);
  });
});
