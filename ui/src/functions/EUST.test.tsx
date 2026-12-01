/**
 * EUST pane: indicator, frequency and country controls drive the request; a failing
 * country is shown with its named state beside the others; every country shows its
 * dataset code and filter string; a gap is a dash, never a zero.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; warnings?: string[]; fetched_at?: string };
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

import { EUST } from "./EUST";

const OK_PAYLOAD = {
  status: "ok",
  data_state: "ok",
  reason: null,
  indicator: "gdp_growth",
  label: "GDP growth, chain-linked volumes",
  unit: "% change on previous period",
  freq: "Q",
  freq_label: "quarterly",
  as_of: "2025-04-01",
  source: "Eurostat (dissemination API, JSON-stat)",
  next_actions: [],
  series: [
    {
      geo: "DE",
      state: "ok",
      reason: null,
      observations: [
        { date: "2024-10-01", value: 0.2 },
        { date: "2025-01-01", value: 0.1 },
        { date: "2025-04-01", value: null },
      ],
      as_of: "2025-01-01",
      dataset: "namq_10_gdp",
      filter_string: "s_adj=SCA,unit=CLV_PCH_PRE,na_item=B1GQ,geo=DE",
      endpoint:
        "https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/namq_10_gdp",
      eurostat_unit: "Chain linked volumes",
      from_cache: false,
      dropped_rows: 0,
    },
    {
      geo: "XX",
      state: "not_found",
      reason: "Eurostat has no values for XX",
      observations: [],
      as_of: null,
      dataset: "namq_10_gdp",
      filter_string: "s_adj=SCA,unit=CLV_PCH_PRE,na_item=B1GQ,geo=XX",
      endpoint:
        "https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/namq_10_gdp",
      eurostat_unit: null,
      from_cache: false,
      dropped_rows: 0,
    },
  ],
};

beforeEach(() => {
  window.localStorage.clear();
  mockFn.state = "ok";
  mockFn.data = {
    data: OK_PAYLOAD,
    sources: [OK_PAYLOAD.source],
    fetched_at: "2025-06-01T10:00:00Z",
  };
  mockFn.error = null;
  lastFnArgs = undefined;
});

afterEach(() => cleanup());

describe("EUST pane", () => {
  it("shows the latest value per country and names a failing country's state", () => {
    render(<EUST code="EUST" />);
    const de = screen.getByTestId("eust-row-DE");
    expect(within(de).getByText("0.10")).toBeTruthy();
    expect(within(de).getByText("2025-01-01")).toBeTruthy();
    expect(within(de).getByText("-0.10")).toBeTruthy();
    const xx = screen.getByTestId("eust-row-XX");
    expect(within(xx).getByText("Eurostat has no values for XX")).toBeTruthy();
    expect(within(xx).getAllByText("—").length).toBeGreaterThan(0);
  });

  it("shows the dataset code and filter string for every country", () => {
    render(<EUST code="EUST" />);
    expect(screen.getByTestId("eust-filter-DE").textContent).toBe(
      "namq_10_gdp?s_adj=SCA,unit=CLV_PCH_PRE,na_item=B1GQ,geo=DE",
    );
    expect(screen.getByTestId("eust-filter-XX").textContent).toContain("geo=XX");
  });

  it("sends the indicator, frequency, countries and window to the function", () => {
    render(<EUST code="EUST" />);
    expect(lastFnArgs?.code).toBe("EUST");
    expect(lastFnArgs?.params).toEqual({
      indicator: "gdp_growth",
      freq: "Q",
      geos: "EU27_2020,DE",
      date_range: "10Y",
    });
  });

  it("toggles a country chip and re-requests with the new country set", () => {
    render(<EUST code="EUST" />);
    fireEvent.click(screen.getByTestId("eust-geo-FR"));
    expect((lastFnArgs?.params as Record<string, unknown>).geos).toBe("EU27_2020,DE,FR");
    expect(screen.getByTestId("eust-geo-FR").getAttribute("aria-pressed")).toBe("true");
  });

  it("says when compare mode is full and does not add a sixth country", () => {
    window.localStorage.setItem("showme.eust-geos", "DE,FR,IT,ES,NL");
    render(<EUST code="EUST" />);
    fireEvent.click(screen.getByTestId("eust-geo-PL"));
    expect(screen.getByRole("status").textContent).toContain("up to 5 countries");
    expect((lastFnArgs?.params as Record<string, unknown>).geos).toBe("DE,FR,IT,ES,NL");
  });

  it("offers only the frequencies the chosen indicator publishes", () => {
    render(<EUST code="EUST" />);
    fireEvent.click(screen.getByText("Unemployment"));
    const freq = screen.getByLabelText("FREQ");
    const labels = within(freq)
      .getAllByRole("button")
      .map((button) => button.textContent);
    expect(labels).toEqual(["Annual", "Quarterly", "Monthly"]);
    fireEvent.click(screen.getByText("Population"));
    const populationFreq = screen.getByLabelText("FREQ");
    expect(
      within(populationFreq)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Annual"]);
  });

  it("shows a named empty state when Eurostat returns no values", () => {
    mockFn.data = {
      data: {
        ...OK_PAYLOAD,
        status: "provider_unavailable",
        data_state: "rate_limited",
        reason: "Eurostat is rate limiting",
        series: [],
      },
    };
    render(<EUST code="EUST" />);
    expect(screen.getByText("No Eurostat values: rate_limited")).toBeTruthy();
    expect(screen.getByText("Eurostat is rate limiting")).toBeTruthy();
  });

  it("shows a function error when the call fails and nothing was stored", () => {
    mockFn.state = "error";
    mockFn.data = undefined;
    mockFn.error = new Error("sidecar offline");
    render(<EUST code="EUST" />);
    expect(screen.getByText("Function error")).toBeTruthy();
    expect(screen.getByText("sidecar offline")).toBeTruthy();
  });
});
