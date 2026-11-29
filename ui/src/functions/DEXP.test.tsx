/**
 * DEXP pane — behaviour and honesty tests.
 *
 * `useFunction` is mocked: each call is answered from a fixture chosen by its
 * params, and payloads are memoised per request so the pane sees stable data
 * the way the real hook does. The viz kit's chart is replaced by a stub that
 * reports which series it was handed. Storage is cleared before each test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { DEXP } from "./DEXP";

const h = vi.hoisted(() => ({
  calls: [] as Record<string, unknown>[],
  respond: (
    _params: Record<string, unknown>,
  ): { state: string; data?: unknown; error?: unknown } => ({ state: "idle" }),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown>; enabled?: boolean }) => {
    if (args.enabled === false)
      return { state: "idle", data: undefined, error: null, refetch: () => {} };
    const params = args.params ?? {};
    h.calls.push(params);
    const r = h.respond(params);
    return { state: r.state, data: r.data, error: r.error ?? null, refetch: () => {} };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    TimeSeriesChart: (props: {
      series: { id: string; axis?: string; points: { v: number | null }[] }[];
    }) =>
      createElement("div", {
        "data-testid": "dexp-chart",
        "data-count": String(props.series.length),
        "data-axes": props.series.map((s) => s.axis ?? "left").join(","),
        "data-points": props.series.map((s) => s.points.length).join(","),
      }),
  };
});

const memo = new Map<string, unknown>();
function cached<T>(key: string, make: () => T): T {
  if (!memo.has(key)) memo.set(key, make());
  return memo.get(key) as T;
}

const DGS10_OBS = [
  { date: "2024-01-01", value: 4.0 },
  { date: "2024-02-01", value: null },
  { date: "2024-03-01", value: 4.4 },
];

function fetchPayload(params: Record<string, unknown>) {
  const provider = String(params.provider);
  const seriesId = String(params.series_id);
  if (provider === "eia") {
    return {
      data_state: "key_missing",
      reason: "EIA_API_KEY is not set, so EIA series cannot be fetched.",
      next_actions: ["Set EIA_API_KEY to enable this source."],
      series: null,
      cards: [],
    };
  }
  if (seriesId === "DGS10" || seriesId === "DGS10-TEST") {
    return {
      data_state: "ok",
      source: "FRED (fredgraph CSV)",
      as_of: "2024-03-01",
      source_mode: "live",
      series: {
        id: seriesId,
        title: "10-year Treasury",
        unit: "%",
        observations: DGS10_OBS,
      },
      cards: [
        { key: "latest", label: "Latest", value: 4.4, unit: "%", as_of: "2024-03-01" },
        {
          key: "change",
          label: "Change vs previous",
          value: 0.4,
          unit: "%",
          as_of: "2024-01-01",
        },
        {
          key: "yoy",
          label: "Change vs year earlier",
          value: null,
          pct: null,
          unit: "%",
          as_of: null,
        },
      ],
    };
  }
  if (provider === "worldbank") {
    return {
      data_state: "ok",
      source: "World Bank indicators",
      as_of: "2023-01-01",
      series: {
        id: seriesId,
        title: "GDP (current US$)",
        unit: "current US$",
        observations: [{ date: "2023-01-01", value: 2.5e13 }],
      },
      cards: [
        {
          key: "latest",
          label: "Latest",
          value: 2.5e13,
          unit: "current US$",
          as_of: "2023-01-01",
        },
      ],
    };
  }
  return {
    data_state: "ok",
    source: "FRED (fredgraph CSV)",
    as_of: "2024-01-01",
    series: {
      id: seriesId,
      title: seriesId,
      unit: "%",
      observations: [{ date: "2024-01-01", value: 1 }],
    },
    cards: [{ key: "latest", label: "Latest", value: 1, unit: "%", as_of: "2024-01-01" }],
  };
}

const PROVIDERS = {
  providers: [
    {
      code: "dbnomics",
      label: "DBnomics",
      key_required: false,
      key_present: false,
      searchable: true,
    },
    {
      code: "fred",
      label: "FRED",
      key_required: false,
      key_present: false,
      searchable: true,
    },
    {
      code: "eia",
      label: "US EIA",
      key_required: true,
      key_present: false,
      searchable: false,
    },
    {
      code: "worldbank",
      label: "World Bank indicators",
      key_required: false,
      key_present: false,
      searchable: true,
    },
  ],
};

const WB_COUNTRIES = [
  {
    iso3: "USA",
    iso2: "US",
    name: "United States",
    region: "North America",
    income_level: "High income",
    aggregate: false,
  },
  {
    iso3: "DEU",
    iso2: "DE",
    name: "Germany",
    region: "Europe & Central Asia",
    income_level: "High income",
    aggregate: false,
  },
  {
    iso3: "WLD",
    iso2: "1W",
    name: "World",
    region: "Aggregates",
    income_level: "Aggregates",
    aggregate: true,
  },
];

const PRESETS = {
  presets: [
    {
      key: "fred-dgs10",
      group: "US rates",
      label: "10-year Treasury yield",
      provider: "fred",
      series_id: "DGS10",
      unit: "%",
      options: {},
    },
    {
      key: "wb-gdp",
      group: "World Bank",
      label: "GDP, United States",
      provider: "worldbank",
      series_id: "NY.GDP.MKTP.CD",
      unit: "current US$",
      options: { country: "USA" },
    },
  ],
};

function respond(params: Record<string, unknown>) {
  const key = JSON.stringify(params);
  return cached(key, () => {
    switch (params.mode) {
      case "providers":
        return { state: "ok", data: { data: PROVIDERS } };
      case "presets":
        return { state: "ok", data: { data: PRESETS } };
      case "fetch":
        return { state: "ok", data: { data: fetchPayload(params) } };
      case "countries": {
        const q = String(params.query ?? "").toLowerCase();
        const results = WB_COUNTRIES.filter(
          (c) => !q || `${c.iso3} ${c.name}`.toLowerCase().includes(q),
        );
        return {
          state: "ok",
          data: {
            data: {
              data_state: results.length ? "ok" : "empty",
              results,
              source: "World Bank indicators",
              reason: results.length ? null : "no country matched",
            },
          },
        };
      }
      case "rank":
        return {
          state: "ok",
          data: {
            data: {
              data_state: "ok",
              country: String(params.country),
              latest: { year: "2023", value: 80000, unit: null, date: "2023-01-01" },
              rank: 1,
              of: 3,
              order: "highest value is rank 1",
              source: "World Bank indicators",
              as_of: "2023-01-01",
            },
          },
        };
      case "search":
        return {
          state: "ok",
          data: {
            data: {
              data_state: "ok",
              results: [
                {
                  id: "IMF/IFS/M.US.PCPI_IX",
                  title: "Consumer prices, United States",
                  provider: "IMF",
                  dataset: "IFS",
                  series_id: "M.US.PCPI_IX",
                  frequency: "monthly",
                  unit: "index",
                },
              ],
              source: "DBnomics",
            },
          },
        };
      case "datasets":
        if (!params.dbn_provider) {
          return {
            state: "ok",
            data: {
              data: {
                level: "providers",
                rows: [{ code: "IMF", name: "International Monetary Fund" }],
              },
            },
          };
        }
        if (!params.dbn_dataset) {
          return {
            state: "ok",
            data: {
              data: {
                level: "datasets",
                rows: [
                  {
                    id: "IMF/IFS",
                    code: "IFS",
                    name: "International Financial Statistics",
                    provider: "IMF",
                  },
                ],
              },
            },
          };
        }
        return {
          state: "ok",
          data: {
            data: {
              level: "series",
              rows: [
                {
                  id: "IMF/IFS/M.US.PCPI_IX",
                  title: "Consumer prices, United States",
                  series_id: "M.US.PCPI_IX",
                  frequency: "monthly",
                },
              ],
            },
          },
        };
      default:
        return { state: "idle" };
    }
  });
}

function fetchCalls() {
  return h.calls.filter((p) => p.mode === "fetch");
}

beforeEach(() => {
  localStorage.clear();
  memo.clear();
  h.calls.length = 0;
  h.respond = respond;
});

afterEach(() => {
  cleanup();
});

function openTab(name: string) {
  fireEvent.click(screen.getByRole("tab", { name }));
}

describe("DEXP pane", () => {
  it("adds a preset, draws the chart and shows cards with gaps as dashes", async () => {
    render(<DEXP code="DEXP" />);
    openTab("Presets");
    fireEvent.click(screen.getByRole("button", { name: "Add 10-year Treasury yield" }));

    await waitFor(() => expect(screen.getByTestId("dexp-chart")).toBeInTheDocument());
    expect(screen.getByTestId("dexp-chart")).toHaveAttribute("data-count", "1");
    expect(
      fetchCalls().some(
        (p) => p.provider === "fred" && p.series_id === "DGS10" && p.date_range === "10Y",
      ),
    ).toBe(true);

    const cards = screen.getByLabelText("Latest values");
    expect(within(cards).getByText("4.4 %")).toBeInTheDocument();
    expect(within(cards).getByText("+0.4")).toBeInTheDocument();
    expect(
      within(cards).getByText("no year-earlier value within 45 days"),
    ).toBeInTheDocument();

    const table = screen.getByRole("table");
    const gapRow = within(table).getByText("2024-02-01").closest("tr");
    expect(gapRow).not.toBeNull();
    const cells = within(gapRow as HTMLElement).getAllByRole("cell");
    expect(cells[1]).toHaveTextContent("—");
    expect(cells[1]).not.toHaveTextContent("0");
  });

  it("names a missing key and its next action, and draws no chart for that series", async () => {
    render(<DEXP code="DEXP" />);
    fireEvent.change(screen.getByLabelText("Data source"), { target: { value: "eia" } });
    fireEvent.change(screen.getByLabelText("Series id"), {
      target: { value: "NG.RNGC1.D.US-1.A" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add by id" }));

    expect(await screen.findByText(/EIA_API_KEY is not set/)).toBeInTheDocument();
    expect(screen.getByText(/Set EIA_API_KEY to enable this source/)).toBeInTheDocument();
    expect(screen.queryByTestId("dexp-chart")).not.toBeInTheDocument();
  });

  it("stops at eight series and says why", async () => {
    render(<DEXP code="DEXP" />);
    const input = screen.getByLabelText("Series id");
    const add = screen.getByRole("button", { name: "Add by id" });
    for (let i = 1; i <= 8; i += 1) {
      fireEvent.change(input, { target: { value: `SER${i}` } });
      fireEvent.click(add);
    }
    expect(await screen.findByText("8 of 8 series")).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "SER9" } });
    expect(add).toBeDisabled();
    expect(
      screen.getByRole("list", { name: "Selected series" }).querySelectorAll("li"),
    ).toHaveLength(8);
  });

  it("moves focus to the series search when the slash key is pressed", () => {
    render(<DEXP code="DEXP" />);
    openTab("Search");
    const search = screen.getByLabelText("Search series");
    fireEvent.keyDown(document.body, { key: "/" });
    expect(document.activeElement).toBe(search);
  });

  it("ignores the slash key while another input has focus", () => {
    render(<DEXP code="DEXP" />);
    const seriesId = screen.getByLabelText("Series id");
    seriesId.focus();
    fireEvent.keyDown(seriesId, { key: "/" });
    expect(document.activeElement).toBe(seriesId);
  });

  it("walks DBnomics from provider to dataset to series and adds one", async () => {
    render(<DEXP code="DEXP" />);
    openTab("Browse");
    fireEvent.click(
      await screen.findByRole("button", { name: /International Monetary Fund/ }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /International Financial Statistics/ }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Add Consumer prices, United States" }),
    );

    await waitFor(() =>
      expect(
        fetchCalls().some(
          (p) => p.provider === "dbnomics" && p.series_id === "IMF/IFS/M.US.PCPI_IX",
        ),
      ).toBe(true),
    );
    expect(screen.getByRole("list", { name: "Selected series" })).toHaveTextContent(
      "Consumer prices, United States",
    );
  });

  it("does not search for a single character and searches after a pause", async () => {
    render(<DEXP code="DEXP" />);
    fireEvent.change(screen.getByLabelText("Search series"), { target: { value: "c" } });
    expect(screen.getByText("Type at least two characters.")).toBeInTheDocument();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    expect(h.calls.some((p) => p.mode === "search")).toBe(false);

    fireEvent.change(screen.getByLabelText("Search series"), { target: { value: "cpi" } });
    expect(await screen.findByText("Consumer prices, United States")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Search results" })).toHaveTextContent(
      "Consumer prices, United States",
    );
    expect(h.calls.some((p) => p.mode === "search" && p.query === "cpi")).toBe(true);
  });

  it("saves a selection to this browser and loads it back", async () => {
    render(<DEXP code="DEXP" />);
    openTab("Presets");
    fireEvent.click(screen.getByRole("button", { name: "Add 10-year Treasury yield" }));
    await waitFor(() => expect(screen.getByTestId("dexp-chart")).toBeInTheDocument());

    openTab("Saved sets");
    fireEvent.change(screen.getByLabelText("Saved set name"), {
      target: { value: "Rates" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save set" }));
    const stored = JSON.parse(localStorage.getItem("showme.dexp-sets") ?? "[]") as {
      name: string;
    }[];
    expect(stored.map((s) => s.name)).toEqual(["Rates"]);

    fireEvent.click(screen.getByRole("button", { name: "Remove 10-year Treasury yield" }));
    expect(screen.getByText("No series selected")).toBeInTheDocument();

    openTab("Saved sets");
    fireEvent.click(screen.getByRole("button", { name: "Load" }));
    expect(screen.getByRole("list", { name: "Selected series" })).toHaveTextContent(
      "10-year Treasury yield",
    );
  });

  it("puts a series in a different unit on the right axis, and Single keeps one axis", async () => {
    render(<DEXP code="DEXP" />);
    openTab("Presets");
    fireEvent.click(screen.getByRole("button", { name: "Add 10-year Treasury yield" }));
    fireEvent.click(screen.getByRole("button", { name: "Add GDP, United States" }));

    await waitFor(() =>
      expect(screen.getByTestId("dexp-chart")).toHaveAttribute("data-count", "2"),
    );
    expect(screen.getByTestId("dexp-chart")).toHaveAttribute("data-axes", "left,right");

    fireEvent.click(screen.getByRole("button", { name: "Single" }));
    expect(screen.getByTestId("dexp-chart")).toHaveAttribute("data-axes", "left,left");
  });

  it("shows the source and as-of in the footer when data is drawn", async () => {
    render(<DEXP code="DEXP" />);
    openTab("Presets");
    fireEvent.click(screen.getByRole("button", { name: "Add 10-year Treasury yield" }));
    await waitFor(() => expect(screen.getByTestId("dexp-chart")).toBeInTheDocument());
    const footer = screen.getByText("sources").closest("footer") ?? document.body;
    expect(footer).toHaveTextContent("FRED (fredgraph CSV)");
    expect(footer).toHaveTextContent("2024-03-01");
  });

  it("adds a FRED search answered by the DBnomics mirror as that DBnomics path, and says so", async () => {
    localStorage.setItem("showme.dexp-provider", "fred");
    const base = h.respond;
    h.respond = (params) => {
      if (params.mode === "search" && params.provider === "fred") {
        return {
          state: "ok",
          data: {
            data: {
              data_state: "ok",
              note: "FRED_API_KEY is not set: showing the DBnomics FRED mirror (provider FED) instead",
              truncated: false,
              results: [
                {
                  id: "FED/H15/RIFLGFCY10_N.B",
                  title: "10-year Treasury (mirror)",
                  provider: "dbnomics",
                  dataset: "H15",
                  series_id: "FED/H15/RIFLGFCY10_N.B",
                  unit: "%",
                },
              ],
            },
          },
        };
      }
      return base(params);
    };
    render(<DEXP code="DEXP" />);
    fireEvent.change(screen.getByLabelText("Search series"), {
      target: { value: "treasury" },
    });
    expect(await screen.findByText(/FRED_API_KEY is not set/)).toBeInTheDocument();
    fireEvent.click(
      await screen.findByRole("button", { name: "Add 10-year Treasury (mirror)" }),
    );

    await waitFor(() =>
      expect(
        fetchCalls().some(
          (p) => p.provider === "dbnomics" && p.series_id === "FED/H15/RIFLGFCY10_N.B",
        ),
      ).toBe(true),
    );
    expect(
      fetchCalls().some(
        (p) => p.provider === "fred" && p.series_id === "FED/H15/RIFLGFCY10_N.B",
      ),
    ).toBe(false);
  });

  it("says when a search is cut short", async () => {
    const base = h.respond;
    h.respond = (params) => {
      if (params.mode === "search") {
        return {
          state: "ok",
          data: {
            data: {
              data_state: "ok",
              truncated: true,
              results: [
                { id: "IMF/IFS/A", title: "Series A", provider: "IMF", series_id: "A" },
                { id: "IMF/IFS/B", title: "Series B", provider: "IMF", series_id: "B" },
              ],
            },
          },
        };
      }
      return base(params);
    };
    render(<DEXP code="DEXP" />);
    fireEvent.change(screen.getByLabelText("Search series"), {
      target: { value: "series" },
    });
    expect(await screen.findByText(/Showing the first 2 matches/)).toBeInTheDocument();
  });

  it("does not mark a preset for another country as added when only one country is selected", async () => {
    const base = h.respond;
    h.respond = (params) => {
      if (params.mode === "presets") {
        return {
          state: "ok",
          data: {
            data: {
              presets: [
                {
                  key: "wb-gdp-usa",
                  group: "World Bank",
                  label: "GDP, United States",
                  provider: "worldbank",
                  series_id: "NY.GDP.MKTP.CD",
                  unit: "current US$",
                  options: { country: "USA" },
                },
                {
                  key: "wb-gdp-deu",
                  group: "World Bank",
                  label: "GDP, Germany",
                  provider: "worldbank",
                  series_id: "NY.GDP.MKTP.CD",
                  unit: "current US$",
                  options: { country: "DEU" },
                },
              ],
            },
          },
        };
      }
      return base(params);
    };
    render(<DEXP code="DEXP" />);
    openTab("Presets");
    fireEvent.click(await screen.findByRole("button", { name: "Add GDP, United States" }));
    expect(
      await screen.findByRole("button", { name: "Add GDP, United States" }),
    ).toHaveTextContent("Added");
    expect(screen.getByRole("button", { name: "Add GDP, Germany" })).toBeEnabled();
  });
});

describe("DEXP fifty-year window, World Bank countries and rank", () => {
  it("offers a 50Y window and asks the provider for that span", async () => {
    render(<DEXP code="DEXP" />);
    const range = screen.getByRole("radiogroup", { name: "Date range" });
    fireEvent.click(within(range).getByRole("radio", { name: "50Y" }));
    openTab("Presets");
    fireEvent.click(await screen.findByRole("button", { name: "Add 10-year Treasury yield" }));
    await waitFor(() =>
      expect(fetchCalls().some((p) => p.date_range === "50Y")).toBe(true),
    );
  });

  it("lists World Bank countries, narrows them by name and picks one", async () => {
    render(<DEXP code="DEXP" />);
    fireEvent.change(screen.getByLabelText("Data source"), { target: { value: "worldbank" } });
    const list = await screen.findByRole("list", { name: "World Bank countries" });
    expect(within(list).getByRole("button", { name: "Use Germany (DEU)" })).toBeInTheDocument();
    expect(within(list).getByRole("button", { name: "Use United States (USA)" })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Search World Bank countries"), {
      target: { value: "germ" },
    });
    await waitFor(() =>
      expect(
        within(screen.getByRole("list", { name: "World Bank countries" })).queryByRole("button", {
          name: "Use United States (USA)",
        }),
      ).toBeNull(),
    );
    const germany = within(screen.getByRole("list", { name: "World Bank countries" })).getByRole(
      "button",
      { name: "Use Germany (DEU)" },
    );
    fireEvent.click(germany);
    expect(germany).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByText("DEU", { selector: ".dexp-hint .dexp-row__meta" }),
    ).toBeInTheDocument();
  });

  it("shows the latest World Bank value and rank for the first World Bank series", async () => {
    render(<DEXP code="DEXP" />);
    openTab("Presets");
    fireEvent.click(await screen.findByRole("button", { name: "Add GDP, United States" }));
    const card = await screen.findByLabelText("World Bank latest value and rank");
    await waitFor(() => expect(within(card).getByText("1 of 3")).toBeInTheDocument());
    expect(within(card).getByText(/USA · 2023 · unit not stated/)).toBeInTheDocument();
    expect(
      h.calls.some((p) => p.mode === "rank" && p.series_id === "NY.GDP.MKTP.CD" && p.country === "USA"),
    ).toBe(true);
  });

  it("shows the indicator id on each World Bank search row and says when the unit is not stated", async () => {
    const base = h.respond;
    h.respond = (params) =>
      params.mode === "search" && params.provider === "worldbank"
        ? {
            state: "ok",
            data: {
              data: {
                data_state: "ok",
                source: "World Bank indicators",
                results: [
                  {
                    id: "NY.GDP.MKTP.CD",
                    title: "GDP (current US$)",
                    provider: "worldbank",
                    dataset: "World Development Indicators",
                    series_id: "NY.GDP.MKTP.CD",
                    unit: null,
                  },
                ],
              },
            },
          }
        : base(params);
    render(<DEXP code="DEXP" />);
    fireEvent.change(screen.getByLabelText("Data source"), { target: { value: "worldbank" } });
    fireEvent.change(screen.getByLabelText("Search series"), { target: { value: "gdp" } });
    expect(
      await screen.findByText("World Development Indicators · NY.GDP.MKTP.CD · unit not stated"),
    ).toBeInTheDocument();
  });
});
