/**
 * GC3D pane — render-contract + data-honesty tests.
 *
 * The backend GC3D serves FRED observations only: there is no template. These
 * tests pin:
 *
 *  - the load states (loading / error / empty / unavailable / ok) render;
 *  - the surface renders through the shared SurfaceView (3D default) with the
 *    metrics strip computed over the finite cells;
 *  - an unavailable payload shows the backend's reason and no values;
 *  - the dataset and look-back controls drive params and persist;
 *  - the Slopes tab draws the 2s10s and 5s30s tracks from the surface;
 *  - the 10Y−2Y slope derivation (deriveCurveSlope) stays honest.
 *
 * `useFunction` is mocked via a mutable shared state (GEX pattern) with
 * lastParams capture.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { GC3DPane, deriveCurveSlope } from "./GC3D";

/* ── useFunction mock ──────────────────────────────────────────────── */

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: {
    data?: unknown;
    sources?: string[];
    elapsed_ms?: number;
    warnings?: string[];
  };
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };

function setMockFn(next: MockFnState) {
  mockFn.state = next.state;
  mockFn.data = next.data;
  mockFn.error = next.error ?? null;
}

let lastParams: Record<string, unknown> | undefined;

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { code: string; symbol?: string; params?: Record<string, unknown> }) => {
    lastParams = args.params;
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error,
      refetch: vi.fn(),
    };
  },
}));

/* ── fixtures: 3 dates × 4 tenors, same shape as bond/gc3d.py ──────── */

const TENORS = ["3M", "2Y", "10Y", "30Y"];
const TENOR_YEARS: Record<string, number> = { "3M": 0.25, "2Y": 2, "10Y": 10, "30Y": 30 };
const DATES = ["2026-07-24", "2026-08-08", "2026-09-07"];
const LEVELS: Record<string, Record<string, number>> = {
  "2026-07-24": { "3M": 5.28, "2Y": 4.62, "10Y": 4.45, "30Y": 4.67 },
  "2026-08-08": { "3M": 5.295, "2Y": 4.635, "10Y": 4.465, "30Y": 4.685 },
  "2026-09-07": { "3M": 5.31, "2Y": 4.65, "10Y": 4.48, "30Y": 4.7 },
};

const SURFACE = DATES.flatMap((date) =>
  TENORS.map((tenor) => ({
    date,
    tenor,
    tenor_years: TENOR_YEARS[tenor],
    yield: LEVELS[date][tenor],
  })),
);

function fredPayload() {
  return {
    data: {
      data: {
        surface: SURFACE,
        rows: SURFACE,
        tenors: TENORS,
        dates: DATES,
        dataset: "nominal",
        series_ids: { "3M": "DGS3MO", "2Y": "DGS2", "10Y": "DGS10", "30Y": "DGS30" },
        summary: {
          source_mode: "fred",
          dataset: "nominal",
          dates: 3,
          tenors: 4,
          points: 12,
          days: 365,
          as_of: "2026-09-07",
        },
        methodology: "GC3D builds a date-by-tenor yield surface.",
      },
      sources: ["fred"],
      elapsed_ms: 2,
    },
  };
}

function unavailablePayload() {
  return {
    data: {
      data: {
        status: "provider_unavailable",
        reason: "FRED returned no usable observations for nominal over the last 365 days.",
        surface: [],
        rows: [],
        tenors: [],
        dates: [],
        summary: { source_mode: "unavailable", dates: 0, tenors: 0, points: 0 },
      },
      sources: [],
      elapsed_ms: 2,
    },
  };
}

/* ── tests ─────────────────────────────────────────────────────────── */

beforeEach(() => {
  localStorage.clear();
  lastParams = undefined;
  setMockFn({ state: "idle", data: undefined });
});
afterEach(() => {
  cleanup();
});

describe("GC3D pane — load states", () => {
  it("renders a skeleton while loading", () => {
    setMockFn({ state: "loading", data: undefined });
    const { container } = render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  });

  it("renders the error state when the fetch errors", () => {
    setMockFn({
      state: "error",
      data: undefined,
      error: new Error("sidecar exploded"),
    });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(screen.getByText(/sidecar exploded/i)).toBeInTheDocument();
  });

  it("renders the empty state when the surface is empty", () => {
    setMockFn({ state: "ok", data: { data: { surface: [], rows: [] } } });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(screen.getByText(/No surface returned/i)).toBeInTheDocument();
  });

  it("names the reason and shows no values when FRED is unavailable", () => {
    setMockFn({ state: "ok", ...unavailablePayload() });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(screen.getByText(/FRED returned no usable observations/)).toBeInTheDocument();
    expect(screen.queryByTestId("gc3d-surface")).toBeNull();
    expect(screen.getAllByText("unavailable").length).toBeGreaterThan(0);
  });
});

describe("GC3D pane — surface", () => {
  it("renders the surface through the shared SurfaceView in 3D by default", () => {
    setMockFn({ state: "ok", ...fredPayload() });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(screen.getByTestId("gc3d-surface")).toBeInTheDocument();
  });

  it("offers Your CSV import for the yield surface with its tenor, date and yield columns", () => {
    setMockFn({ state: "ok", ...fredPayload() });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(screen.getByTestId("gc3d-csv")).toBeInTheDocument();
    expect(screen.getByText(/Columns: tenor \(x\), date \(y\), yield \(z\)/)).toBeInTheDocument();
    // An import is only badged after a file is chosen; the FRED surface is never relabelled.
    expect(screen.queryByTestId("gc3d-csv-badge")).toBeNull();
  });

  it("states why 3D and heat are not offered for a single date instead of hiding them", () => {
    const payload = fredPayload();
    (payload.data.data as Record<string, unknown>).surface = SURFACE.filter(
      (p) => p.date === "2026-09-07",
    );
    setMockFn({ state: "ok", ...payload });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(document.body.textContent ?? "").toMatch(/3D: 3D and heat need at least 2 rows/);
  });

  it("remembers the view chosen in the pane across renders", () => {
    window.localStorage.removeItem("showme.gc3d.surface-view");
    setMockFn({ state: "ok", ...fredPayload() });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    fireEvent.click(screen.getByRole("radio", { name: "Table" }));
    expect(window.localStorage.getItem("showme.gc3d.surface-view")).toBe("table");
  });

  it("shows the metrics strip over the finite cells", () => {
    setMockFn({ state: "ok", ...fredPayload() });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(screen.getByText("12 / 12")).toBeInTheDocument();
    expect(screen.getByText("0 GAPS EXCLUDED")).toBeInTheDocument();
    // min 4.45 (10Y earliest) … max 5.31 (3M latest).
    expect(screen.getByText(/4\.450 – 5\.310/)).toBeInTheDocument();
  });

  it("counts a missing observation as a gap, not as a zero", () => {
    const payload = fredPayload();
    const sparse = SURFACE.filter((p) => !(p.tenor === "10Y" && p.date === "2026-09-07"));
    (payload.data.data as Record<string, unknown>).surface = sparse;
    setMockFn({ state: "ok", ...payload });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(screen.getByText("11 / 12")).toBeInTheDocument();
    expect(screen.getByText("1 GAP EXCLUDED")).toBeInTheDocument();
    expect(screen.getByText(/4\.450 – 5\.310/)).toBeInTheDocument();
  });
});

describe("GC3D pane — provenance and honesty", () => {
  it("labels a fred payload as FRED live with its as-of date", () => {
    setMockFn({ state: "ok", ...fredPayload() });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(screen.getByText(/FRED live/i)).toBeInTheDocument();
    expect(screen.getByText(/as of 2026-09-07/)).toBeInTheDocument();
  });

  it("shows the breakeven cross-check against the FRED published series", () => {
    const payload = fredPayload();
    const data = payload.data.data as Record<string, unknown>;
    data.dataset = "breakeven";
    data.crosscheck = { n: 2, max_abs_diff_bp: 0.5, mean_abs_diff_bp: 0.25 };
    setMockFn({ state: "ok", ...payload });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(screen.getByText(/Cross-check against FRED published breakeven/)).toBeInTheDocument();
    expect(screen.getByText(/max \|difference\| 0\.500 bp/)).toBeInTheDocument();
  });
});

describe("GC3D pane — controls", () => {
  it("sends the default nominal dataset and 365-day look-back", () => {
    setMockFn({ state: "ok", ...fredPayload() });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(lastParams).toMatchObject({ dataset: "nominal", days: 365 });
  });

  it("switches look-back via the segmented control and persists it", () => {
    setMockFn({ state: "ok", ...fredPayload() });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    fireEvent.click(screen.getByText("1M"));
    expect(lastParams?.days).toBe(30);
    expect(localStorage.getItem("showme.gc3d.days")).toBe("30");
  });

  it("offers the 1D, 5D, 1M, 3M and 1Y presets mapped to 1, 5, 30, 91 and 365 days", () => {
    setMockFn({ state: "ok", ...fredPayload() });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    for (const label of ["1D", "5D", "1M", "3M", "1Y"]) {
      expect(screen.getByText(label)).toBeTruthy();
    }
    expect(screen.queryByText("2Y")).toBeNull();
    const cases: Array<[string, number]> = [["1D", 1], ["5D", 5], ["3M", 91], ["1Y", 365]];
    for (const [label, days] of cases) {
      fireEvent.click(screen.getByText(label));
      expect(lastParams?.days).toBe(days);
    }
  });

  it("falls back to the 1Y default when a stored look-back is no longer a preset", () => {
    localStorage.setItem("showme.gc3d.days", "730");
    setMockFn({ state: "ok", ...fredPayload() });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(lastParams?.days).toBe(365);
  });

  it("switches the dataset and persists it", () => {
    setMockFn({ state: "ok", ...fredPayload() });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    fireEvent.click(screen.getByText("Real"));
    expect(lastParams?.dataset).toBe("real");
    expect(localStorage.getItem("showme.gc3d.dataset")).toBe("real");
  });
});

describe("GC3D pane — slopes tab", () => {
  it("draws the 2s10s and 5s30s slope tracks from the surface", () => {
    setMockFn({ state: "ok", ...fredPayload() });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    fireEvent.click(screen.getByRole("tab", { name: "Slopes" }));
    expect(screen.getByTestId("gc3d-tracks")).toBeInTheDocument();
  });
});

/* ── campaign C1: curve slope derived from the real surface ────────── */

describe("GC3D pane — curve-slope derivation (real surface math)", () => {
  it("derives 10Y−2Y per date from the surface points", () => {
    const slope = deriveCurveSlope(SURFACE);
    expect(slope).not.toBeNull();
    expect(slope?.shortTenor).toBe("2Y");
    expect(slope?.longTenor).toBe("10Y");
    expect(slope?.points.map((p) => p.date)).toEqual(DATES);
    // 4.45−4.62, 4.465−4.635, 4.48−4.65 → −0.17 on every snapshot.
    for (const point of slope?.points ?? []) {
      expect(point.slope).toBeCloseTo(-0.17, 10);
    }
  });

  it("falls back to the nearest maturities and never collapses to one leg", () => {
    const surface = [
      { date: "2026-09-07", tenor: "5Y", tenor_years: 5, yield: 4.0 },
      { date: "2026-09-07", tenor: "30Y", tenor_years: 30, yield: 4.9 },
    ];
    const slope = deriveCurveSlope(surface);
    expect(slope?.shortTenor).toBe("5Y");
    expect(slope?.longTenor).toBe("30Y");
    expect(slope?.points[0].slope).toBeCloseTo(0.9, 10);
  });

  it("returns null (honest drop) without two distinct maturities", () => {
    expect(
      deriveCurveSlope([
        { date: "2026-09-07", tenor: "10Y", tenor_years: 10, yield: 4.45 },
        { date: "2026-08-08", tenor: "10Y", tenor_years: 10, yield: 4.465 },
      ]),
    ).toBeNull();
    // Two maturities, but no date carries both legs → no interpolated slope.
    expect(
      deriveCurveSlope([
        { date: "2026-09-07", tenor: "2Y", tenor_years: 2, yield: 4.65 },
        { date: "2026-08-08", tenor: "10Y", tenor_years: 10, yield: 4.465 },
      ]),
    ).toBeNull();
  });
});

describe("GC3D pane — review fixes", () => {
  it("names the FRED published breakeven series in the cross-check note", () => {
    const payload = fredPayload();
    const data = payload.data.data as Record<string, unknown>;
    data.dataset = "breakeven";
    data.crosscheck = {
      n: 2,
      max_abs_diff_bp: 0.5,
      mean_abs_diff_bp: 0.25,
      series: { "5Y": "T5YIE", "10Y": "T10YIE" },
    };
    setMockFn({ state: "ok", ...payload });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(screen.getByText(/T5YIE \(5Y\), T10YIE \(10Y\)/)).toBeInTheDocument();
  });

  it("does not claim FRED live while the request is still loading", () => {
    setMockFn({ state: "loading", data: undefined });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(screen.queryByText(/FRED live/i)).toBeNull();
  });
});

describe("GC3D pane — custom date range (surfac01)", () => {
  it("sends start and end only once both dates are set", () => {
    setMockFn({ state: "ok", ...fredPayload() });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    fireEvent.change(screen.getByLabelText("Custom range start"), { target: { value: "2026-01-02" } });
    expect(lastParams).not.toHaveProperty("start");
    fireEvent.change(screen.getByLabelText("Custom range end"), { target: { value: "2026-03-31" } });
    expect(lastParams).toMatchObject({ start: "2026-01-02", end: "2026-03-31" });
    expect(localStorage.getItem("showme.gc3d.start")).toBe("2026-01-02");
  });

  it("clears the custom range back to the look-back presets", () => {
    localStorage.setItem("showme.gc3d.start", "2026-01-02");
    localStorage.setItem("showme.gc3d.end", "2026-03-31");
    setMockFn({ state: "ok", ...fredPayload() });
    render(<GC3DPane code="GC3D" symbol="US10Y" />);
    expect(lastParams).toMatchObject({ start: "2026-01-02", end: "2026-03-31" });
    fireEvent.click(screen.getByRole("button", { name: "Clear range" }));
    expect(lastParams).not.toHaveProperty("start");
    expect(lastParams?.days).toBe(365);
  });
});
