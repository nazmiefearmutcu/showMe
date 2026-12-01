/**
 * ECST — Fed H.15 series, seasonal-adjustment label and the WIRP link (macro06).
 *
 * Pins:
 *  - the series picker offers the Fed H.15 rates (FFR = DFF, 5Y, 30Y) and selecting one
 *    sends its FRED id to the backend;
 *  - the chart states the seasonal-adjustment status the backend reports, and the
 *    release line for an H.15 rate;
 *  - the policy-rate series (DFF) links to the WIRP meeting-probability pane; other
 *    series do not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; warnings?: string[]; elapsed_ms?: number };
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };
let lastFnArgs: Record<string, unknown> | undefined;

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: Record<string, unknown>) => {
    lastFnArgs = args;
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error ?? null,
      refetch: vi.fn(),
    };
  },
}));

vi.mock("@/lib/palette-actions", () => ({
  openFunctionTarget: vi.fn(),
}));

import { openFunctionTarget } from "@/lib/palette-actions";
import { ECSTPane } from "./ECST";

function dffPayload() {
  const rows = [
    { date: "2026-11-19", series_id: "DFF", value: 4.33, unit: "%", source_mode: "fred" },
    { date: "2026-11-20", series_id: "DFF", value: 4.33, unit: "%", source_mode: "fred" },
    { date: "2026-11-23", series_id: "DFF", value: 4.08, unit: "%", source_mode: "fred" },
  ];
  return {
    data: {
      series_id: "DFF",
      series_name: "US effective federal funds rate",
      unit: "%",
      frequency: "daily",
      transform: "level",
      status: "ok",
      source_mode: "fred",
      rows,
      history: rows,
      cards: [{ label: "Latest", value: 4.08 }],
      seasonal_adjustment: "not applicable",
      release: "Federal Reserve H.15",
      recessions: { status: "ok", as_of: "2026-10-01", periods: [] },
      comparisons: [],
      observations_total: 3,
    },
    sources: ["fred"],
    elapsed_ms: 12,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  mockFn.state = "ok";
  mockFn.data = dffPayload();
  mockFn.error = null;
  lastFnArgs = undefined;
  vi.mocked(openFunctionTarget).mockClear();
});

afterEach(() => cleanup());

describe("ECST Fed H.15 series", () => {
  it("offers the H.15 policy and Treasury rates and fetches the picked one", () => {
    render(<ECSTPane code="ECST" />);
    expect(screen.getByTitle("SERIES FFR")).toBeTruthy();
    expect(screen.getByTitle("SERIES 5Y")).toBeTruthy();
    expect(screen.getByTitle("SERIES 30Y")).toBeTruthy();

    fireEvent.click(screen.getByTitle("SERIES 30Y"));
    expect((lastFnArgs?.params as Record<string, unknown>).series_id).toBe("DGS30");
  });

  it("labels the chart with the seasonal-adjustment status and the H.15 release", () => {
    render(<ECSTPane code="ECST" />);
    expect(
      screen.getAllByText(/seasonal adjustment: not applicable/).length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText(/release: Federal Reserve H\.15/).length).toBeGreaterThan(0);
  });

  it("reports a seasonally adjusted series as such", () => {
    mockFn.data = {
      data: {
        ...(dffPayload().data as Record<string, unknown>),
        series_id: "CPIAUCSL",
        series_name: "US CPI all urban consumers",
        unit: "index",
        frequency: "monthly",
        seasonal_adjustment: "seasonally adjusted",
        release: null,
      },
      sources: ["fred"],
    };
    render(<ECSTPane code="ECST" />);
    expect(
      screen.getAllByText(/seasonal adjustment: seasonally adjusted/).length,
    ).toBeGreaterThan(0);
  });
});

describe("ECST policy rate links to WIRP", () => {
  it("opens the WIRP meeting-probability pane from the DFF policy rate", () => {
    render(<ECSTPane code="ECST" />);
    fireEvent.click(screen.getByTitle("SERIES FFR"));
    const link = screen.getByTestId("ecst-wirp-link");
    fireEvent.click(link);
    expect(openFunctionTarget).toHaveBeenCalledWith("WIRP");
  });

  it("offers the WIRP link for the 2-year yield, whose level the meeting path drives", () => {
    mockFn.data = {
      data: {
        ...(dffPayload().data as Record<string, unknown>),
        series_id: "DGS2",
        series_name: "US 2Y Treasury yield",
        seasonal_adjustment: "not applicable",
        release: "Federal Reserve H.15",
      },
      sources: ["fred"],
    };
    render(<ECSTPane code="ECST" />);
    fireEvent.click(screen.getByTitle("SERIES 2Y"));
    fireEvent.click(screen.getByTestId("ecst-wirp-link"));
    expect(openFunctionTarget).toHaveBeenCalledWith("WIRP");
  });

  it("does not offer the WIRP link for a non-policy series", () => {
    mockFn.data = {
      data: {
        ...(dffPayload().data as Record<string, unknown>),
        series_id: "DGS10",
        series_name: "US 10Y Treasury yield",
        seasonal_adjustment: "not applicable",
        release: "Federal Reserve H.15",
      },
      sources: ["fred"],
    };
    render(<ECSTPane code="ECST" />);
    const toolbar = screen.getByRole("button", { name: "Export CSV" }).parentElement;
    expect(within(toolbar as HTMLElement).queryByTestId("ecst-wirp-link")).toBeNull();
    expect(screen.queryByTestId("ecst-wirp-link")).toBeNull();
  });
});
