/**
 * ECST pane — source-mode honesty + series-switch tests (F4 macro lane).
 *
 * Pins:
 *  - the green "live" pill only appears for real providers (fred/worldbank);
 *    the labelled `macro_series_baseline` fallback renders as "reference";
 *  - the empty state renders honestly;
 *  - the SERIES segmented control drives the fetch params.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ECSTPane } from "./ECST";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; warnings?: string[]; elapsed_ms?: number } | undefined;
  error?: Error | null;
  refetch: ReturnType<typeof vi.fn>;
}

const mockFn: MockFnState = {
  state: "idle",
  data: undefined,
  error: null,
  refetch: vi.fn(),
};

function setMockFn(next: Partial<MockFnState>) {
  mockFn.state = next.state ?? "idle";
  mockFn.data = next.data;
  mockFn.error = next.error ?? null;
  if (next.refetch) mockFn.refetch = next.refetch;
}

let lastFnArgs: Record<string, unknown> | undefined;

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: Record<string, unknown>) => {
    lastFnArgs = args;
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error,
      refetch: mockFn.refetch,
    };
  },
}));

/* ── fixtures ──────────────────────────────────────────────────────── */

function seriesPayload(sourceMode: string) {
  return {
    data: {
      data: {
        series_id: "CPIAUCSL",
        series_name: "US CPI all urban consumers",
        unit: "index",
        frequency: "monthly",
        source_mode: sourceMode,
        rows: [
          { date: "2026-04-01", value: 310.1, unit: "index", frequency: "monthly", source_mode: sourceMode },
          { date: "2026-05-01", value: 311.4, unit: "index", frequency: "monthly", source_mode: sourceMode },
        ],
        cards: [{ label: "Latest", value: 311.4 }],
        methodology: "…",
        field_dictionary: {},
      },
    },
    sources: sourceMode === "macro_series_baseline" ? ["macro_series_baseline"] : ["fred"],
    warnings: sourceMode === "macro_series_baseline" ? ["fred unavailable"] : [],
    elapsed_ms: 9,
  };
}

/** Compare overlay fixture: paired rows + the top-level compare metadata. */
function comparePayload(compareSourceMode = "fred") {
  const base = seriesPayload("fred");
  return {
    ...base,
    data: {
      ...base.data,
      data: {
        ...(base.data.data as Record<string, unknown>),
        compare_series_id: "GDPC1",
        compare_series_name: "US real GDP",
        compare_source_mode: compareSourceMode,
        rows: [
          { date: "2026-04-01", value: 310.1, compare_value: 23000.0, source_mode: "fred" },
          { date: "2026-05-01", value: 311.4, compare_value: 23150.0, source_mode: "fred" },
          { date: "2026-06-01", value: 312.2, compare_value: 23220.0, source_mode: "fred" },
        ],
      },
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  lastFnArgs = undefined;
  setMockFn({ state: "idle", data: undefined, refetch: vi.fn() });
});
afterEach(() => {
  cleanup();
});

describe("ECST pane — source-mode honesty", () => {
  it("labels the macro_series_baseline fallback as reference, never live", () => {
    setMockFn({ state: "ok", ...seriesPayload("macro_series_baseline") });
    render(<ECSTPane code="ECST" />);
    const pill = screen.getByTestId("ecst-mode-pill");
    expect(pill.textContent).toContain("reference");
    expect(pill.textContent).not.toContain("live");
    expect(screen.getAllByText("macro_series_baseline").length).toBeGreaterThan(0);
  });

  it("labels a fred payload live", () => {
    setMockFn({ state: "ok", ...seriesPayload("fred") });
    render(<ECSTPane code="ECST" />);
    expect(screen.getByTestId("ecst-mode-pill").textContent).toContain("live");
  });

  it("labels a worldbank payload live", () => {
    const payload = seriesPayload("worldbank");
    setMockFn({ state: "ok", ...payload });
    render(<ECSTPane code="ECST" />);
    expect(screen.getByTestId("ecst-mode-pill").textContent).toContain("live");
  });

  it("renders the empty state when a series returns no rows", () => {
    const payload = seriesPayload("fred");
    (payload.data.data as Record<string, unknown>).rows = [];
    (payload.data.data as Record<string, unknown>).history = [];
    setMockFn({ state: "ok", ...payload });
    render(<ECSTPane code="ECST" />);
    expect(screen.getByText(/No observations/i)).toBeInTheDocument();
  });

  it("shows an explicit unavailable state with the backend reason, never a reference series", () => {
    const payload = seriesPayload("provider_unavailable");
    const inner = payload.data.data as Record<string, unknown>;
    inner.rows = [];
    inner.history = [];
    inner.cards = [{ label: "Latest", value: null }];
    inner.status = "provider_unavailable";
    inner.reason = "keyless FRED CSV unavailable for 'ZZTESTID'";
    setMockFn({ state: "ok", ...payload });
    render(<ECSTPane code="ECST" />);
    const pill = screen.getByTestId("ecst-mode-pill");
    expect(pill.textContent).toContain("unavailable");
    expect(pill.textContent).not.toContain("live");
    expect(pill.textContent).not.toContain("reference");
    expect(screen.getByText("Series unavailable")).toBeInTheDocument();
    expect(screen.getByText(/keyless FRED CSV unavailable for 'ZZTESTID'/)).toBeInTheDocument();
  });
});

describe("ECST pane — series control", () => {
  it("switches the fetched series_id", () => {
    setMockFn({ state: "ok", ...seriesPayload("fred") });
    render(<ECSTPane code="ECST" />);
    expect(lastFnArgs?.params).toEqual({ series_id: "CPIAUCSL" });
    const seriesGroup = screen.getByLabelText("SERIES");
    fireEvent.click(within(seriesGroup).getByRole("button", { name: "GDP" }));
    expect(lastFnArgs?.params).toEqual({ series_id: "GDPC1" });
  });
});

describe("ECST pane — compare_with control", () => {
  it("sends compare_with once a compare series is picked and passes it back off", () => {
    setMockFn({ state: "ok", ...seriesPayload("fred") });
    render(<ECSTPane code="ECST" />);
    // Default: no compare param on the wire.
    expect(lastFnArgs?.params).toEqual({ series_id: "CPIAUCSL" });

    const compareGroup = screen.getByLabelText("Compare with another series");
    fireEvent.click(within(compareGroup).getByRole("button", { name: "GDP" }));
    expect(lastFnArgs?.params).toEqual({
      series_id: "CPIAUCSL",
      compare_with: "GDPC1",
    });
    expect(localStorage.getItem("showme.ecst.compare")).toBe("GDPC1");

    // Back to "off" — the param disappears instead of sending compare_with:"".
    fireEvent.click(within(compareGroup).getByRole("button", { name: "—" }));
    expect(lastFnArgs?.params).toEqual({ series_id: "CPIAUCSL" });
  });

  it("renders the dual indexed overlay + legend from the compare payload", () => {
    setMockFn({ state: "ok", ...comparePayload("fred") });
    render(<ECSTPane code="ECST" />);
    expect(screen.getByTestId("ecst-compare-pill").textContent).toContain(
      "vs US real GDP",
    );
    // Legend names both series; the chart (TimeSeriesChart) discloses the 100-rebasing.
    expect(screen.getAllByText(/US real GDP/).length).toBeGreaterThan(0);
    // One compare series on the right axis keeps levels (exact tooltips); rebasing is the
    // default only when two or more series share the right axis (review fix).
    expect(screen.queryByText(/index 100 = first value of each series in view/)).toBeNull();
    // Both series are shown on the kit chart (replaces the hand-drawn SVG overlay).
    expect(screen.getByLabelText(/2 of 2 series shown/)).toBeInTheDocument();
  });

  it("labels a baseline compare series honestly (warn pill + baseline note)", () => {
    setMockFn({ state: "ok", ...comparePayload("macro_series_baseline") });
    render(<ECSTPane code="ECST" />);
    const pill = screen.getByTestId("ecst-compare-pill");
    expect(pill.textContent).toContain("baseline");
    expect(screen.getByText(/labelled baseline \(not live\)/)).toBeInTheDocument();
  });
});

describe("ECST pane — overlay series (shared helper)", () => {
  it("toggles overlays on and off through compare_series and excludes the main and compare series", () => {
    setMockFn({ state: "ok", ...seriesPayload("fred") });
    render(<ECSTPane code="ECST" />);
    const overlayGroup = screen.getByRole("group", { name: "Overlay series" });
    // Main series is CPI, so it is never offered as an overlay.
    expect(within(overlayGroup).queryByRole("button", { name: "CPI" })).toBeNull();

    fireEvent.click(within(overlayGroup).getByRole("button", { name: "UNRATE" }));
    fireEvent.click(within(overlayGroup).getByRole("button", { name: "10Y" }));
    expect(lastFnArgs?.params).toEqual({
      series_id: "CPIAUCSL",
      compare_series: "UNRATE,DGS10",
    });

    fireEvent.click(within(overlayGroup).getByRole("button", { name: "UNRATE" }));
    expect(lastFnArgs?.params).toEqual({
      series_id: "CPIAUCSL",
      compare_series: "DGS10",
    });
  });

  it("drops the compare series from the overlay choices so each id is plotted once", () => {
    setMockFn({ state: "ok", ...seriesPayload("fred") });
    render(<ECSTPane code="ECST" />);
    const compareGroup = screen.getByLabelText("Compare with another series");
    fireEvent.click(within(compareGroup).getByRole("button", { name: "GDP" }));
    const overlayGroup = screen.getByRole("group", { name: "Overlay series" });
    expect(within(overlayGroup).queryByRole("button", { name: "GDP" })).toBeNull();
    expect(within(overlayGroup).getByRole("button", { name: "UNRATE" })).toBeInTheDocument();
  });
});
