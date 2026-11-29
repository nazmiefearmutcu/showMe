/**
 * FA pane — CN/HK codes and upstream errors (ASIA wave-4 finish).
 *
 * The backend turns a bare CN code (600519) into the Yahoo ticker (600519.SS)
 * before it asks the yfinance adapter. The pane shows the statement that comes
 * back, and when the provider is down it names the reason and the source the
 * backend reports, not an empty statement table.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { FAPane } from "./FA";

interface MockFnState {
  state: "ok" | "error";
  data: { data?: unknown } | undefined;
  error: Error | null;
}

const mockFn: MockFnState = { state: "ok", data: undefined, error: null };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/shell/SymbolBar", () => ({
  SymbolBar: () => null,
}));

vi.mock("./function-control-state", () => ({
  usePersistentOption: () => ["income", vi.fn()],
}));

function envelope(fields: Record<string, unknown>): {
  data: { data?: unknown } | undefined;
} {
  return fields as unknown as { data: { data?: unknown } | undefined };
}

function cnPayload(extra: Record<string, unknown> = {}) {
  return {
    data: {
      status: "ok",
      symbol: "600519.SS",
      currency: "CNY",
      income_statement: [],
      balance_sheet: [],
      cash_flow: [],
      ratios: { net_margin: 0.5 },
      last_updated: "2026-11-29T00:00:00Z",
      ...extra,
    },
    sources: ["yfinance"],
  };
}

afterEach(() => {
  cleanup();
});

describe("FA — CN/HK codes and upstream errors", () => {
  it("shows the CN statement with the Yahoo-style ticker's source in the footer", () => {
    mockFn.state = "ok";
    mockFn.error = null;
    mockFn.data = cnPayload() as unknown as MockFnState["data"];
    render(<FAPane code="FA" symbol="600519" />);
    expect(screen.getByTestId("function-source")).toHaveTextContent("yfinance");
    expect(screen.getByTestId("function-status")).toHaveTextContent("ok");
  });

  it("does not show SEC filing dates for a CN listing (SEC covers US filers only)", () => {
    mockFn.state = "ok";
    mockFn.error = null;
    mockFn.data = cnPayload({
      period_end: "2026-09-30",
      filing_date: null,
    }) as unknown as MockFnState["data"];
    render(<FAPane code="FA" symbol="600519" />);
    expect(screen.getByText("period end · 2026-09-30")).toBeInTheDocument();
    expect(screen.queryByText(/^filing · /)).toBeNull();
  });

  it("names the upstream reason and source when the provider is unavailable instead of an empty statement", () => {
    mockFn.state = "ok";
    mockFn.error = null;
    mockFn.data = envelope({
      status: "provider_unavailable",
      reason: "yfinance could not return statements for 600519.SS right now",
      sources: ["yfinance"],
      elapsed_ms: 12,
    });
    render(<FAPane code="FA" symbol="600519" />);
    expect(
      screen.getAllByText("yfinance could not return statements for 600519.SS right now"),
    ).not.toHaveLength(0);
    expect(screen.getByTestId("function-status")).toHaveTextContent("provider_unavailable");
  });

  it("shows the transport error message when the request itself fails", () => {
    mockFn.state = "error";
    mockFn.error = new Error("The backend did not answer");
    mockFn.data = undefined;
    render(<FAPane code="FA" symbol="600519" />);
    expect(screen.getAllByText(/did not answer/).length).toBeGreaterThan(0);
  });
});
