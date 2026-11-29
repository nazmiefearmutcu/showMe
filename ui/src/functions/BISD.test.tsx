/**
 * BISD pane — render contract and honesty tests.
 *
 * useFunction is mocked (the pane's single query) and the chart kit is stubbed so jsdom
 * needs no canvas. These tests pin: the default params, the dataset switch and from-year
 * params, the area-code form (upper-cased), gaps rendered as dashes, the series key and
 * unit shown from the payload, the provider-down and no-series states, and the absence of
 * a manual refresh control.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { BISDPane, unitLabel } from "./BISD";

interface MockState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data: unknown; sources?: string[]; elapsed_ms?: number };
  error?: Error | null;
}

const mock: MockState = { state: "idle" };
let lastParams: Record<string, unknown> | undefined;

function setMain(state: MockState["state"], data?: unknown, error: Error | null = null) {
  mock.state = state;
  mock.data = data as MockState["data"];
  mock.error = error;
}

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { code: string; params?: Record<string, unknown> }) => {
    lastParams = args.params;
    return {
      state: mock.state,
      data: mock.data,
      error: mock.error ?? null,
      refetch: vi.fn(),
    };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  const React = await import("react");
  return {
    ...actual,
    TimeSeriesChart: (props: { series: unknown[]; hidePresets?: boolean }) =>
      React.createElement("div", {
        "data-testid": "ts-chart",
        "data-series": String(props.series.length),
        "data-presets-hidden": String(props.hidePresets === true),
      }),
  };
});

function okPayload(overrides: Record<string, unknown> = {}) {
  return {
    status: "ok",
    dataset: "credit",
    dataset_label: "Credit to the private non-financial sector",
    dataset_id: "WS_TC",
    dataset_filter:
      "Private non-financial borrowers, all lenders, market value, percentage of GDP.",
    country: "US",
    from_year: 2000,
    series_key: "Q:US:P:A:M:770:A",
    series_title: "US - Credit to Private non financial sector",
    unit: "Percentage of GDP",
    unit_multiplier: "Units",
    n: 2,
    gaps: 1,
    as_of: "2000-Q3",
    source: "BIS bulk statistics (data.bis.org)",
    source_mode: "live_official",
    rows: [
      { period: "2000-Q1", date: "2000-01-01", value: null },
      { period: "2000-Q2", date: "2000-04-01", value: 151.0 },
      { period: "2000-Q3", date: "2000-07-01", value: 152.2 },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  setMain("idle");
  lastParams = undefined;
  if (typeof localStorage !== "undefined") localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("BISD pane — params and controls", () => {
  it("queries credit for the United States from 2000 by default", () => {
    setMain("ok", { data: okPayload(), sources: ["BIS"] });
    render(<BISDPane code="BISD" />);
    expect(lastParams).toEqual({ dataset: "credit", country: "US", from_year: 2000 });
  });

  it("switches the dataset and the from-year", () => {
    setMain("ok", { data: okPayload(), sources: ["BIS"] });
    render(<BISDPane code="BISD" />);
    fireEvent.click(screen.getByRole("button", { name: "Property prices" }));
    expect(lastParams?.dataset).toBe("property_prices");
    fireEvent.change(screen.getByLabelText("From year"), { target: { value: "2010" } });
    expect(lastParams?.from_year).toBe(2010);
  });

  it("upper-cases the area code typed into the form", () => {
    setMain("ok", { data: okPayload(), sources: ["BIS"] });
    render(<BISDPane code="BISD" />);
    const input = screen.getByLabelText("BIS area code") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "gb" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(lastParams?.country).toBe("GB");
  });

  it("has no manual refresh control", () => {
    setMain("ok", { data: okPayload(), sources: ["BIS"] });
    render(<BISDPane code="BISD" />);
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });
});

describe("BISD pane — data honesty", () => {
  it("shows the series key, unit and dataset id from the payload", () => {
    setMain("ok", { data: okPayload(), sources: ["BIS"] });
    const { container } = render(<BISDPane code="BISD" />);
    expect(screen.getByText("Q:US:P:A:M:770:A")).toBeInTheDocument();
    expect(container.textContent).toContain("BIS WS_TC");
    expect(container.textContent).toContain("Percentage of GDP");
    expect(container.textContent).toContain("US - Credit to Private non financial sector");
  });

  it("renders a period with no published value as a dash gap, not zero", () => {
    setMain("ok", { data: okPayload(), sources: ["BIS"] });
    render(<BISDPane code="BISD" />);
    const gapRow = screen.getByText("2000-Q1").closest("tr");
    expect(gapRow).not.toBeNull();
    expect(gapRow?.textContent).toContain("gap");
    expect(gapRow?.textContent).toContain("—");
    // 152.2 is the latest value: it appears in the KPI card and in the table.
    expect(screen.getAllByText("152.2").length).toBeGreaterThan(0);
  });

  it("hides the chart range presets, because the FROM control owns the period", () => {
    setMain("ok", { data: okPayload(), sources: ["BIS"] });
    render(<BISDPane code="BISD" />);
    expect(screen.getByTestId("ts-chart").getAttribute("data-presets-hidden")).toBe("true");
  });

  it("passes the observed series to the chart kit", () => {
    setMain("ok", { data: okPayload(), sources: ["BIS"] });
    render(<BISDPane code="BISD" />);
    expect(screen.getByTestId("ts-chart").getAttribute("data-series")).toBe("1");
  });

  it("states a provider that did not answer, with the reason and no rows", () => {
    setMain("ok", {
      data: okPayload({
        status: "provider_unavailable",
        rows: [],
        reason: "BIS bulk statistics did not answer for WS_TC (ConnectionError).",
        series_key: null,
        series_title: null,
      }),
      sources: [],
    });
    render(<BISDPane code="BISD" />);
    expect(screen.getByText("BIS unavailable")).toBeInTheDocument();
    expect(screen.getByText(/did not answer for WS_TC/)).toBeInTheDocument();
    expect(screen.queryByTestId("ts-chart")).toBeNull();
  });

  it("states when BIS has no series for the area code", () => {
    setMain("ok", {
      data: okPayload({
        status: "empty",
        rows: [],
        reason: "BIS WS_TC has no series for ZZ with the dataset filter.",
        series_key: null,
        series_title: null,
      }),
      sources: [],
    });
    render(<BISDPane code="BISD" />);
    expect(screen.getByText("No series")).toBeInTheDocument();
    expect(screen.getByText(/no series for ZZ/)).toBeInTheDocument();
  });

  it("renders the load error with its message", () => {
    setMain("error", undefined, new Error("sidecar exploded"));
    render(<BISDPane code="BISD" />);
    expect(screen.getByText(/sidecar exploded/i)).toBeInTheDocument();
  });
});

describe("unitLabel", () => {
  it("combines the published unit with a non-trivial multiplier", () => {
    expect(unitLabel("US dollar", "Millions")).toBe("US dollar (Millions)");
    expect(unitLabel("Percentage of GDP", "Units")).toBe("Percentage of GDP");
    expect(unitLabel(null, "Units")).toBeNull();
  });
});
