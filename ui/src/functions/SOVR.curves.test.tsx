/**
 * SOVR pane — Curves view. Pinned here: full curves by tenor reach the kit chart, the
 * implied move is shown in basis points with one decimal and is labelled modeled, gaps
 * are dashes (never zero), sovereigns without a curve source are listed with their reason,
 * and a curve that is switched off says so.
 *
 * useFunction is mocked; the chart kit is stubbed so jsdom needs no canvas.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SOVRPane } from "./SOVR";

interface MockState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data: unknown };
  error?: Error | null;
}

const mock: MockState = { state: "idle" };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mock.state,
    data: mock.data,
    error: mock.error ?? null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  const React = await import("react");
  return {
    ...actual,
    TimeSeriesChart: () => React.createElement("div", { "data-testid": "ts-chart" }),
    WorldMap: () => React.createElement("div", { "data-testid": "sovr-map" }),
    BarChart: (props: { categories: string[]; series: { kind?: string }[] }) =>
      React.createElement("div", {
        "data-testid": "curve-chart",
        "data-categories": props.categories.join(","),
        "data-series": String(props.series.length),
        "data-kinds": props.series.map((s) => s.kind ?? "bar").join(","),
      }),
  };
});

const COUNTRY = {
  iso3: "USA",
  name: "United States",
  yield_10y_pct: 4.94,
  yield_as_of: "2026-11-27",
  yield_source: "FRED IRLTLT01USM156N",
  yield_gap_reason: null,
  spreads_bp: { DEU: null, USA: null, JPN: null, CHN: null },
  rating: null,
  cds_bp: null,
  cds_status: "unavailable",
};

const CURVES = {
  status: "partial",
  reason: "3 of 4 curves have points; the others show a reason.",
  as_of: "2026-11-27",
  source: "U.S. Treasury · ECB AAA · Ministry of Finance Japan · Bank of Canada",
  tenors: [
    { label: "1Y", years: 1 },
    { label: "2Y", years: 2 },
    { label: "3Y", years: 3 },
    { label: "10Y", years: 10 },
  ],
  countries: [
    {
      id: "USA",
      name: "United States",
      source: "U.S. Treasury daily par yield curve",
      as_of: "2026-11-27",
      points: [
        { tenor: "1Y", years: 1, yield_pct: 4.61, as_of: "2026-11-27" },
        { tenor: "2Y", years: 2, yield_pct: 4.69, as_of: "2026-11-27" },
        { tenor: "10Y", years: 10, yield_pct: 4.94, as_of: "2026-11-27" },
      ],
      implied: [
        {
          maturity: "2Y",
          years: 2,
          current_pct: 4.69,
          forward_1y_pct: 4.7,
          implied_move_bp: 12.345,
          method: "published tenors",
          gap_reason: null,
        },
        {
          maturity: "3Y",
          years: 3,
          current_pct: null,
          forward_1y_pct: null,
          implied_move_bp: null,
          method: null,
          gap_reason: "the curve does not span 1Y and 4Y",
        },
      ],
      gap_reason: null,
    },
    {
      id: "JPN",
      name: "Japan",
      source: "Ministry of Finance JGB yields",
      as_of: null,
      points: [],
      implied: [],
      gap_reason: "HTTP 503",
    },
  ],
  not_covered: [
    {
      iso3: "GBR",
      name: "United Kingdom",
      reason: "The Bank of England nominal curve is published as a workbook archive.",
    },
  ],
  method:
    "Modeled, not a forecast: the 1-year-forward yield is implied by the published curve (annual compounding).",
};

const PAYLOAD = {
  status: "ok",
  reason: null,
  source: "FRED OECD 10Y yields",
  as_of: "2026-11-27",
  countries: [COUNTRY],
  benchmarks: [],
  history: [],
  ratings: { status: "unavailable", reason: "offline" },
  cds: { status: "unavailable", reason: "none" },
  curves: CURVES,
};

function setState(data: unknown) {
  mock.state = "ok";
  mock.data = { data };
  mock.error = null;
}

function openCurves() {
  fireEvent.click(screen.getByRole("tab", { name: "Curves" }));
}

beforeEach(() => {
  mock.state = "idle";
  mock.data = undefined;
  mock.error = null;
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("SOVR pane — Curves view", () => {
  it("offers a Curves tab next to Yields", () => {
    setState(PAYLOAD);
    render(<SOVRPane code="SOVR" />);
    expect(screen.getByRole("tab", { name: "Curves" })).toBeTruthy();
  });

  it("draws each curve with points as a line across the tenors", () => {
    setState(PAYLOAD);
    render(<SOVRPane code="SOVR" />);
    openCurves();
    const chart = screen.getByTestId("curve-chart");
    expect(chart.getAttribute("data-categories")).toBe("1Y,2Y,3Y,10Y");
    expect(chart.getAttribute("data-series")).toBe("1");
    expect(chart.getAttribute("data-kinds")).toBe("line");
  });

  it("shows the implied move in basis points with one decimal and labels it modeled", () => {
    setState(PAYLOAD);
    render(<SOVRPane code="SOVR" />);
    openCurves();
    expect(screen.getByText("+12.3")).toBeTruthy();
    expect(screen.getByText("1Y-forward (modeled)")).toBeTruthy();
    expect(screen.getByText(/Modeled, not a forecast/)).toBeTruthy();
  });

  it("shows a missing implied move as a dash and gives the reason on hover", () => {
    setState(PAYLOAD);
    render(<SOVRPane code="SOVR" />);
    openCurves();
    const dashCell = screen
      .getAllByText("—")
      .find((el) => el.title.includes("does not span"));
    expect(dashCell).toBeTruthy();
    expect(screen.queryByText("+0.0")).toBeNull();
  });

  it("lists sovereigns without a curve source with their reason", () => {
    setState(PAYLOAD);
    render(<SOVRPane code="SOVR" />);
    openCurves();
    expect(screen.getByText(/United Kingdom: The Bank of England/)).toBeTruthy();
  });

  it("says when the curve data is switched off", () => {
    setState({
      ...PAYLOAD,
      curves: {
        status: "not_requested",
        reason: "Live overlay is off, so no yield curves were requested.",
        countries: [],
        tenors: [],
        not_covered: [],
        method: CURVES.method,
      },
    });
    render(<SOVRPane code="SOVR" />);
    openCurves();
    expect(screen.getByText("Live data off")).toBeTruthy();
    expect(screen.queryByTestId("curve-chart")).toBeNull();
  });

  it("keeps the curves when the yields are unavailable instead of going blank", () => {
    setState({
      ...PAYLOAD,
      status: "provider_unavailable",
      reason: "No 10Y yield could be read for the selected countries (offline).",
      countries: [{ ...COUNTRY, yield_10y_pct: null, yield_as_of: null, yield_gap_reason: "offline" }],
    });
    render(<SOVRPane code="SOVR" />);
    expect(screen.queryByRole("tab", { name: "Yields" })).toBeNull();
    expect(screen.getByTestId("curve-chart")).toBeTruthy();
    expect(screen.getByText(/Sovereign yields are unavailable/)).toBeTruthy();
  });

  it("says each curve's source and as-of, or the reason it has no points", () => {
    setState(PAYLOAD);
    render(<SOVRPane code="SOVR" />);
    openCurves();
    expect(
      screen.getByText(/United States · U\.S\. Treasury daily par yield curve · as of 2026-11-27/),
    ).toBeTruthy();
    expect(screen.getByText(/Japan · Ministry of Finance JGB yields · no points: HTTP 503/)).toBeTruthy();
  });

  it("states that the tenor axis is evenly spaced, not to scale", () => {
    setState(PAYLOAD);
    render(<SOVRPane code="SOVR" />);
    openCurves();
    expect(screen.getByText(/spaced evenly along the axis/)).toBeTruthy();
  });

  it("shows no manual refresh control on the curves view", () => {
    setState(PAYLOAD);
    render(<SOVRPane code="SOVR" />);
    openCurves();
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });
});
