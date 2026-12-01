/**
 * Surface inspector Log on the GC3D and CRVF panes: both feed the shared drawer the provider chain,
 * the elapsed time and the reason a request failed or fell back, so the Log is never the empty message.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { CRVFPane, crvfFallbackReason } from "../CRVF";
import { GC3DPane } from "../GC3D";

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

const GC3D_SURFACE = [
  { date: "2026-11-26", tenor: "2Y", tenor_years: 2, yield: 4.1 },
  { date: "2026-11-26", tenor: "10Y", tenor_years: 10, yield: 4.5 },
  { date: "2026-11-27", tenor: "2Y", tenor_years: 2, yield: 4.2 },
  { date: "2026-11-27", tenor: "10Y", tenor_years: 10, yield: 4.6 },
];

function openLog() {
  fireEvent.click(screen.getByRole("button", { name: "Inspector" }));
  fireEvent.click(screen.getByRole("tab", { name: "Log" }));
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("GC3D inspector Log", () => {
  it("names the FRED provider chain, the timing and the grid of a successful fetch", () => {
    mockFn.state = "ok";
    mockFn.data = {
      data: {
        surface: GC3D_SURFACE,
        rows: GC3D_SURFACE,
        tenors: ["2Y", "10Y"],
        dates: ["2026-11-26", "2026-11-27"],
        dataset: "nominal",
        summary: { source_mode: "fred", dataset: "nominal", as_of: "2026-11-27" },
      },
      sources: ["fred"],
      elapsed_ms: 12,
    };
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    openLog();
    const log = screen.getByTestId("gc3d-log");
    expect(log).toHaveTextContent("fred");
    expect(within(log).getAllByText("12").length).toBeGreaterThan(0);
    expect(log).not.toHaveTextContent("No provider fetch");
  });
});

describe("CRVF inspector Log", () => {
  it("names the overlay curve that did not draw as a fallback reason", () => {
    mockFn.state = "ok";
    mockFn.data = {
      data: {
        status: "ok",
        rows: [
          { tenor: "2Y", tenor_years: 2, yield: 4.1, as_of: "2026-11-27" },
          { tenor: "10Y", tenor_years: 10, yield: 4.5, as_of: "2026-11-27" },
        ],
        summary: { source_mode: "fred", as_of: "2026-11-27" },
        compare_status: [
          { id: "EA", status: "provider_unavailable", reason: "EA feed down" },
        ],
      },
      sources: ["fred"],
      elapsed_ms: 9,
    };
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    openLog();
    const log = screen.getByTestId("crvf-log");
    expect(log).toHaveTextContent("fred");
    expect(within(log).getAllByText("9").length).toBeGreaterThan(0);
    expect(log).toHaveTextContent("EA: EA feed down");
  });
});

describe("crvfFallbackReason", () => {
  it("is null when every curve came from its provider", () => {
    expect(
      crvfFallbackReason({
        unavailableReason: null,
        modelFixture: false,
        modelCause: "",
        compareFailures: [],
      }),
    ).toBeNull();
  });

  it("keeps the unavailable reason as given", () => {
    expect(
      crvfFallbackReason({
        unavailableReason: "FRED down",
        modelFixture: false,
        modelCause: "",
        compareFailures: [],
      }),
    ).toBe("FRED down");
  });

  it("joins the computed-model cause and each failed overlay curve", () => {
    expect(
      crvfFallbackReason({
        unavailableReason: null,
        modelFixture: true,
        modelCause: "reference curve requested",
        compareFailures: [{ id: "JP", status: "empty" }],
      }),
    ).toBe("computed model used: reference curve requested; JP: empty");
  });
});

describe("unavailable surfaces keep a Log", () => {
  it("GC3D opens the inspector on a failed request and its Log names the backend reason", () => {
    mockFn.state = "ok";
    mockFn.data = {
      data: { status: "provider_unavailable", reason: "FRED key missing" },
      sources: ["fred"],
      elapsed_ms: 31,
    };
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    openLog();
    const log = screen.getByTestId("gc3d-unavailable-log");
    expect(log).toHaveTextContent("fred");
    expect(log).toHaveTextContent("FRED key missing");
    expect(within(log).getAllByText("31").length).toBeGreaterThan(0);
  });

  it("CRVF opens the inspector on an unavailable curve and its Log names the backend reason", () => {
    mockFn.state = "ok";
    mockFn.data = {
      data: {
        status: "provider_unavailable",
        reason: "No curve wired for this country",
        summary: { country: "XX", as_of: null },
      },
      sources: [],
      elapsed_ms: 4,
    };
    render(<CRVFPane code="CRVF" symbol="XX" />);
    openLog();
    const log = screen.getByTestId("crvf-unavailable-log");
    expect(log).toHaveTextContent("No curve wired for this country");
  });
});

describe("empty answers keep a Log", () => {
  it("GC3D with no surface still opens the inspector and its Log names the provider and timing", () => {
    mockFn.state = "ok";
    mockFn.data = {
      data: { status: "ok", surface: [], rows: [], tenors: [], dates: [], dataset: "nominal", summary: { as_of: null } },
      sources: ["fred"],
      elapsed_ms: 7,
    };
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(screen.getByText("No surface returned")).toBeInTheDocument();
    openLog();
    const log = screen.getByTestId("gc3d-empty-log");
    expect(log).toHaveTextContent("fred");
    expect(within(log).getAllByText("7").length).toBeGreaterThan(0);
  });

  it("CRVF with no curve points still opens the inspector and its Log names the backend reason", () => {
    mockFn.state = "ok";
    mockFn.data = {
      data: {
        status: "empty",
        reason: "No curve point matches the tenor filter",
        rows: [],
        summary: { source_mode: "fred", as_of: null },
      },
      sources: ["fred"],
      elapsed_ms: 5,
    };
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    expect(screen.getByText("No curve points for this selection")).toBeInTheDocument();
    openLog();
    const log = screen.getByTestId("crvf-empty-log");
    expect(log).toHaveTextContent("fred");
    expect(log).toHaveTextContent("No curve point matches the tenor filter");
    expect(within(log).getAllByText("5").length).toBeGreaterThan(0);
  });
});
