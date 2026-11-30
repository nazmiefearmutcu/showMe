/**
 * GEX currency labels: every gamma, GEX and wall figure is in the underlying's declared unit
 * (payload `currency`). A declared non-USD unit is shown in that unit; an undeclared one is a
 * plain number, never assumed to be dollars.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { GEXPane } from "./GEX";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: Record<string, unknown> | undefined;
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error,
    refetch: vi.fn(),
  }),
}));

const rows = [
  { strike: 580, gex: -8.0e8, value: -8.0e8, cumulative_gex: -8.0e8 },
  { strike: 590, gex: -2.0e8, value: -2.0e8, cumulative_gex: -1.0e9 },
  { strike: 600, gex: 1.5e8, value: 1.5e8, cumulative_gex: -8.5e8 },
  { strike: 610, gex: 4.5e8, value: 4.5e8, cumulative_gex: -4.0e8 },
  { strike: 620, gex: 2.4e8, value: 2.4e8, cumulative_gex: -1.6e8 },
];

const summary = {
  net_gex: -1.9e8,
  call_gex_total: -2.5e8,
  put_gex_total: 6.0e7,
  gamma_flip: 600,
  call_wall: 610,
  put_wall: 580,
  n_strikes: 5,
  source_mode: "live_chain",
  synthetic: false,
  degraded: false,
};

function render4(currency: string | null | undefined) {
  const body: Record<string, unknown> = {
    status: "ok",
    symbol: "ASML",
    spot: 610,
    expiries: ["2026-07-17"],
    rows,
    curve: rows,
    summary,
    call_wall: { strike: 610, gex: 4.5e8 },
    put_wall: { strike: 580, gex: -8.0e8 },
  };
  if (currency !== undefined) body.currency = currency;
  mockFn.state = "ok";
  mockFn.data = { data: body, sources: ["yfinance_options"], elapsed_ms: 1 };
  mockFn.error = null;
  return render(<GEXPane code="GEX" symbol="ASML" />);
}

afterEach(() => {
  cleanup();
  mockFn.state = "idle";
  mockFn.data = undefined;
});

describe("GEX currency labels", () => {
  it("shows a declared non-USD underlying in its own currency, never as dollars", () => {
    const { container } = render4("EUR");
    const text = container.textContent ?? "";
    expect(text).toContain("-€190M");
    expect(text).not.toContain("$");
  });

  it("shows a declared USD underlying with the dollar symbol", () => {
    const { container } = render4("USD");
    expect(container.textContent ?? "").toContain("-$190M");
  });

  it("shows an undeclared unit as a plain number with no symbol", () => {
    const { container } = render4(null);
    const text = container.textContent ?? "";
    expect(text).toContain("-190M");
    expect(text).not.toContain("$");
    expect(text).not.toContain("€");
  });
});
