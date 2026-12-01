/**
 * ECST pane — overlays, recession shading, stat cards and the provenance CSV export.
 *
 * Pins:
 *  - overlays send compare_series (max four, never the main or compare series) and
 *    the default request stays unchanged;
 *  - the recession toggle persists and an unavailable USREC is stated, not hidden;
 *  - the five-year statistics come from the rows, with gaps left out;
 *  - Export CSV writes the observation table with its source and as-of.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ECSTPane } from "./ECST";

const downloadCsvMock = vi.hoisted(() => vi.fn(() => true));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return { ...actual, downloadCsv: downloadCsvMock };
});

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?:
    | { data?: unknown; sources?: string[]; warnings?: string[]; elapsed_ms?: number }
    | undefined;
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

/* jsdom has no ResizeObserver and no 2D context: the kit chart degrades to its frame. */
class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
const originalGetContext = HTMLCanvasElement.prototype.getContext;

function monthRows(values: (number | null)[], start = "2026-01-01") {
  const out: {
    date: string;
    value: number | null;
    compare_value?: number | null;
    source_mode: string;
  }[] = [];
  const d = new Date(`${start}T00:00:00Z`);
  for (const v of values) {
    out.push({ date: d.toISOString().slice(0, 10), value: v, source_mode: "fred" });
    d.setUTCMonth(d.getUTCMonth() + 1);
  }
  return out;
}

function payload(overrides: Record<string, unknown> = {}) {
  return {
    data: {
      data: {
        series_id: "CPIAUCSL",
        series_name: "US CPI all urban consumers",
        unit: "index",
        frequency: "monthly",
        source_mode: "fred",
        transform: "level",
        rows: monthRows([100, 102, null, 105]),
        cards: [],
        recessions: {
          status: "ok",
          as_of: "2026-04-01",
          periods: [{ start: "2026-02-01", end: "2026-02-28" }],
        },
        comparisons: [],
        ...overrides,
      },
    },
    sources: ["fred"],
    warnings: [],
    elapsed_ms: 5,
  };
}

beforeEach(() => {
  localStorage.clear();
  lastFnArgs = undefined;
  downloadCsvMock.mockClear();
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof originalGetContext;
  setMockFn({ state: "idle", data: undefined });
});

afterEach(() => {
  cleanup();
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});

describe("ECST overlays", () => {
  it("sends compare_series only once an overlay is picked, and removes it again", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<ECSTPane code="ECST" />);
    expect(lastFnArgs?.params).toEqual({ series_id: "CPIAUCSL" });

    const overlay = screen.getByRole("group", { name: "Overlay series" });
    fireEvent.click(within(overlay).getByRole("button", { name: "GDP" }));
    fireEvent.click(within(overlay).getByRole("button", { name: "UNRATE" }));
    expect(lastFnArgs?.params).toEqual({
      series_id: "CPIAUCSL",
      compare_series: "GDPC1,UNRATE",
    });

    fireEvent.click(within(overlay).getByRole("button", { name: "GDP" }));
    expect(lastFnArgs?.params).toEqual({ series_id: "CPIAUCSL", compare_series: "UNRATE" });
  });

  it("offers no overlay for the main series and stops at four", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<ECSTPane code="ECST" />);
    const overlay = screen.getByRole("group", { name: "Overlay series" });
    // The main series (CPI) is not an overlay candidate.
    expect(within(overlay).queryByRole("button", { name: "CPI" })).toBeNull();
    for (const name of ["GDP", "UNRATE", "10Y", "2Y"]) {
      fireEvent.click(within(overlay).getByRole("button", { name }));
    }
    expect(lastFnArgs?.params).toEqual({
      series_id: "CPIAUCSL",
      compare_series: "GDPC1,UNRATE,DGS10,DGS2",
    });
  });
});

describe("ECST recession shading", () => {
  it("is on by default and the choice persists", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<ECSTPane code="ECST" />);
    const group = screen.getByLabelText("Recession shading");
    expect(within(group).getByRole("button", { name: "On" }).hasAttribute("disabled")).toBe(
      true,
    );
    fireEvent.click(within(group).getByRole("button", { name: "Off" }));
    expect(localStorage.getItem("showme.ecst.recessions")).toBe("off");
    expect(screen.getByText(/recession shading off/)).toBeInTheDocument();
  });

  it("states the recession source and as-of date when USREC is readable", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<ECSTPane code="ECST" />);
    expect(
      screen.getByText(/US recessions \(NBER dates, FRED USREC\) through 2026-04-01/),
    ).toBeInTheDocument();
  });

  it("labels the last peak and trough from the latest USREC period, and drops the label when shading is off", () => {
    setMockFn({
      state: "ok",
      ...payload({
        recessions: {
          status: "ok",
          as_of: "2026-04-01",
          periods: [
            { start: "2001-04-01", end: "2001-11-30" },
            { start: "2020-03-01", end: "2020-04-30" },
          ],
        },
      }),
    });
    const { unmount } = render(<ECSTPane code="ECST" />);
    expect(screen.getByText(/Last peak: 2020-02 · Last trough: 2020-04/)).toBeInTheDocument();
    unmount();
    localStorage.setItem("showme.ecst.recessions", "off");
    render(<ECSTPane code="ECST" />);
    expect(screen.queryByText(/Last trough:/)).toBeNull();
  });

  it("says a recession is ongoing, not that it has a trough, when it runs to the as-of month", () => {
    setMockFn({
      state: "ok",
      ...payload({
        recessions: {
          status: "ok",
          as_of: "2026-04-01",
          periods: [{ start: "2026-03-01", end: "2026-04-01" }],
        },
      }),
    });
    render(<ECSTPane code="ECST" />);
    expect(screen.getByText(/Recession since 2026-02, ongoing \(no trough yet\)/)).toBeInTheDocument();
    expect(screen.queryByText(/Last trough:/)).toBeNull();
  });

  it("says plainly when recession dates are unavailable instead of hiding the gap", () => {
    setMockFn({
      state: "ok",
      ...payload({
        recessions: {
          status: "unavailable",
          as_of: null,
          reason: "USREC unavailable: timeout",
          periods: [],
        },
      }),
    });
    render(<ECSTPane code="ECST" />);
    expect(
      screen.getByText(/recession dates unavailable: USREC unavailable: timeout/),
    ).toBeInTheDocument();
  });
});

describe("ECST statistics cards", () => {
  it("derives latest, change and five-year figures from the observations, skipping the gap", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<ECSTPane code="ECST" />);
    const cards = screen.getByRole("region", { name: "ECST statistics" });
    // Observations: 100, 102, gap, 105. Latest 105 vs previous 102 (the gap is skipped).
    // 105 is the latest value and also the five-year max.
    expect(within(cards).getAllByText("105")).toHaveLength(2);
    expect(within(cards).getByText("+3")).toBeInTheDocument();
    expect(within(cards).getByText("100")).toBeInTheDocument();
    expect(within(cards).getByText("100%")).toBeInTheDocument();
  });

  it("says a year-over-year value needs a prior-year observation", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<ECSTPane code="ECST" />);
    expect(screen.getByText("needs a prior-year value")).toBeInTheDocument();
  });
});

describe("ECST observation table export", () => {
  it("exports the observation table with its source and as-of provenance", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<ECSTPane code="ECST" />);
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    expect(downloadCsvMock).toHaveBeenCalledTimes(1);
    const [filename, header, rows, provenance] = downloadCsvMock.mock
      .calls[0] as unknown as [
      string,
      string[],
      (string | number | null)[][],
      { source: string; asOf: string; note: string },
    ];
    expect(filename).toBe("ecst-cpiaucsl-table");
    expect(header).toEqual(["date", "US CPI all urban consumers"]);
    // The gap month stays a blank cell (null), never a zero.
    expect(rows).toEqual([
      ["2026-01-01", 100],
      ["2026-02-01", 102],
      ["2026-03-01", null],
      ["2026-04-01", 105],
    ]);
    expect(provenance.source).toBe("fred · CPIAUCSL");
    expect(provenance.asOf).toBe("2026-04-01");
    expect(provenance.note).toContain("blank cell = no observation");
  });

  it("sorts the observation table on a column header", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<ECSTPane code="ECST" />);
    const grid = screen.getByRole("table", { name: "ECST observations" });
    const valueHeader = within(grid).getByRole("columnheader", { name: /Value/ });
    fireEvent.click(valueHeader);
    expect(valueHeader.getAttribute("aria-sort")).toBe("ascending");
  });
});

describe("ECST review fixes", () => {
  it("never compares the main series with itself: the stored choice is off and not offered", () => {
    localStorage.setItem("showme.ecst.compare", "CPIAUCSL");
    setMockFn({ state: "ok", ...payload() });
    render(<ECSTPane code="ECST" />);
    expect(lastFnArgs?.params).toEqual({ series_id: "CPIAUCSL" });
    const compareGroup = screen.getByLabelText("Compare with another series");
    expect(within(compareGroup).queryByRole("button", { name: "CPI" })).toBeNull();
    expect(within(compareGroup).getByRole("button", { name: "—" })).toBeInTheDocument();
  });

  it("says when the backend cut the rows to its limit, with the total", () => {
    setMockFn({ state: "ok", ...payload({ observations_total: 2000 }) });
    render(<ECSTPane code="ECST" />);
    expect(
      screen.getByText(/showing the latest 4 of 2000 observations/),
    ).toBeInTheDocument();
  });

  it("states the unit in the chart subtitle next to the scaled values", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<ECSTPane code="ECST" />);
    expect(screen.getByText(/unit index · monthly/)).toBeInTheDocument();
  });

  it("keeps levels with a single right-axis overlay, and rebases when two share the right axis", () => {
    const comparisons = (units: [string, string]) => [
      {
        series_id: "GDPC1",
        series_name: "US real GDP",
        unit: units[0],
        status: "ok",
        rows: [{ date: "2026-01-01", value: 23000 }, { date: "2026-02-01", value: 23100 }],
      },
      {
        series_id: "UNRATE",
        series_name: "US unemployment rate",
        unit: units[1],
        status: "ok",
        rows: [{ date: "2026-01-01", value: 4.1 }, { date: "2026-02-01", value: 4.2 }],
      },
    ];
    setMockFn({ state: "ok", ...payload({ comparisons: comparisons(["billions", "index"]).slice(0, 1) }) });
    const { unmount } = render(<ECSTPane code="ECST" />);
    expect(screen.queryByText(/index 100 = first value/)).toBeNull();
    unmount();

    setMockFn({ state: "ok", ...payload({ comparisons: comparisons(["billions", "%"]) }) });
    render(<ECSTPane code="ECST" />);
    expect(screen.getByText(/index 100 = first value of each series in view/)).toBeInTheDocument();
  });
});

describe("ECST recession shading sent to the backend", () => {
  it("sends recessions=off with the request when shading is turned off, and drops it when on", () => {
    setMockFn({ state: "ok", ...payload() });
    render(<ECSTPane code="ECST" />);
    const group = screen.getByLabelText("Recession shading");
    fireEvent.click(within(group).getByRole("button", { name: "Off" }));
    expect(lastFnArgs?.params).toEqual({ series_id: "CPIAUCSL", recessions: "off" });
    fireEvent.click(within(group).getByRole("button", { name: "On" }));
    expect(lastFnArgs?.params).toEqual({ series_id: "CPIAUCSL" });
  });
});
