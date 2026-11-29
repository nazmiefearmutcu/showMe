/**
 * GC3D pane — honesty cases after the template removal.
 *
 * The backend no longer serves a reference template. An unavailable FRED
 * response must name the reason and show no values; a live payload reports the
 * look-back it actually fetched.
 *
 * Kept in its own file so the base GC3D.test.tsx stays focused on the pane.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { GC3DPane } from "./GC3D";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: {
    data?: unknown;
    sources?: string[];
    elapsed_ms?: number;
    warnings?: string[];
  };
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };

function setMockFn(next: MockFnState) {
  mockFn.state = next.state;
  mockFn.data = next.data;
  mockFn.error = next.error ?? null;
}

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error,
    refetch: vi.fn(),
  }),
}));

const DATES = ["2026-07-24", "2026-08-08", "2026-09-07"];
const TENORS = ["2Y", "10Y"];
const SURFACE = DATES.flatMap((date) =>
  TENORS.map((tenor) => ({
    date,
    tenor,
    tenor_years: tenor === "2Y" ? 2 : 10,
    value: tenor === "2Y" ? 4.6 : 4.45,
  })),
);

afterEach(() => {
  cleanup();
});

describe("GC3D pane — honesty without a template", () => {
  it("shows the backend reason for an unavailable FRED response, with no values", () => {
    const reason = "FRED returned no usable observations for nominal over the last 90 days.";
    setMockFn({
      state: "ok",
      data: {
        data: {
          status: "provider_unavailable",
          reason,
          surface: [],
          rows: [],
          tenors: [],
          dates: [],
          summary: { source_mode: "unavailable", dates: 0, tenors: 0, points: 0 },
        },
        sources: [],
        warnings: [reason],
      },
    });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(screen.queryByText(/template/i)).toBeNull();
    expect(screen.queryByTestId("gc3d-surface")).toBeNull();
  });

  it("reports the look-back that was actually fetched in the metrics caption", () => {
    setMockFn({
      state: "ok",
      data: {
        data: {
          surface: SURFACE,
          rows: SURFACE,
          tenors: TENORS,
          dates: DATES,
          dataset: "nominal",
          summary: { source_mode: "fred", dataset: "nominal", dates: 3, tenors: 2, points: 6, days: 90, as_of: "2026-09-07" },
        },
        sources: ["fred"],
      },
    });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(screen.getByText("LOOK-BACK 90D")).toBeInTheDocument();
    expect(screen.getByText("6 / 6")).toBeInTheDocument();
  });
});
