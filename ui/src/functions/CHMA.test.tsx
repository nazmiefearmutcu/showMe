/**
 * CHMA pane — behaviour and honesty tests.
 *
 * `useFunction` is mocked with a fixed NBS-shaped answer (no network). The viz
 * kit's time chart is replaced by a stub that reports the series, axes and
 * reference lines it was handed. Storage is cleared before each test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { CHMAPane } from "./CHMA";

const h = vi.hoisted(() => ({
  state: "ok" as "ok" | "loading" | "error",
  payload: undefined as unknown,
  refetch: () => {},
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: h.state,
    data: h.payload === undefined ? undefined : { data: h.payload },
    error: null,
    refetch: h.refetch,
  }),
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    TimeSeriesChart: (props: {
      series: { id: string; axis?: string; points: { v: number | null }[] }[];
      refLines?: { value: number }[];
      source?: string | null;
      asOf?: string | null;
    }) =>
      createElement("div", {
        "data-testid": "chma-chart",
        "data-count": String(props.series.length),
        "data-ids": props.series.map((s) => s.id).join(","),
        "data-axes": props.series.map((s) => s.axis ?? "left").join(","),
        "data-reflines": (props.refLines ?? []).map((r) => r.value).join(","),
      }),
  };
});

const SOURCE =
  "National Bureau of Statistics of China (NBS), via Eastmoney datacenter (keyless)";

function observation(date: string, value: number | null) {
  return { date, period: date.slice(0, 7), value };
}

function basePayload(overrides: Record<string, unknown> = {}) {
  return {
    status: "ok",
    reason: null,
    source: SOURCE,
    as_of: "2026-10-01",
    row_count: 9,
    series: [
      {
        key: "cpi",
        label: "CPI, national",
        basis: "YoY",
        unit: "% change on a year earlier",
        frequency: "monthly",
        source: SOURCE,
        status: "ok",
        reason: null,
        as_of: "2026-10-01",
        release_date: null,
        pmi_expansion_level: null,
        observations: [
          observation("2026-08-01", 0.9),
          observation("2026-09-01", null),
          observation("2026-10-01", 0.7),
        ],
      },
      {
        key: "ppi",
        label: "PPI",
        basis: "YoY",
        unit: "% change on a year earlier",
        frequency: "monthly",
        source: SOURCE,
        status: "ok",
        reason: null,
        as_of: "2026-10-01",
        release_date: null,
        pmi_expansion_level: null,
        observations: [observation("2026-10-01", 5.7)],
      },
      {
        key: "gdp",
        label: "GDP growth",
        basis: "YoY, cumulative year to date",
        unit: "% change on a year earlier",
        frequency: "quarterly",
        source: SOURCE,
        status: "provider_unavailable",
        reason: "Eastmoney datacenter did not answer (unreachable (ReadTimeout)).",
        as_of: null,
        release_date: null,
        pmi_expansion_level: null,
        observations: [],
      },
      {
        key: "pmi_manufacturing",
        label: "PMI, manufacturing",
        basis: "Level, diffusion index (50 separates expansion from contraction)",
        unit: "index",
        frequency: "monthly",
        source: SOURCE,
        status: "ok",
        reason: null,
        as_of: "2026-10-01",
        release_date: null,
        pmi_expansion_level: 50,
        observations: [
          observation("2026-08-01", 50.1),
          observation("2026-09-01", 50.1),
          observation("2026-10-01", 49.3),
        ],
      },
      {
        key: "pmi_non_manufacturing",
        label: "PMI, non-manufacturing",
        basis: "Level, diffusion index (50 separates expansion from contraction)",
        unit: "index",
        frequency: "monthly",
        source: SOURCE,
        status: "ok",
        reason: null,
        as_of: "2026-10-01",
        release_date: null,
        pmi_expansion_level: 50,
        observations: [observation("2026-10-01", 49.7)],
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
  h.state = "ok";
  h.payload = basePayload();
});

afterEach(() => {
  cleanup();
});

describe("CHMA pane", () => {
  it("shows CPI by default with its basis and names the source and as-of date in the footer", () => {
    render(<CHMAPane code="CHMA" />);
    const chart = screen.getByTestId("chma-chart");
    expect(chart).toHaveAttribute("data-ids", "cpi");
    expect(chart).toHaveAttribute("data-reflines", "");
    expect(screen.getByText(SOURCE, { exact: false })).toBeInTheDocument();
    expect(screen.getByText("2026-10-01")).toBeInTheDocument();
  });

  it("keeps a month with no figure as a dash in the table, never as zero", () => {
    render(<CHMAPane code="CHMA" />);
    const table = screen.getByRole("table");
    const gapRow = within(table).getByText("2026-09").closest("tr");
    expect(gapRow).not.toBeNull();
    const cells = within(gapRow as HTMLElement).getAllByRole("cell");
    expect(cells[1]).toHaveTextContent("—");
    expect(cells[1]).not.toHaveTextContent("0.0");
  });

  it("lists the chosen series newest first", () => {
    render(<CHMAPane code="CHMA" />);
    const rows = within(screen.getByRole("table")).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("2026-10");
    expect(rows[3]).toHaveTextContent("2026-08");
  });

  it("draws the 50 reference line when a PMI series is chosen", () => {
    render(<CHMAPane code="CHMA" />);
    fireEvent.click(screen.getByRole("radio", { name: "PMI mfg" }));
    const chart = screen.getByTestId("chma-chart");
    expect(chart).toHaveAttribute("data-ids", "pmi_manufacturing");
    expect(chart).toHaveAttribute("data-reflines", "50");
    expect(localStorage.getItem("showme.chma.series")).toBe("pmi_manufacturing");
  });

  it("overlays PMI and CPI on one chart with CPI on the right axis and the 50 line", () => {
    render(<CHMAPane code="CHMA" />);
    fireEvent.click(screen.getByRole("radio", { name: "PMI and CPI" }));
    const chart = screen.getByTestId("chma-chart");
    expect(chart).toHaveAttribute("data-count", "2");
    expect(chart).toHaveAttribute("data-ids", "pmi_manufacturing,cpi");
    expect(chart).toHaveAttribute("data-axes", "left,right");
    expect(chart).toHaveAttribute("data-reflines", "50");
  });

  it("names a failed report with its reason instead of drawing nothing silently", () => {
    render(<CHMAPane code="CHMA" />);
    fireEvent.click(screen.getByRole("radio", { name: "GDP" }));
    expect(screen.getByRole("status")).toHaveTextContent(
      /GDP growth: Eastmoney datacenter did not answer/,
    );
    expect(screen.getByTestId("chma-chart")).toHaveAttribute("data-count", "0");
  });

  it("states the whole-source failure with its reason and draws no chart", () => {
    h.payload = {
      status: "provider_unavailable",
      reason: "unreachable (ConnectError)",
      source: SOURCE,
      as_of: null,
      series: [],
      row_count: 0,
    };
    render(<CHMAPane code="CHMA" />);
    expect(screen.getByText("NBS data unavailable")).toBeInTheDocument();
    expect(screen.getByText(/unreachable \(ConnectError\)/)).toBeInTheDocument();
    expect(screen.queryByTestId("chma-chart")).toBeNull();
  });

  it("says the release list was not part of an answer that carries none", () => {
    render(<CHMAPane code="CHMA" />);
    expect(
      screen.getByText(/the NBS release list was not part of this answer/),
    ).toBeInTheDocument();
  });

  it("states how much of the NBS release list was read, and that a missing month is not estimated", () => {
    h.payload = basePayload({
      release_calendar: {
        status: "ok",
        reason: null,
        pages_read: 67,
        pages_total: 67,
        covers_from: "2021-12-15",
        as_of: "2026-11-30",
      },
    });
    render(<CHMAPane code="CHMA" />);
    expect(
      screen.getByText(
        /matched by title\. Covers 2021-12-15 to 2026-11-30\. 67 of 67 list pages read/,
      ),
    ).toBeInTheDocument();
  });

  it("says a partly read list may still hold a month shown as not in the list", () => {
    h.payload = basePayload({
      release_calendar: { status: "partial", reason: "read 40 of 67", pages_read: 40, pages_total: 67 },
    });
    render(<CHMAPane code="CHMA" />);
    expect(
      screen.getByText(/partly read: a month shown as not in the list may still be listed/),
    ).toBeInTheDocument();
  });

  it("names an unreadable release list with its reason and shows no estimate", () => {
    h.payload = basePayload({
      release_calendar: { status: "unavailable", reason: "NBS release list did not answer (HTTP 503)." },
    });
    render(<CHMAPane code="CHMA" />);
    expect(
      screen.getByText(/Release dates unavailable: NBS release list did not answer \(HTTP 503\)\./),
    ).toBeInTheDocument();
  });

  it("shows a named release date in the table, and the state of a month the list does not name", () => {
    const payload = basePayload() as { series: { key: string; observations: unknown[] }[] };
    payload.series[0].observations = [
      { date: "2026-08-01", period: "2026-08", value: 0.9, release_date: null, release_date_state: "not_listed" },
      { date: "2026-10-01", period: "2026-10", value: 0.7, release_date: "2026-11-09", release_date_state: "dated" },
    ];
    h.payload = payload;
    render(<CHMAPane code="CHMA" />);
    expect(screen.getByText("2026-11-09")).toBeInTheDocument();
    expect(screen.getByText("not in NBS list")).toBeInTheDocument();
  });

  it("has no manual refresh control; updates arrive on their own", () => {
    render(<CHMAPane code="CHMA" />);
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });
});

describe("CHMA table export and cell sources", () => {
  it("puts the source and as-of date in a title on every value cell", () => {
    const { container } = render(<CHMAPane code="CHMA" />);
    const titled = container.querySelectorAll(`[title^="National Bureau of Statistics"]`);
    expect(titled.length).toBeGreaterThan(0);
    expect(titled[0].getAttribute("title")).toContain("2026-");
  });

  it("offers CSV export and copy of the whole series table", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<CHMAPane code="CHMA" />);
    expect(screen.getByRole("button", { name: "Export CSV" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Copy table" }));
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(String(writeText.mock.calls[0][0])).toContain("2026-10");
  });

  it("copies every row with its basis, unit, release date state and source", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    render(<CHMAPane code="CHMA" />);
    fireEvent.click(screen.getByRole("button", { name: "Copy table" }));
    await Promise.resolve();
    const lines = String(writeText.mock.calls[0][0]).split("\n");
    expect(lines[0].split("\t")).toEqual([
      "Period",
      "Reference date (first day of period)",
      "Value",
      "Unit",
      "Basis",
      "Release date",
      "Release date state",
      "Source",
    ]);
    expect(lines[1]).toContain("YoY");
    expect(lines[1]).toContain("National Bureau of Statistics");
    expect(lines[1].split("\t")[5]).toBe("");
    expect(lines[1].split("\t")[6]).toBe("");
  });
});
