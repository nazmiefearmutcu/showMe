/**
 * WBDA pane: the comparison renders with gaps and ranks, a failing country keeps
 * its named state while the others chart, the six-country and year-window limits
 * hold before any request, and the searches feed the chart.
 *
 * useFunction is mocked per request mode; TimeSeriesChart is a stub that reports
 * how many overlay lines it was given.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { WBDAPane } from "./WBDA";

interface Fn {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown } | undefined;
  error?: Error | null;
}

const fns: Record<string, Fn> = {
  series: { state: "idle" },
  indicators: { state: "idle" },
  countries: { state: "idle" },
};
const calls: { mode: string; params: Record<string, unknown>; enabled: boolean }[] = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown>; enabled?: boolean }) => {
    const params = args.params ?? {};
    const mode = String(params.mode ?? "series");
    calls.push({ mode, params, enabled: args.enabled !== false });
    const fn: Fn = fns[mode] ?? (fns.series as Fn);
    return { state: fn.state, data: fn.data, error: fn.error ?? null, refetch: vi.fn() };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    TimeSeriesChart: (props: {
      series: { id: string; points: { v: number | null }[] }[];
      bands?: unknown[];
    }) =>
      createElement("div", {
        "data-testid": "wbda-chart",
        "data-count": String(props.series.length),
        "data-ids": props.series.map((s) => s.id).join(","),
        "data-bands": String(props.bands?.length ?? 0),
      }),
  };
});

const GDP = "NY.GDP.MKTP.CD";

function okSeriesPayload(overrides: Record<string, unknown> = {}) {
  return {
    data: {
      data: {
        status: "ok",
        data_state: "ok",
        reason: null,
        indicator: {
          id: GDP,
          title: "GDP (current US$)",
          unit: null,
          source: "World Bank Indicators API",
        },
        start_year: 2016,
        end_year: 2026,
        countries: [
          {
            iso3: "USA",
            name: "United States",
            data_state: "ok",
            reason: null,
            latest: { date: "2023-01-01", year: 2023, value: 100 },
            rank: { rank: 2, of: 2, year: 2023, value: 100, unit: null },
          },
          {
            iso3: "DEU",
            name: "Germany",
            data_state: "ok",
            reason: null,
            latest: { date: "2022-01-01", year: 2022, value: 80 },
            rank: { rank: 3, of: 3, year: 2022, value: 80, unit: null },
          },
        ],
        series: [
          {
            id: "USA",
            label: "United States",
            unit: null,
            observations: [
              { date: "2023-01-01", value: 100 },
              { date: "2022-01-01", value: 90 },
            ],
          },
          {
            id: "DEU",
            label: "Germany",
            unit: null,
            observations: [
              { date: "2023-01-01", value: null },
              { date: "2022-01-01", value: 80 },
            ],
          },
        ],
        rows: [
          { date: "2023-01-01", year: 2023, values: { USA: 100, DEU: null } },
          { date: "2022-01-01", year: 2022, values: { USA: 90, DEU: 80 } },
        ],
        cards: [
          {
            key: "latest",
            label: "Latest, USA",
            value: 100,
            unit: null,
            as_of: "2023-01-01",
          },
          {
            key: "rank",
            label: "Rank, USA",
            value: 2,
            of: 2,
            unit: null,
            as_of: "2023-01-01",
          },
        ],
        as_of: "2023-01-01",
        source: "World Bank Indicators API",
        next_actions: [],
        ...overrides,
      },
    },
  };
}

function setFn(mode: string, next: Fn) {
  fns[mode] = next;
}

beforeEach(() => {
  calls.length = 0;
  localStorage.clear();
  setFn("series", { state: "idle" });
  setFn("indicators", { state: "idle" });
  setFn("countries", { state: "idle" });
});

afterEach(() => {
  cleanup();
});

function lastCall(mode: string) {
  return [...calls].reverse().find((c) => c.mode === mode);
}

describe("WBDA comparison", () => {
  it("shows the indicator id and each country's latest value and rank", () => {
    setFn("series", { state: "ok", ...okSeriesPayload() });
    render(<WBDAPane code="WBDA" />);
    expect(screen.getByText(GDP, { selector: "strong" })).toBeTruthy();
    const summary = screen.getByRole("region", { name: "Country summary" });
    expect(summary.textContent).toContain("United States");
    expect(summary.textContent).toContain("2 of 2");
    expect(summary.textContent).toContain("3 of 3");
  });

  it("charts one overlay line per country and keeps a missing year as a dash", () => {
    setFn("series", { state: "ok", ...okSeriesPayload() });
    const { container } = render(<WBDAPane code="WBDA" />);
    expect(screen.getByTestId("wbda-chart").getAttribute("data-count")).toBe("2");
    expect(screen.getByTestId("wbda-chart").getAttribute("data-ids")).toBe("USA,DEU");
    const rowFor2023 = container.querySelector(".wbda-values tbody tr");
    expect(rowFor2023?.textContent).toContain("2023");
    expect(rowFor2023?.textContent).toContain("—");
  });

  it("sends the selected countries and the year preset to the series request", () => {
    setFn("series", { state: "ok", ...okSeriesPayload() });
    render(<WBDAPane code="WBDA" />);
    const request = lastCall("series");
    expect(request?.params).toEqual({
      mode: "series",
      indicator: GDP,
      countries: "USA",
      years: "10",
    });
    expect(request?.enabled).toBe(true);
  });

  it("keeps a failing country named while the others still chart", () => {
    setFn("series", {
      state: "ok",
      ...okSeriesPayload({
        countries: [
          {
            iso3: "USA",
            name: "United States",
            data_state: "ok",
            reason: null,
            latest: { date: "2023-01-01", year: 2023, value: 100 },
            rank: null,
          },
          {
            iso3: "DEU",
            name: "Germany",
            data_state: "not_found",
            reason: "World Bank: invalid value",
            latest: null,
            rank: null,
          },
        ],
        series: [
          {
            id: "USA",
            label: "United States",
            unit: null,
            observations: [{ date: "2023-01-01", value: 100 }],
          },
        ],
      }),
    });
    render(<WBDAPane code="WBDA" />);
    expect(screen.getByTestId("wbda-chart").getAttribute("data-count")).toBe("1");
    expect(screen.getByText("World Bank: invalid value")).toBeTruthy();
  });

  it("names a provider outage with no chart", () => {
    setFn("series", {
      state: "ok",
      data: {
        data: {
          status: "provider_unavailable",
          data_state: "provider_unavailable",
          reason: "World Bank answered 503",
          countries: [],
          series: [],
          rows: [],
          cards: [],
          next_actions: [],
        },
      },
    });
    render(<WBDAPane code="WBDA" />);
    expect(screen.getByText("World Bank unavailable")).toBeTruthy();
    expect(screen.getByText("World Bank answered 503")).toBeTruthy();
    expect(screen.queryByTestId("wbda-chart")).toBeNull();
  });

  it("shows a skeleton while loading and a function error when the call fails", () => {
    setFn("series", { state: "loading" });
    const { unmount } = render(<WBDAPane code="WBDA" />);
    expect(screen.queryByTestId("wbda-chart")).toBeNull();
    unmount();
    setFn("series", { state: "error", error: new Error("network down") });
    render(<WBDAPane code="WBDA" />);
    expect(screen.getByText("network down")).toBeTruthy();
  });
});

describe("WBDA year window", () => {
  it("opens custom years and sends them as numbers, with the window checked first", () => {
    setFn("series", { state: "ok", ...okSeriesPayload() });
    render(<WBDAPane code="WBDA" />);
    fireEvent.click(screen.getByRole("radio", { name: "Custom" }));
    const start = screen.getByRole("spinbutton", {
      name: "Start year",
    }) as HTMLInputElement;
    const end = screen.getByRole("spinbutton", { name: "End year" }) as HTMLInputElement;
    fireEvent.change(start, { target: { value: "1990" } });
    fireEvent.change(end, { target: { value: "2000" } });
    expect(lastCall("series")?.params).toEqual({
      mode: "series",
      indicator: GDP,
      countries: "USA",
      years: "custom",
      start_year: 1990,
      end_year: 2000,
    });
  });

  it("refuses a bad custom window before any request and says why", () => {
    setFn("series", { state: "ok", ...okSeriesPayload() });
    render(<WBDAPane code="WBDA" />);
    fireEvent.click(screen.getByRole("radio", { name: "Custom" }));
    fireEvent.change(screen.getByRole("spinbutton", { name: "Start year" }), {
      target: { value: "2010" },
    });
    fireEvent.change(screen.getByRole("spinbutton", { name: "End year" }), {
      target: { value: "2000" },
    });
    expect(screen.getByRole("alert").textContent).toContain("must not be after");
    expect(lastCall("series")?.enabled).toBe(false);
    expect(screen.getByText("Check the year window")).toBeTruthy();
  });
});

describe("WBDA country search", () => {
  it("adds countries from the search and refuses a seventh with a clear note", () => {
    localStorage.setItem("showme.wbda.countries", "USA,DEU,CHN,JPN,GBR,FRA");
    setFn("series", { state: "ok", ...okSeriesPayload() });
    setFn("countries", {
      state: "ok",
      data: {
        data: {
          status: "ok",
          data_state: "ok",
          results: [
            {
              iso3: "ITA",
              name: "Italy",
              region: "Europe & Central Asia",
              income_level: "High income",
              aggregate: false,
            },
          ],
          count: 1,
        },
      },
    });
    render(<WBDAPane code="WBDA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Find countries" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Country search" }), {
      target: { value: "it" },
    });
    expect(lastCall("countries")?.enabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Add ITA" }));
    expect(screen.getByRole("status").textContent).toContain("6 countries is the limit");
    expect(localStorage.getItem("showme.wbda.countries")).toBe("USA,DEU,CHN,JPN,GBR,FRA");
  });

  it("adds a country when there is room and feeds it to the chart request", () => {
    setFn("series", { state: "ok", ...okSeriesPayload() });
    setFn("countries", {
      state: "ok",
      data: {
        data: {
          status: "ok",
          data_state: "ok",
          results: [
            {
              iso3: "DEU",
              name: "Germany",
              region: "Europe & Central Asia",
              income_level: "High income",
              aggregate: false,
            },
          ],
          count: 1,
        },
      },
    });
    render(<WBDAPane code="WBDA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Find countries" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Country search" }), {
      target: { value: "germ" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add DEU" }));
    expect(localStorage.getItem("showme.wbda.countries")).toBe("USA,DEU");
  });

  it("does not search for one letter", () => {
    render(<WBDAPane code="WBDA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Find countries" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Country search" }), {
      target: { value: "g" },
    });
    expect(lastCall("countries")?.enabled).toBe(false);
  });
});

describe("WBDA indicator search", () => {
  it("runs a catalogue search and uses a result as the chart indicator", () => {
    setFn("series", { state: "ok", ...okSeriesPayload() });
    setFn("indicators", {
      state: "ok",
      data: {
        data: {
          status: "ok",
          data_state: "ok",
          results: [
            {
              id: "NY.GDP.PCAP.CD",
              title: "GDP per capita (current US$)",
              unit: "current US$",
              dataset: "World Development Indicators",
            },
          ],
          count: 1,
        },
      },
    });
    render(<WBDAPane code="WBDA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Find indicator" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Indicator search" }), {
      target: { value: "gdp" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(lastCall("indicators")?.params).toEqual({ mode: "indicators", query: "gdp" });
    expect(
      screen.getByRole("table", { name: "World Bank indicator results" }).textContent,
    ).toContain("NY.GDP.PCAP.CD");
    fireEvent.click(screen.getByRole("button", { name: "Use NY.GDP.PCAP.CD" }));
    expect(lastCall("series")?.params.indicator).toBe("NY.GDP.PCAP.CD");
    expect(localStorage.getItem("showme.wbda.indicator")).toBe("NY.GDP.PCAP.CD");
  });
});

describe("WBDA recession shading", () => {
  const withRecessions = () =>
    okSeriesPayload({
      recessions: {
        status: "ok",
        reason: null,
        as_of: "2026-06-01",
        periods: [
          { start: "2007-12-01", end: "2009-06-01" },
          { start: "2020-03-01", end: "2020-04-01" },
        ],
      },
    });

  it("shades the recession periods and names the last peak and trough", () => {
    setFn("series", { state: "ok", ...withRecessions() });
    render(<WBDAPane code="WBDA" />);
    expect(screen.getByTestId("wbda-chart").getAttribute("data-bands")).toBe("2");
    const note = screen.getByRole("note").textContent ?? "";
    expect(note).toContain("FRED USREC through 2026-06-01");
    expect(note).toContain("peak 2020-02, trough 2020-04");
  });

  it("hides the shading when the user turns it off", () => {
    setFn("series", { state: "ok", ...withRecessions() });
    render(<WBDAPane code="WBDA" />);
    fireEvent.click(screen.getByRole("radio", { name: "Off" }));
    expect(screen.getByTestId("wbda-chart").getAttribute("data-bands")).toBe("0");
    expect(screen.getByRole("note").textContent).toContain("Recession shading off");
  });

  it("says when recession dates are unavailable and shades nothing", () => {
    setFn("series", {
      state: "ok",
      ...okSeriesPayload({
        recessions: {
          status: "unavailable",
          reason: "USREC unavailable: timeout",
          as_of: null,
          periods: [],
        },
      }),
    });
    render(<WBDAPane code="WBDA" />);
    expect(screen.getByTestId("wbda-chart").getAttribute("data-bands")).toBe("0");
    expect(screen.getByRole("note").textContent).toContain("USREC unavailable: timeout");
  });
});

describe("WBDA recession shading sent to the backend", () => {
  it("sends recessions=off with the series request when shading is turned off", () => {
    localStorage.setItem("showme.wbda.recessions", "off");
    render(<WBDAPane code="WBDA" />);
    expect(lastCall("series")?.params.recessions).toBe("off");
  });

  it("leaves recessions out of the series request while shading is on", () => {
    render(<WBDAPane code="WBDA" />);
    expect(lastCall("series")).toBeDefined();
    expect("recessions" in (lastCall("series")?.params ?? {})).toBe(false);
  });
});
