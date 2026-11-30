import { describe, expect, it, vi } from "vitest";
import {
  payloadFromEnvelope,
  runFunctionNode,
  typedFunctionParams,
  type ExecContext,
} from "./executors";
import type { NodeDef, NodeInstance } from "./types";

describe("payloadFromEnvelope", () => {
  it("returns the data of an ok envelope", () => {
    expect(payloadFromEnvelope({ status: "ok", data: [{ a: 1 }] })).toEqual([{ a: 1 }]);
  });

  it("returns null (a gap) for an envelope without data, never zero", () => {
    expect(payloadFromEnvelope({ status: "empty", data: null })).toBeNull();
    expect(payloadFromEnvelope({ status: "ok" })).toBeNull();
  });

  it("throws with the reason when the provider is unavailable", () => {
    expect(() =>
      payloadFromEnvelope({
        status: "provider_unavailable",
        reason: "no price history",
        data: null,
      }),
    ).toThrow("provider_unavailable: no price history");
  });

  it("throws for input and calculation errors even when data is present", () => {
    expect(() =>
      payloadFromEnvelope({ status: "input_error", reason: "symbol required", data: {} }),
    ).toThrow("input_error: symbol required");
    expect(() => payloadFromEnvelope({ status: "calc_error", data: null })).toThrow(
      "calc_error: calc error",
    );
  });

  it("passes a bare non-envelope value through unchanged", () => {
    expect(payloadFromEnvelope(42)).toBe(42);
    expect(payloadFromEnvelope(undefined)).toBeNull();
  });
});

const typedDef: NodeDef = {
  kind: "fn:BETA",
  label: "Beta",
  group: "equities",
  description: "",
  inputs: [],
  outputs: [{ id: "result", label: "result", type: "table", required: true }],
  params: [
    { key: "symbol", label: "Symbol", type: "text", required: true },
    { key: "window", label: "Window", type: "select", options: ["1Y"] },
    { key: "bars", label: "Bars", type: "number" },
  ],
  freeParams: false,
  moneyMoving: false,
  functionCode: "BETA",
};

function ctxWith(runFunction: ExecContext["runFunction"]): ExecContext {
  return {
    mode: "paper",
    nodeId: "n1",
    now: () => "2026-01-01T00:00:00Z",
    runFunction,
    placeOrder: null,
    notify: null,
    orders: [],
    notifications: [],
  };
}

describe("typedFunctionParams", () => {
  it("drops unset optional inputs so the function applies its own default", () => {
    expect(
      typedFunctionParams(typedDef, { symbol: "AAPL", window: "", bars: null }),
    ).toEqual({ symbol: "AAPL" });
  });

  it("leaves out a required input the manifest defaults so the function applies it", () => {
    const withDefault: NodeDef = {
      ...typedDef,
      params: [
        { key: "symbol", label: "Symbol", type: "text", required: true, defaultValue: "SPY" },
      ],
    };
    expect(typedFunctionParams(withDefault, {})).toEqual({});
  });

  it("names every missing required input", () => {
    expect(() => typedFunctionParams(typedDef, { symbol: "" })).toThrow(
      "Missing required input: Symbol",
    );
  });
});

describe("runFunctionNode for manifest-backed nodes", () => {
  it("sends only the typed params and never calls the function without a required input", async () => {
    const run = vi.fn(async () => ({ rows: [] }));
    const node: NodeInstance = {
      id: "n1",
      kind: "fn:BETA",
      x: 0,
      y: 0,
      params: { symbol: "MSFT", window: "1Y", bars: null },
      continueOnFail: false,
      disabled: false,
    };
    const out = await runFunctionNode(typedDef, node, {}, ctxWith(run));
    expect(run).toHaveBeenCalledWith("BETA", { symbol: "MSFT", window: "1Y" });
    expect(out).toEqual({ outputs: { result: { rows: [] } } });

    const missing = { ...node, params: {} };
    await expect(runFunctionNode(typedDef, missing, {}, ctxWith(run))).rejects.toThrow(
      "Missing required input: Symbol",
    );
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("keeps the JSON params untouched for a function without a manifest", async () => {
    const run = vi.fn(async () => 1);
    const freeDef: NodeDef = { ...typedDef, freeParams: true, params: [] };
    const node: NodeInstance = {
      id: "n1",
      kind: "fn:BETA",
      x: 0,
      y: 0,
      params: { anything: null },
      continueOnFail: false,
      disabled: false,
    };
    await runFunctionNode(freeDef, node, {}, ctxWith(run));
    expect(run).toHaveBeenCalledWith("BETA", { anything: null });
  });
});
