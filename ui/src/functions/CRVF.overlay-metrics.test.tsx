/**
 * CRVF overlay: the displayed curve surface carries the shared metrics strip. Cells are
 * counted over finite yields only; a tenor a curve does not cover is a gap and is excluded.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { CRVFPane } from "./CRVF";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; elapsed_ms?: number; warnings?: string[] };
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error ?? null,
    refetch: vi.fn(),
  }),
}));

beforeEach(() => {
  mockFn.state = "ok";
  mockFn.data = {
    data: {
      status: "ok",
      rows: [
        { tenor: "2Y", tenor_years: 2, yield: 4.1, as_of: "2026-11-27" },
        { tenor: "10Y", tenor_years: 10, yield: 4.5, as_of: "2026-11-27" },
      ],
      summary: { source_mode: "fred", as_of: "2026-11-27" },
    },
    sources: ["fred"],
  };
});

afterEach(() => {
  cleanup();
});

describe("CRVF overlay metrics strip", () => {
  it("shows the strip over the drawn curve surface with the gap count", () => {
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    const strip = screen.getByTestId("surface-metrics-strip");
    expect(strip).toHaveTextContent("2 / 2");
    expect(strip).toHaveTextContent("0 GAPS EXCLUDED");
    expect(strip).toHaveTextContent(/MEAN 4\.300/);
  });
});
