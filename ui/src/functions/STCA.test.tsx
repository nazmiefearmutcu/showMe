/**
 * STCA pane: named states, gap rendering, the series controls that feed the
 * request, and the vector finder that hands a vector back to the series tab.
 *
 * useFunction is mocked per call (the finder and the series share one pane), and
 * TimeSeriesChart is replaced by a stub so the test checks what the pane passes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { STCAPane } from "./STCA";

interface Fn {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown } | undefined;
  error?: Error | null;
}

const seriesFn: Fn = { state: "idle" };
const findFn: Fn = { state: "idle" };
const cubeFn: Fn = { state: "idle" };
const tableFn: Fn = { state: "idle" };
const calls: { mode: string; params: Record<string, unknown>; enabled: boolean }[] = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown>; enabled?: boolean }) => {
    const params = args.params ?? {};
    calls.push({
      mode: String(params.mode ?? ""),
      params,
      enabled: args.enabled !== false,
    });
    const source =
      params.mode === "find"
        ? findFn
        : params.mode === "cube"
          ? cubeFn
          : params.mode === "series" && params.table !== undefined
            ? tableFn
            : seriesFn;
    return {
      state: source.state,
      data: source.data,
      error: source.error ?? null,
      refetch: vi.fn(),
    };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    TimeSeriesChart: (props: { series: { points: { v: number | null }[] }[] }) =>
      createElement("div", {
        "data-testid": "stca-chart",
        "data-count": String(props.series.length),
        "data-points": props.series.map((s) => s.points.length).join(","),
      }),
  };
});

function setSeries(next: Fn) {
  seriesFn.state = next.state;
  seriesFn.data = next.data;
  seriesFn.error = next.error ?? null;
}

function setFind(next: Fn) {
  findFn.state = next.state;
  findFn.data = next.data;
  findFn.error = next.error ?? null;
}

function okPayload(overrides: Record<string, unknown> = {}) {
  return {
    status: "ok",
    data_state: "ok",
    reason: null,
    series: {
      title: "Canada CPI, all-items",
      unit: "index",
      observations: [
        { date: "2024-01-01", value: 160.1 },
        { date: "2024-02-01", value: null },
        { date: "2024-03-01", value: 160.8 },
      ],
    },
    rows: [
      { date: "2024-03-01", value: 160.8 },
      { date: "2024-02-01", value: null },
      { date: "2024-01-01", value: 160.1 },
    ],
    cards: [
      { key: "latest", label: "Latest", value: 160.8, unit: "index", as_of: "2024-03-01" },
      {
        key: "change",
        label: "Change vs previous",
        value: 0.7,
        unit: "index",
        as_of: "2024-01-01",
      },
      {
        key: "yoy",
        label: "Change vs year earlier",
        value: null,
        pct: null,
        unit: "index",
        as_of: null,
      },
    ],
    as_of: "2024-03-01",
    source: "Statistics Canada (WDS)",
    vector: "v41690973",
    table: "18-10-0004",
    coordinate: "1.1.0.0.0.0.0.0.0.0",
    cube_title: "Consumer Price Index, monthly",
    members: [{ dimension: "Geography", member: "Canada" }],
    province: null,
    province_options: [],
    next_actions: [],
    ...overrides,
  };
}

function okSeries(overrides: Record<string, unknown> = {}) {
  return { data: { data: okPayload(overrides) } };
}

beforeEach(() => {
  calls.length = 0;
  localStorage.clear();
  setSeries({ state: "idle" });
  setFind({ state: "idle" });
});

afterEach(() => {
  cleanup();
});

function lastSeriesCall() {
  return [...calls].reverse().find((c) => c.mode === "series");
}

describe("STCA pane states", () => {
  it("shows a skeleton while the series loads and no table", () => {
    setSeries({ state: "loading" });
    render(<STCAPane code="STCA" />);
    expect(
      screen.queryByRole("table", { name: "Statistics Canada observations" }),
    ).toBeNull();
  });

  it("renders the series with its table and vector identifiers", () => {
    setSeries({ state: "ok", ...okSeries() });
    render(<STCAPane code="STCA" />);
    const identifiers = screen.getByLabelText("Table and vector identifiers");
    expect(identifiers.textContent).toContain("v41690973");
    expect(identifiers.textContent).toContain("18-10-0004");
    expect(screen.getByTestId("stca-chart").getAttribute("data-count")).toBe("1");
    expect(screen.getByTestId("stca-chart").getAttribute("data-points")).toBe("3");
    const table = screen.getByRole("table", { name: "Statistics Canada observations" });
    expect(table.textContent).toContain("160.8");
  });

  it("shows a missing period as an em dash, never zero", () => {
    setSeries({ state: "ok", ...okSeries() });
    render(<STCAPane code="STCA" />);
    const row = screen.getByText("2024-02-01").closest("tr");
    expect(row?.textContent).toContain("—");
    expect(row?.textContent).not.toMatch(/\b0\b/);
  });

  it("states the cards' missing value as no value in the window", () => {
    setSeries({ state: "ok", ...okSeries() });
    render(<STCAPane code="STCA" />);
    expect(screen.getAllByText("no value in window").length).toBeGreaterThan(0);
  });

  it("names a provider outage with the backend reason and no values", () => {
    setSeries({
      state: "ok",
      data: {
        data: {
          status: "provider_unavailable",
          data_state: "provider_unavailable",
          reason: "Statistics Canada answered FAILURE",
          series: null,
          rows: [],
          cards: [],
          next_actions: ["Try again later."],
        },
      },
    });
    render(<STCAPane code="STCA" />);
    expect(screen.getByText("Statistics Canada unavailable")).toBeTruthy();
    expect(screen.getByText("Statistics Canada answered FAILURE")).toBeTruthy();
    expect(
      screen.queryByRole("table", { name: "Statistics Canada observations" }),
    ).toBeNull();
  });

  it("names an input error so the user can fix the choice", () => {
    setSeries({
      state: "ok",
      data: {
        data: {
          status: "input_error",
          data_state: "input_error",
          reason: "'Ontario' is not in this series",
          series: null,
          rows: [],
          cards: [],
          next_actions: ["Pick one of: Canada."],
        },
      },
    });
    render(<STCAPane code="STCA" />);
    expect(screen.getByText("Check the series choice")).toBeTruthy();
  });

  it("renders a function error with its message", () => {
    setSeries({ state: "error", error: new Error("boom") });
    render(<STCAPane code="STCA" />);
    expect(screen.getByText("Function error")).toBeTruthy();
    expect(screen.getByText("boom")).toBeTruthy();
  });
});

describe("STCA series controls", () => {
  it("sends the chosen preset and window to the backend", () => {
    setSeries({ state: "ok", ...okSeries() });
    render(<STCAPane code="STCA" />);
    fireEvent.click(screen.getByRole("radio", { name: "5Y" }));
    expect(lastSeriesCall()?.params).toEqual({
      mode: "series",
      preset: "statcan-gdp",
      date_range: "5Y",
    });
  });

  it("switches topic to the topic's first series", () => {
    setSeries({ state: "ok", ...okSeries() });
    render(<STCAPane code="STCA" />);
    fireEvent.click(screen.getByRole("radio", { name: "Housing starts" }));
    expect(lastSeriesCall()?.params.preset).toBe("statcan-housing-starts");
  });

  it("offers provinces only for a series that carries them", () => {
    setSeries({ state: "ok", ...okSeries() });
    render(<STCAPane code="STCA" />);
    fireEvent.click(screen.getByRole("radio", { name: "CPI" }));
    const province = screen.getByRole("combobox", {
      name: "Province",
    }) as HTMLSelectElement;
    expect(province.disabled).toBe(true);
    expect(lastSeriesCall()?.params.province).toBeUndefined();
  });

  it("sends the chosen province for the provincial GDP series", () => {
    setSeries({ state: "ok", ...okSeries() });
    render(<STCAPane code="STCA" />);
    fireEvent.click(screen.getByRole("radio", { name: "GDP" }));
    const series = screen.getByRole("combobox", { name: "Series" }) as HTMLSelectElement;
    fireEvent.change(series, { target: { value: "statcan-gdp-provincial" } });
    const province = screen.getByRole("combobox", {
      name: "Province",
    }) as HTMLSelectElement;
    expect(province.disabled).toBe(false);
    fireEvent.change(province, { target: { value: "Ontario" } });
    expect(lastSeriesCall()?.params).toEqual({
      mode: "series",
      preset: "statcan-gdp-provincial",
      date_range: "10Y",
      province: "Ontario",
    });
  });
});

describe("STCA vector finder", () => {
  it("does not search until the query names a table and a member", () => {
    render(<STCAPane code="STCA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Vector finder" }));
    const search = screen.getByRole("button", { name: "Search" }) as HTMLButtonElement;
    expect(search.disabled).toBe(true);
    expect(screen.getByText("Search a table")).toBeTruthy();
  });

  it("runs the finder and charts a chosen vector on the series tab", () => {
    setFind({
      state: "ok",
      data: {
        data: {
          status: "ok",
          data_state: "ok",
          results: [
            {
              id: "v65201211",
              title: "GDP: Geography = Ontario",
              dataset: "36-10-0104",
              coordinate: "2.1.0.0.0.0.0.0.0.0",
            },
          ],
          count: 1,
          note: "Each row sets one matching member.",
        },
      },
    });
    setSeries({ state: "ok", ...okSeries() });
    render(<STCAPane code="STCA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Vector finder" }));
    fireEvent.change(
      screen.getByRole("textbox", { name: "Table number and member words" }),
      {
        target: { value: "36-10-0104 Ontario" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    const findCall = [...calls].reverse().find((c) => c.mode === "find");
    expect(findCall?.params).toEqual({ mode: "find", query: "36-10-0104 Ontario" });
    expect(findCall?.enabled).toBe(true);
    expect(
      screen.getByRole("table", { name: "Vector finder results" }).textContent,
    ).toContain("v65201211");
    fireEvent.click(screen.getByRole("button", { name: "Chart v65201211" }));
    expect(lastSeriesCall()?.params).toEqual({
      mode: "series",
      vector: "v65201211",
      date_range: "10Y",
    });
    expect(screen.getByRole("status").textContent).toContain("v65201211");
  });

  it("states an unresolved search as no vector matched", () => {
    setFind({
      state: "ok",
      data: {
        data: {
          status: "empty",
          data_state: "empty",
          reason: "no vector matched 'Atlantis'",
          results: [],
          count: 0,
        },
      },
    });
    render(<STCAPane code="STCA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Vector finder" }));
    fireEvent.change(
      screen.getByRole("textbox", { name: "Table number and member words" }),
      {
        target: { value: "36-10-0104 Atlantis" },
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(screen.getByText("No vector matched")).toBeTruthy();
  });
});

function setCube(next: Fn) {
  cubeFn.state = next.state;
  cubeFn.data = next.data;
  cubeFn.error = next.error ?? null;
}

function setTable(next: Fn) {
  tableFn.state = next.state;
  tableFn.data = next.data;
  tableFn.error = next.error ?? null;
}

const LFS_CUBE = {
  status: "ok",
  data_state: "ok",
  reason: null,
  table: "14-10-0287",
  cube_title: "Labour force characteristics by sex and age group, monthly",
  dimensions: [
    {
      position: 1,
      name: "Geography",
      members: [
        { id: 1, name: "Canada" },
        { id: 2, name: "Ontario" },
      ],
    },
    {
      position: 2,
      name: "Sex",
      members: [
        { id: 1, name: "Both sexes" },
        { id: 2, name: "Males" },
        { id: 3, name: "Females" },
      ],
    },
  ],
  truncated: false,
  next_actions: [],
};

describe("STCA table filters", () => {
  beforeEach(() => {
    setCube({ state: "idle" });
    setTable({ state: "idle" });
  });

  it("asks for a table number before any table is loaded", () => {
    render(<STCAPane code="STCA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Table filters" }));
    expect(screen.getByText("Choose a table")).toBeTruthy();
    expect(calls.filter((c) => c.mode === "cube" && c.enabled)).toHaveLength(0);
  });

  it("an invalid table number shows a message and never calls the cube", () => {
    render(<STCAPane code="STCA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Table filters" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Statistics Canada table number" }), {
      target: { value: "gdp" },
    });
    fireEvent.submit(screen.getByRole("form", { name: "Open a table" }));
    expect(screen.getByRole("alert").textContent).toContain("8-digit table number");
    expect(calls.filter((c) => c.mode === "cube" && c.enabled)).toHaveLength(0);
  });

  it("a table number loads its dimensions as member pickers", () => {
    setCube({ state: "ok", data: { data: LFS_CUBE } });
    render(<STCAPane code="STCA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Table filters" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Statistics Canada table number" }), {
      target: { value: "14100287" },
    });
    fireEvent.submit(screen.getByRole("form", { name: "Open a table" }));
    const cubeCall = [...calls].reverse().find((c) => c.mode === "cube" && c.enabled);
    expect(cubeCall?.params).toEqual({ mode: "cube", table: "14-10-0287" });
    const sex = screen.getByRole("combobox", { name: "Sex member" }) as HTMLSelectElement;
    expect([...sex.options].map((o) => o.value)).toEqual(["", "Both sexes", "Males", "Females"]);
    expect(sex.options[0].textContent).toBe("First: Both sexes");
  });

  it("choosing a member requests the table series with that filter and names the defaults", () => {
    setCube({ state: "ok", data: { data: LFS_CUBE } });
    setTable({
      state: "ok",
      data: {
        data: {
          ...okPayload({ table: "14-10-0287", vector: "v2025", table_mode: true }),
          defaults: [{ dimension: "Geography", member: "Canada" }],
          filters: [{ dimension: "Sex", member: "Females" }],
        },
      },
    });
    render(<STCAPane code="STCA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Table filters" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Statistics Canada table number" }), {
      target: { value: "14-10-0287" },
    });
    fireEvent.submit(screen.getByRole("form", { name: "Open a table" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Sex member" }), {
      target: { value: "Females" },
    });
    const seriesCall = [...calls].reverse().find((c) => c.mode === "series" && c.params.table !== undefined);
    expect(seriesCall?.params).toEqual({
      mode: "series",
      table: "14-10-0287",
      date_range: "10Y",
      filters: "Sex = Females",
    });
    expect(screen.getByTestId("stca-chart")).toBeTruthy();
    expect(screen.getByText(/Not filtered, first member used: Geography = Canada/)).toBeTruthy();
  });

  it("a cube the provider cannot give is a named state, not a chart", () => {
    setCube({
      state: "ok",
      data: {
        data: {
          status: "provider_unavailable",
          data_state: "provider_unavailable",
          reason: "Statistics Canada did not answer",
          next_actions: ["Try again later."],
        },
      },
    });
    render(<STCAPane code="STCA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Table filters" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Statistics Canada table number" }), {
      target: { value: "14-10-0287" },
    });
    fireEvent.submit(screen.getByRole("form", { name: "Open a table" }));
    expect(screen.getByText("Statistics Canada unavailable")).toBeTruthy();
    expect(screen.queryByTestId("stca-chart")).toBeNull();
  });
});

describe("STCA honesty on long tables and the footer", () => {
  it("says when the observations table shows only the latest periods", () => {
    const rows = Array.from({ length: 130 }, (_, i) => ({
      date: `${2014 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}-01`,
      value: 100 + i,
    }));
    setSeries({ state: "ok", ...okSeries({ rows: [...rows].reverse() }) });
    render(<STCAPane code="STCA" />);
    expect(screen.getByRole("note").textContent).toContain("Showing the latest 120 of 130 periods");
    const table = screen.getByRole("table", { name: "Statistics Canada observations" });
    expect(table.querySelectorAll("tbody tr").length).toBe(120);
  });

  it("does not claim a note when every period is shown", () => {
    setSeries({ state: "ok", ...okSeries() });
    render(<STCAPane code="STCA" />);
    expect(screen.queryByText(/Showing the latest/)).toBeNull();
  });

  it("the footer does not show the last series while the finder tab is open", () => {
    setSeries({ state: "ok", ...okSeries() });
    render(<STCAPane code="STCA" />);
    expect(screen.getAllByText("v41690973").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("tab", { name: "Vector finder" }));
    expect(screen.queryByText("v41690973")).toBeNull();
  });

  it("a truncated cube says each dimension lists only its first members", () => {
    setCube({ state: "ok", data: { data: { ...LFS_CUBE, truncated: true } } });
    render(<STCAPane code="STCA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Table filters" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Statistics Canada table number" }), {
      target: { value: "14100287" },
    });
    fireEvent.submit(screen.getByRole("form", { name: "Open a table" }));
    expect(screen.getByText(/first 300 members/)).toBeTruthy();
  });

  it("a complete cube shows no member cap note", () => {
    setCube({ state: "ok", data: { data: LFS_CUBE } });
    render(<STCAPane code="STCA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Table filters" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Statistics Canada table number" }), {
      target: { value: "14100287" },
    });
    fireEvent.submit(screen.getByRole("form", { name: "Open a table" }));
    expect(screen.queryByText(/first 300 members/)).toBeNull();
  });
});
