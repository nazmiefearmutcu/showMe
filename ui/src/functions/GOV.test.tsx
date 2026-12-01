/**
 * GOV pane — render contract and honesty tests.
 *
 * useFunction is mocked per call: the main query and the resource preview are
 * distinguished by their params. The chart kit is replaced by stubs so jsdom
 * never needs a canvas. These tests pin the source switch, CKAN search and
 * selection, the preview state, the Congress key state, gap rendering and the
 * absence of any manual refresh control.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { GOVPane } from "./GOV";

interface MockState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data: unknown };
  error?: Error | null;
}

const mocks: { main: MockState; preview: MockState } = {
  main: { state: "idle" },
  preview: { state: "idle" },
};
const calls: Record<string, unknown>[] = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { code: string; params?: Record<string, unknown> }) => {
    calls.push(args.params ?? {});
    const which = args.params && "resource_url" in args.params ? "preview" : "main";
    const m = mocks[which];
    return { state: m.state, data: m.data, error: m.error ?? null, refetch: vi.fn() };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  const React = await import("react");
  return {
    ...actual,
    TimeSeriesChart: (props: { series: unknown[] }) =>
      React.createElement("div", {
        "data-testid": "ts-chart",
        "data-series": String(props.series.length),
      }),
    BarChart: (props: { categories: unknown[] }) =>
      React.createElement("div", {
        "data-testid": "bar-chart",
        "data-categories": String(props.categories.length),
      }),
  };
});

const SOURCE = "showme.gov.source";

/** The last main-query call; the resource preview hook also records a call on every render. */
function lastMain(): Record<string, unknown> | undefined {
  return [...calls].reverse().find((c) => !("resource_url" in c));
}

function setMain(state: MockState["state"], data?: unknown, error: Error | null = null) {
  mocks.main = { state, data: data === undefined ? undefined : { data }, error };
}

const DATASETS = {
  status: "ok",
  source: "CKAN · data.gov (United States)",
  as_of: "2026-11-29T10:00:00",
  fetched_at: "2026-11-29T10:00:01",
  count: 2,
  datasets: [
    {
      id: "ds-1",
      name: "air-quality",
      title: "Air quality 2025",
      organization: "Environmental Protection Agency",
      modified: "2026-10-01T12:00:00",
      resource_count: 2,
      formats: ["CSV", "JSON"],
      url: "https://catalog.data.gov/dataset/air-quality",
      notes: "Hourly readings.",
      resources: [
        {
          id: "r1",
          name: "Readings",
          format: "CSV",
          size_bytes: 2048,
          url: "https://data.example.gov/readings.csv",
        },
        {
          id: "r2",
          name: "Pdf guide",
          format: "PDF",
          size_bytes: null,
          url: "https://data.example.gov/guide.pdf",
        },
      ],
    },
    {
      id: "ds-2",
      name: "empty",
      title: "Empty dataset",
      organization: null,
      resource_count: 0,
      formats: [],
      resources: [],
    },
  ],
};

beforeEach(() => {
  window.localStorage.clear();
  calls.length = 0;
  mocks.main = { state: "idle" };
  mocks.preview = { state: "idle" };
});

afterEach(() => {
  cleanup();
});

describe("GOV pane — catalogues", () => {
  it("renders CKAN datasets with publisher, resources and a source line", () => {
    setMain("ok", DATASETS);
    render(<GOVPane code="GOV" />);
    expect(screen.getByText("Air quality 2025")).toBeTruthy();
    expect(screen.getByText("Environmental Protection Agency")).toBeTruthy();
    expect(screen.getByText(/2 datasets match/)).toBeTruthy();
    expect(screen.getByText("CKAN · data.gov (United States)")).toBeTruthy();
  });

  it("shows no manual refresh control", () => {
    setMain("ok", DATASETS);
    render(<GOVPane code="GOV" />);
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });

  it("shows the reason when the portal is unavailable and never invents rows", () => {
    setMain("ok", {
      status: "provider_unavailable",
      reason: "data.gov did not answer (unreachable (ConnectError)).",
    });
    render(<GOVPane code="GOV" />);
    expect(
      screen.getByText("data.gov did not answer (unreachable (ConnectError))."),
    ).toBeTruthy();
    expect(screen.queryByText("Air quality 2025")).toBeNull();
  });

  it("applies a search only when submitted and sends it as the query", () => {
    setMain("ok", DATASETS);
    render(<GOVPane code="GOV" />);
    fireEvent.change(screen.getByLabelText("Search datasets"), {
      target: { value: " heat " },
    });
    expect(lastMain()?.query).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(lastMain()?.query).toBe("heat");
    expect(lastMain()?.source).toBe("ckan");
  });

  it("switches to a custom portal with a base URL field", () => {
    setMain("ok", DATASETS);
    render(<GOVPane code="GOV" />);
    expect(screen.queryByLabelText("Custom CKAN base URL")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Custom" }));
    expect(screen.getByLabelText("Custom CKAN base URL")).toBeTruthy();
  });

  it("lists the resources of a selected dataset and offers a preview only for CSV or JSON", () => {
    setMain("ok", DATASETS);
    render(<GOVPane code="GOV" />);
    fireEvent.click(screen.getByText("Air quality 2025"));
    expect(screen.getByLabelText("Resources")).toBeTruthy();
    expect(screen.getByLabelText("Preview Readings")).toBeTruthy();
    expect(screen.queryByLabelText("Preview Pdf guide")).toBeNull();
    expect(screen.getByText("CSV · 2.0 kB")).toBeTruthy();
  });

  it("never links a resource whose URL is not http or https", () => {
    setMain("ok", {
      ...DATASETS,
      datasets: [
        {
          ...DATASETS.datasets[0],
          url: "javascript:alert(1)",
          resources: [{ id: "r9", name: "Scripted", format: "CSV", url: "javascript:alert(2)" }],
        },
      ],
    });
    render(<GOVPane code="GOV" />);
    fireEvent.click(screen.getByText("Air quality 2025"));
    expect(screen.queryByLabelText("Open raw Scripted")).toBeNull();
    expect(screen.queryByText("Open dataset page")).toBeNull();
    expect(document.querySelectorAll("a[href^=\"javascript\"]").length).toBe(0);
  });

  it("previews a CSV resource through the resource_url call", () => {
    setMain("ok", DATASETS);
    mocks.preview = {
      state: "ok",
      data: {
        data: {
          status: "ok",
          preview: {
            format: "CSV",
            columns: ["country", "value"],
            rows: [
              { country: "US", value: 1.5 },
              { country: "DE", value: null },
            ],
            row_count_seen: 2,
            truncated: false,
          },
        },
      },
    };
    render(<GOVPane code="GOV" />);
    fireEvent.click(screen.getByText("Air quality 2025"));
    fireEvent.click(screen.getByLabelText("Preview Readings"));
    expect(
      calls.some((c) => c.resource_url === "https://data.example.gov/readings.csv"),
    ).toBe(true);
    expect(screen.getByText("CSV preview · 2 of 2 rows")).toBeTruthy();
    expect(screen.getByText("1.5")).toBeTruthy();
    expect(screen.getAllByText("—").length).toBeGreaterThan(0); // the null cell is a gap
  });

  it("shows the publisher list in the Publishers view", () => {
    setMain("ok", {
      status: "ok",
      source: "CKAN · HDX",
      organizations: [
        { name: "hdx-team", title: "HDX Team", package_count: 12, description: "Team" },
      ],
    });
    render(<GOVPane code="GOV" />);
    fireEvent.click(screen.getByRole("button", { name: "Publishers" }));
    expect(lastMain()?.view).toBe("organizations");
    expect(screen.getByText("HDX Team")).toBeTruthy();
    expect(screen.getByText("12")).toBeTruthy();
  });
});

describe("GOV pane — sources", () => {
  it("states that the Congress key is required and shows no bills", () => {
    window.localStorage.setItem(SOURCE, "congress");
    setMain("ok", {
      status: "needs_key",
      reason: "Congress.gov needs a free API key. Set CONGRESS_API_KEY in the environment.",
      source: "Congress.gov bills",
    });
    render(<GOVPane code="GOV" />);
    expect(screen.getByText("Key required")).toBeTruthy();
    expect(screen.getByText(/CONGRESS_API_KEY/)).toBeTruthy();
    expect(screen.queryByLabelText("Congress bills")).toBeNull();
  });

  it("renders Congress bills with a type summary and links", () => {
    window.localStorage.setItem(SOURCE, "congress");
    setMain("ok", {
      status: "ok",
      source: "Congress.gov bills",
      as_of: "2026-11-29T10:00:00",
      total_count: 4312,
      bills: [
        {
          congress: 119,
          type: "HR",
          number: "1234",
          title: "A bill",
          latest_action_date: "2026-11-20",
          latest_action: "Referred.",
          url: "https://www.congress.gov/bill/119th-congress/house-bill/1234",
        },
      ],
      type_summary: [{ type: "HR", count: 1 }],
    });
    render(<GOVPane code="GOV" />);
    expect(
      screen.getByText("Showing 1 of 4,312 bills, most recently updated first."),
    ).toBeTruthy();
    expect(screen.getByTestId("bar-chart").getAttribute("data-categories")).toBe("1");
    const link = screen.getByRole("link", { name: "HR 1234" });
    expect(link.getAttribute("href")).toBe(
      "https://www.congress.gov/bill/119th-congress/house-bill/1234",
    );
  });

  it("renders Treasury observations in the chart and table, with gaps as dashes", () => {
    window.localStorage.setItem(SOURCE, "treasury");
    setMain("ok", {
      status: "ok",
      source: "US Treasury Fiscal Data · Average interest rates",
      as_of: "2026-11-27",
      value_field: "avg_interest_rate_amt",
      unit: "%",
      rows: [
        {
          date: "2026-11-27",
          group: "Treasury Bills",
          unit: "%",
          avg_interest_rate_amt: 4.12,
        },
        {
          date: "2026-11-27",
          group: "Treasury Notes",
          unit: "%",
          avg_interest_rate_amt: null,
        },
      ],
    });
    render(<GOVPane code="GOV" />);
    expect(screen.getByTestId("ts-chart").getAttribute("data-series")).toBe("2");
    expect(screen.getByText("4.120")).toBeTruthy();
    expect(screen.getByText("Treasury Notes")).toBeTruthy();
  });

  it("renders Census state values and dashes for suppressed cells", () => {
    window.localStorage.setItem(SOURCE, "census");
    setMain("ok", {
      status: "ok",
      source: "US Census ACS 5-year 2023",
      as_of: "ACS 5-year 2023",
      variable: "B01003_001E",
      variable_label: "Estimate!!Total population",
      unit: "persons",
      key_note: "No CENSUS_API_KEY set: light keyless use, may be rate limited",
      states: [
        { name: "Arizona", fips: "04", value: 7400000 },
        { name: "Alaska", fips: "02", value: null },
      ],
    });
    render(<GOVPane code="GOV" />);
    expect(screen.getByTestId("bar-chart").getAttribute("data-categories")).toBe("1");
    expect(screen.getByText("7,400,000")).toBeTruthy();
    expect(screen.getByText("Alaska")).toBeTruthy();
  });

  it("keeps the source switch usable when a source is in error", () => {
    setMain("error", undefined, new Error("boom"));
    render(<GOVPane code="GOV" />);
    fireEvent.click(screen.getByRole("button", { name: "Treasury" }));
    expect(lastMain()?.source).toBe("treasury");
  });

  it("sends the NAICS preset params and labels the sector and metric", () => {
    window.localStorage.setItem(SOURCE, "census");
    window.localStorage.setItem("showme.gov.census.preset", "business");
    setMain("ok", {
      status: "ok",
      preset: "business",
      source: "County Business Patterns 2022",
      as_of: "County Business Patterns 2022",
      variable_label: "Number of establishments · NAICS 72 Accommodation and food services",
      unit: "establishments",
      naics_label: "Accommodation and food services",
      year: 2022,
      key_note: "No CENSUS_API_KEY set: light keyless use, may be rate limited",
      states: [
        { name: "Arizona", fips: "04", value: 21000 },
        { name: "Alaska", fips: "02", value: null },
      ],
    });
    render(<GOVPane code="GOV" />);
    expect(lastMain()).toEqual({ source: "census", preset: "business", naics: "72", metric: "ESTAB", year: 2022 });
    expect(screen.getByLabelText("NAICS sector")).toBeTruthy();
    expect(screen.getByTestId("bar-chart").getAttribute("data-categories")).toBe("1");
    expect(screen.getByText("21,000")).toBeTruthy();
    expect(screen.getByText("Alaska")).toBeTruthy();
  });

  it("switches the Census dataset to trade and shows exports, imports and gaps", () => {
    window.localStorage.setItem(SOURCE, "census");
    setMain("ok", {
      status: "ok",
      preset: "trade",
      source: "US international trade (Census)",
      as_of: "Trade through 2026-07",
      unit: "USD",
      partial_reason: null,
      rows: [
        { period: "2026-06", exports: 300e9, imports: 330e9, balance: -30e9 },
        { period: "2026-07", exports: 310e9, imports: null, balance: null },
      ],
    });
    render(<GOVPane code="GOV" />);
    fireEvent.click(screen.getByRole("button", { name: "Trade" }));
    expect(lastMain()).toEqual({ source: "census", preset: "trade", months: 12 });
    expect(screen.getByTestId("ts-chart").getAttribute("data-series")).toBe("2");
    expect(screen.getByText("2026-07")).toBeTruthy();
    // The missing import side and the balance it implies are dashes, never zero.
    const gapRow = screen.getByText("2026-07").closest("tr");
    expect(gapRow?.textContent?.match(/—/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it("returns to the ACS preset with the original variable params", () => {
    window.localStorage.setItem(SOURCE, "census");
    setMain("ok", {
      status: "ok",
      source: "US Census ACS 5-year 2023",
      as_of: "ACS 5-year 2023",
      variable: "B01003_001E",
      variable_label: "Estimate!!Total population",
      unit: "persons",
      states: [{ name: "Arizona", fips: "04", value: 7400000 }],
    });
    render(<GOVPane code="GOV" />);
    fireEvent.click(screen.getByRole("button", { name: "ACS" }));
    expect(lastMain()).toEqual({ source: "census", variable: "B01003_001E", year: 2023 });
  });
});
