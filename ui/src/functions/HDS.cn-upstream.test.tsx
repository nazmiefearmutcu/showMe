/**
 * HDS pane — CN/HK codes and upstream errors (ASIA wave-4 finish).
 *
 * The backend normalises a bare CN code to its Yahoo ticker and skips the US-only
 * SEC 13F lookup for it. When the holder feed is down the pane names the reason
 * and the source the backend reports, rather than an empty table with no cause.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { HDSPane } from "./HDS";

interface MockFnState {
  state: "ok" | "error";
  data: { data?: unknown; sources?: string[] } | undefined;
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

afterEach(() => {
  cleanup();
});

describe("HDS — CN/HK codes and upstream errors", () => {
  it("renders live CN holder rows with their Yahoo-style ticker and the live pill", () => {
    mockFn.state = "ok";
    mockFn.error = null;
    mockFn.data = {
      sources: ["yfinance"],
      data: {
        status: "ok",
        symbol: "600519.SS",
        rows: [
          {
            symbol: "600519.SS",
            holder: "Shanghai Moutai Holding",
            holder_type: "institutional",
            shares: 680_000_000,
            pct_outstanding: 0.54,
            quarter: "latest disclosed",
            source_mode: "yfinance_holders",
          },
        ],
      },
    };
    render(<HDSPane code="HDS" symbol="600519" />);
    expect(screen.getAllByText("Shanghai Moutai Holding").length).toBeGreaterThan(0);
    expect(screen.queryByRole("status", { name: "Reference data notice" })).toBeNull();
    expect(screen.getAllByText("yfinance").length).toBeGreaterThan(0);
  });

  it("names the upstream reason for a CN code when the holder feed is unavailable", () => {
    mockFn.state = "ok";
    mockFn.error = null;
    mockFn.data = {
      sources: ["yfinance"],
      data: {
        status: "provider_unavailable",
        symbol: "600519.SS",
        rows: [],
        reason: "The holder feed for 600519.SS is unreachable right now",
      },
    };
    render(<HDSPane code="HDS" symbol="600519" />);
    expect(
      screen.getAllByText("The holder feed for 600519.SS is unreachable right now").length,
    ).toBeGreaterThan(0);
  });

  it("shows the transport error when the request itself fails", () => {
    mockFn.state = "error";
    mockFn.error = new Error("The backend did not answer");
    mockFn.data = undefined;
    render(<HDSPane code="HDS" symbol="600519" />);
    expect(screen.getAllByText(/did not answer/).length).toBeGreaterThan(0);
  });
});
