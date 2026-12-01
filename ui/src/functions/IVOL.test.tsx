/**
 * IVOL pane — lane L2 tests (options-family redesign, 2026-09-12).
 *
 * Pins the P0 wire fix (commission MASTER-VERDICT.md:212): the pane must read
 * the REAL `vol`/`vol_pct` surface fields — the old pane keyed on `iv` (never
 * emitted) and rendered an empty heatmap + spread arms of em-dashes. These
 * tests use wire-shaped fixtures (`vol`, not `iv`) so a regression back to the
 * dead field fails here.
 *
 * Honesty pins kept from F15: live (`live_*`) never shows the reference notice;
 * a reference payload labels itself exactly once (pill + notice, no footer
 * mode echo, no skew-mode label). Poll pin kept: the visibility tick is a
 * refetch trigger, never a fetch param.
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: {
    data?: unknown;
    sources?: string[];
    elapsed_ms?: number;
    warnings?: string[];
    status?: string;
  };
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };
const recordedCalls: Array<{ params?: Record<string, unknown>; symbol?: string }> = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (opts: { params?: Record<string, unknown>; symbol?: string }) => {
    recordedCalls.push(opts);
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error,
      refetch: vi.fn(),
    };
  },
}));

// The strip is generated from the IVOL seed manifest. This fixture carries the same
// options the seed declares: dte_max presets 30 / 90 / 365, strike windows 0-30, default 30.
vi.mock("@/manifest/registry", () => ({
  useManifest: (code: string) =>
    code !== "IVOL"
      ? null
      : {
          code: "IVOL",
          name: "Implied Vol Surface",
          category: "options",
          intent: "test",
          asset_classes: ["option"],
          inputs: [
            {
              name: "iv_method",
              label: "IV method",
              control: "select",
              required: false,
              description: "IV method",
              options: ["provider", "newton", "bisection", "brent"],
              depends_on: [],
            },
            {
              name: "strike_window_pct",
              label: "Strike window",
              control: "number",
              required: false,
              description: "Strike window",
              options: [0, 5, 10, 20, 30],
              depends_on: [],
            },
            {
              name: "dte_max",
              label: "DTE max",
              control: "number",
              required: false,
              description: "DTE max",
              options: [30, 90, 365],
              depends_on: [],
            },
          ],
          defaults: { strike_window_pct: 30, iv_method: "provider" },
        },
}));

import { IVOLPane } from "./IVOL";

const EXPIRY = "2026-06-19";
const NEXT_EXPIRY = "2026-09-18";

/* The surface is drawn by the shared SurfaceView. jsdom has no 2D canvas, so the
 * heat and 3D views are stubbed out and the Table view carries the values. */
const originalGetContext = HTMLCanvasElement.prototype.getContext;
beforeEach(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
});
afterEach(() => {
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});

/** Switch the shared surface to its Table view (the only view whose values are text). */
function showTable(): void {
  fireEvent.click(screen.getByRole("radio", { name: "Table" }));
}

/** Live fixture plus a backend analytics block carrying a delta grid. */
function livePayloadWithDelta() {
  const base = livePayload();
  (base.data as Record<string, unknown>).analytics = {
    status: "ok",
    spot: 190,
    risk_free: 0.045,
    dividend_yield_input: 0.015,
    axes: {
      strikes: [180, 190, 200],
      expiries: [{ expiry: EXPIRY, dte: 30, t: 30 / 365 }],
    },
    grids: { delta: [[-0.4, 0.5, 0.6]] },
    skew: [],
    implied_dividend: [],
    methods: { delta: "Delta note from the provider" },
  };
  return base;
}

/** Wire-shaped live fixture — surface cells carry `vol`, never `iv`. */
function livePayload() {
  return {
    data: {
      status: "ok",
      symbol: "AAPL",
      spot: 190,
      source_mode: "live_yfinance",
      surface: [
        { expiry: EXPIRY, strike: 180, moneyness: 0.95, vol: 0.35, vol_pct: 35, option_type: "CALL" },
        { expiry: EXPIRY, strike: 190, moneyness: 1.0, vol: 0.31, option_type: "CALL" },
        { expiry: EXPIRY, strike: 190, moneyness: 1.0, vol: 0.33, option_type: "PUT" },
        { expiry: EXPIRY, strike: 200, moneyness: 1.05, vol: 0.36, option_type: "CALL" },
        { expiry: EXPIRY, strike: 200, moneyness: 1.05, vol: 0.34, option_type: "PUT" },
      ],
      series: [
        { t: EXPIRY, v: 0.31 },
        { t: NEXT_EXPIRY, v: 0.33 },
      ],
      summary: {
        contracts: 5,
        expiries: 1,
        calls: 3,
        puts: 2,
        source_mode: "live_yfinance",
        atm_iv_front: 0.31,
        atm_iv_back: 0.33,
        skew: 0.04,
        term_slope: 0.02,
      },
    },
    status: "ok",
    sources: ["yfinance"],
    elapsed_ms: 12,
  };
}

/** Live probe shape (options-redesign/raw/ivol-payload.json): reference with reason. */
function referencePayload() {
  return {
    data: {
      status: "reference",
      symbol: "AAPL",
      spot: 332.27,
      data_state: "live_quote",
      reason: "yfinance options expiries empty",
      surface: [
        { expiry: "30d", strike: 265.82, moneyness: 0.8, vol: 0.37, option_type: "CALL" },
        { expiry: "30d", strike: 299.04, moneyness: 0.9, vol: 0.345, option_type: "CALL" },
        { expiry: "30d", strike: 332.27, moneyness: 1.0, vol: 0.32, option_type: "CALL" },
        { expiry: "30d", strike: 299.04, moneyness: 0.9, vol: 0.375, option_type: "PUT" },
      ],
      series: [
        { t: "30d", v: 0.32 },
        { t: "60d", v: 0.335 },
        { t: "90d", v: 0.35 },
      ],
      summary: {
        contracts: 4,
        expiries: 1,
        source_mode: "reference",
        atm_iv_front: 0.32,
        atm_iv_back: 0.35,
        skew: 0,
        term_slope: 0.03,
      },
    },
    status: "provider_unavailable",
    sources: ["black_scholes_reference_formula"],
    elapsed_ms: 3,
  };
}

/**
 * 30 rows across 3 expiries (the old pane mapped every row → a tab, producing
 * 30 duplicate React keys / duplicate "30d" tabs).
 */
function dedupePayload() {
  const surface: Array<Record<string, unknown>> = [];
  for (const expiry of ["30d", "60d", "90d"]) {
    for (const m of [0.9, 1.0, 1.1]) {
      surface.push({ expiry, strike: 100 * m, moneyness: m, vol: 0.3, option_type: "CALL" });
      surface.push({ expiry, strike: 100 * m, moneyness: m, vol: 0.32, option_type: "PUT" });
    }
  }
  return {
    data: {
      status: "reference",
      symbol: "AAPL",
      spot: 100,
      source_mode: "reference",
      surface,
      series: [
        { t: "30d", v: 0.3 },
        { t: "60d", v: 0.31 },
        { t: "90d", v: 0.32 },
      ],
      summary: {
        contracts: 30,
        expiries: 3,
        source_mode: "reference",
        atm_iv_front: 0.3,
        atm_iv_back: 0.32,
        skew: 0.01,
        term_slope: 0.02,
      },
    },
    status: "ok",
    sources: ["black_scholes_reference_formula"],
    elapsed_ms: 4,
  };
}

/**
 * Exact live-probe payload (showme-review/.../options-redesign/raw/ivol-payload.json,
 * 2026-09-12, AAPL): 30 surface cells carrying `vol`, 3 expiries, 5 K/S buckets,
 * envelope status provider_unavailable + data_state live_quote.
 */
function probePayload() {
  return {
    data: {
      status: "reference",
      symbol: "AAPL",
      spot: 332.27,
      data_state: "live_quote",
      reason: "yfinance options expiries empty",
      source_mode: "reference",
      surface: [
        { expiry: "30d", strike: 265.82, moneyness: 0.800012, vol: 0.37, option_type: "CALL" },
        { expiry: "30d", strike: 299.04, moneyness: 0.899991, vol: 0.345, option_type: "CALL" },
        { expiry: "30d", strike: 332.27, moneyness: 1.0, vol: 0.32, option_type: "CALL" },
        { expiry: "30d", strike: 365.5, moneyness: 1.100009, vol: 0.345, option_type: "CALL" },
        { expiry: "30d", strike: 398.72, moneyness: 1.199988, vol: 0.37, option_type: "CALL" },
        { expiry: "60d", strike: 265.82, moneyness: 0.800012, vol: 0.385, option_type: "CALL" },
        { expiry: "60d", strike: 299.04, moneyness: 0.899991, vol: 0.36, option_type: "CALL" },
        { expiry: "60d", strike: 332.27, moneyness: 1.0, vol: 0.335, option_type: "CALL" },
        { expiry: "60d", strike: 365.5, moneyness: 1.100009, vol: 0.36, option_type: "CALL" },
        { expiry: "60d", strike: 398.72, moneyness: 1.199988, vol: 0.385, option_type: "CALL" },
        { expiry: "90d", strike: 265.82, moneyness: 0.800012, vol: 0.4, option_type: "CALL" },
        { expiry: "90d", strike: 299.04, moneyness: 0.899991, vol: 0.375, option_type: "CALL" },
        { expiry: "90d", strike: 332.27, moneyness: 1.0, vol: 0.35, option_type: "CALL" },
        { expiry: "90d", strike: 365.5, moneyness: 1.100009, vol: 0.375, option_type: "CALL" },
        { expiry: "90d", strike: 398.72, moneyness: 1.199988, vol: 0.4, option_type: "CALL" },
        { expiry: "30d", strike: 265.82, moneyness: 0.800012, vol: 0.4, option_type: "PUT" },
        { expiry: "30d", strike: 299.04, moneyness: 0.899991, vol: 0.375, option_type: "PUT" },
        { expiry: "30d", strike: 332.27, moneyness: 1.0, vol: 0.35, option_type: "PUT" },
        { expiry: "30d", strike: 365.5, moneyness: 1.100009, vol: 0.375, option_type: "PUT" },
        { expiry: "30d", strike: 398.72, moneyness: 1.199988, vol: 0.4, option_type: "PUT" },
        { expiry: "60d", strike: 265.82, moneyness: 0.800012, vol: 0.418, option_type: "PUT" },
        { expiry: "60d", strike: 299.04, moneyness: 0.899991, vol: 0.393, option_type: "PUT" },
        { expiry: "60d", strike: 332.27, moneyness: 1.0, vol: 0.368, option_type: "PUT" },
        { expiry: "60d", strike: 365.5, moneyness: 1.100009, vol: 0.393, option_type: "PUT" },
        { expiry: "60d", strike: 398.72, moneyness: 1.199988, vol: 0.418, option_type: "PUT" },
        { expiry: "90d", strike: 265.82, moneyness: 0.800012, vol: 0.436, option_type: "PUT" },
        { expiry: "90d", strike: 299.04, moneyness: 0.899991, vol: 0.411, option_type: "PUT" },
        { expiry: "90d", strike: 332.27, moneyness: 1.0, vol: 0.386, option_type: "PUT" },
        { expiry: "90d", strike: 365.5, moneyness: 1.100009, vol: 0.411, option_type: "PUT" },
        { expiry: "90d", strike: 398.72, moneyness: 1.199988, vol: 0.436, option_type: "PUT" },
      ],
      series: [
        { t: "30d", v: 0.32 },
        { t: "60d", v: 0.335 },
        { t: "90d", v: 0.35 },
      ],
      summary: {
        contracts: 30,
        expiries: 3,
        source_mode: "reference",
        atm_iv_front: 0.32,
        atm_iv_back: 0.35,
        skew: 0,
        term_slope: 0.03,
      },
    },
    status: "provider_unavailable",
    sources: ["black_scholes_reference_formula"],
    elapsed_ms: 2265,
  };
}

beforeEach(() => {
  localStorage.clear();
  mockFn.state = "idle";
  mockFn.data = undefined;
  mockFn.error = null;
  recordedCalls.length = 0;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("IVOL pane — poll pattern", () => {
  it("polls without putting the visibility tick into the fetch params", () => {
    mockFn.state = "ok";
    mockFn.data = livePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    expect(recordedCalls.length).toBeGreaterThan(0);
    for (const call of recordedCalls) {
      expect(call.params ?? {}).not.toHaveProperty("tick");
      expect(call.params).toEqual({ underlying: "AAPL", strike_window_pct: 30 });
    }
  });
});

describe("IVOL pane — live vs reference honesty", () => {
  it("shows the live pill and NO reference notice for a live_yfinance surface", () => {
    mockFn.state = "ok";
    mockFn.data = livePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    expect(screen.getByLabelText("surface mode live")).toBeInTheDocument();
    expect(screen.queryByTestId("ivol-reference-notice")).toBeNull();
  });

  it("renders exactly ONE reference notice + pill and carries the provider reason", () => {
    mockFn.state = "ok";
    mockFn.data = referencePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    expect(screen.getByLabelText("surface mode reference")).toBeInTheDocument();
    const notices = screen.getAllByTestId("ivol-reference-notice");
    expect(notices).toHaveLength(1);
    expect(notices[0].textContent).toMatch(/not a live OPRA\/CBOE chain/i);
    expect(notices[0].textContent).toMatch(/Provider: yfinance options expiries empty/i);
    // The old triple-labeling surfaces are gone: no skew-mode label, no footer mode.
    expect(screen.queryByTestId("ivol-skew-mode")).toBeNull();
    expect(screen.queryByText("mode")).toBeNull();
  });

  it("renders real KPI values from the live summary (never a permanent em-dash)", () => {
    mockFn.state = "ok";
    mockFn.data = livePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    const kpi = screen.getByLabelText("IVOL KPI ribbon");
    expect(within(kpi).getByText("ATM IV (front)")).toBeInTheDocument();
    expect(within(kpi).getByText("ATM IV (back)")).toBeInTheDocument();
    expect(within(kpi).getByText("31.00%")).toBeInTheDocument();
    expect(within(kpi).getByText("33.00%")).toBeInTheDocument();
    expect(within(kpi).getByText("4.00%")).toBeInTheDocument();
    expect(within(kpi).getByText("+2.00%")).toBeInTheDocument();
  });

  it("never claims live when the envelope reports provider_unavailable", () => {
    mockFn.state = "ok";
    mockFn.data = referencePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    expect(screen.queryByLabelText("surface mode live")).toBeNull();
    expect(screen.queryByText("live")).toBeNull();
  });
});

describe("IVOL pane — P0 wire fix: heatmap reads the REAL `vol` field", () => {
  it("draws the surface from `vol` values in the shared SurfaceView (old pane keyed on `iv`)", () => {
    mockFn.state = "ok";
    mockFn.data = livePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    expect(screen.getByTestId("ivol-surface")).toBeInTheDocument();
    showTable();
    // Each strike uses its out-of-the-money side: 190 call 31%, 200 call 36%.
    // The 180 strike only has an in-the-money call in this fixture, so it is a gap.
    const table = document.querySelector(".surface-table") as HTMLElement;
    expect(within(table).getByText("31.0%")).toBeInTheDocument();
    expect(within(table).getByText("36.0%")).toBeInTheDocument();
    // The 180 strike has no out-of-the-money quote, so it is not a column at all.
    expect(table.querySelectorAll("tbody th")).toHaveLength(1);
  });

  it("renders the full live-probe payload (30 cells · 3 expiries · 5 buckets)", () => {
    mockFn.state = "ok";
    mockFn.data = probePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    showTable();
    // Three expiries, one table row each, across the live strikes.
    const table = document.querySelector(".surface-table") as HTMLElement;
    expect(table.querySelectorAll("tbody tr")).toHaveLength(3);
    // The smile lists all 5 real strikes of the active expiry.
    const smile = screen.getByLabelText("IV smile — call vs put by strike");
    expect(within(smile).getByText("265.82")).toBeInTheDocument();
    expect(within(smile).getByText("398.72")).toBeInTheDocument();
    // Expiry count is deduped (30 surface rows → 3 expiries).
    expect(screen.getByText(/3 exp · poll 60s/)).toBeInTheDocument();
    // Envelope provider_unavailable stays visible; surface is labeled reference.
    const footer = document.querySelector(".ds-pane-footer") as HTMLElement;
    expect(within(footer).getByText("provider_unavailable")).toBeInTheDocument();
    expect(screen.getAllByTestId("ivol-reference-notice")).toHaveLength(1);
  });

  it("falls back to calls_grid/puts_grid `iv` mirrors only when surface is absent", () => {
    mockFn.state = "ok";
    mockFn.data = {
      data: {
        status: "reference",
        symbol: "AAPL",
        spot: 100,
        source_mode: "reference",
        calls_grid: [
          { expiry: "30d", strike: 90, iv: 0.35, volume: 0 },
          { expiry: "30d", strike: 100, iv: 0.31, volume: 0 },
        ],
        puts_grid: [{ expiry: "30d", strike: 100, iv: 0.33, volume: 0 }],
        summary: { contracts: 3, expiries: 1, source_mode: "reference" },
      },
      status: "ok",
      sources: ["black_scholes_reference_formula"],
    };
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    showTable();
    // Spot 100: the only out-of-the-money side with a vol is the 100 call (31%).
    const table = document.querySelector(".surface-table") as HTMLElement;
    expect(within(table).getByText("31.0%")).toBeInTheDocument();
    const smile = screen.getByLabelText("IV smile — call vs put by strike");
    expect(within(smile).getByText("31.00%")).toBeInTheDocument();
    expect(within(smile).getByText("33.00%")).toBeInTheDocument();
  });

  it("names the surface and its unit in the section caption and the table values (R2-#10/F13)", () => {
    mockFn.state = "ok";
    mockFn.data = probePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    // The caption names the surface type, so an IV value cannot be mistaken for a delta or a skew.
    expect(screen.getByText("Surface · IV")).toBeInTheDocument();
    showTable();
    // Values carry their unit in the table: percent with one decimal.
    const table = document.querySelector(".surface-table") as HTMLElement;
    expect(table.textContent).toMatch(/\d+\.\d%/);
  });

  it("treats an `iv`-only surface as empty (regression pin for the dead field)", () => {
    mockFn.state = "ok";
    mockFn.data = {
      data: {
        status: "reference",
        symbol: "AAPL",
        spot: 190,
        surface: [
          { expiry: "30d", strike: 180, moneyness: 0.95, iv: 0.35, option_type: "CALL" },
        ],
        summary: { contracts: 1, expiries: 1, source_mode: "reference" },
      },
      status: "ok",
      sources: ["black_scholes_reference_formula"],
    };
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    expect(screen.getByTestId("pane-state-empty")).toBeInTheDocument();
    expect(
      screen.queryByRole("grid", { name: /IV surface heatmap/ }),
    ).toBeNull();
  });
});

describe("IVOL pane — smile table from real rows", () => {
  it("derives call/put IV by strike and the put−call spread from surface `vol`", () => {
    mockFn.state = "ok";
    mockFn.data = livePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    const smile = screen.getByLabelText("IV smile — call vs put by strike");
    expect(within(smile).getByText("Call IV")).toBeInTheDocument();
    expect(within(smile).getByText("Put IV")).toBeInTheDocument();
    expect(within(smile).getByText("190.00")).toBeInTheDocument();
    expect(within(smile).getByText("31.00%")).toBeInTheDocument();
    expect(within(smile).getByText("33.00%")).toBeInTheDocument();
    // Put − Call = +2 at strike 190, −2 at strike 200.
    expect(within(smile).getByLabelText(/change \+2/)).toBeInTheDocument();
    expect(within(smile).getByLabelText(/change -2/)).toBeInTheDocument();
  });

  it("exports the smile through the header CSV control", () => {
    mockFn.state = "ok";
    mockFn.data = livePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    expect(
      screen.getByRole("button", { name: "Download 3 smile rows as CSV" }),
    ).toBeEnabled();
  });

  it("does not render an empty smile section when a side has no usable strike", () => {
    mockFn.state = "ok";
    mockFn.data = {
      data: {
        status: "ok",
        symbol: "AAPL",
        spot: 190,
        source_mode: "live_yfinance",
        surface: [
          { expiry: EXPIRY, moneyness: 0.95, vol: 0.3 },
          { expiry: EXPIRY, moneyness: 1.05, vol: 0.4 },
        ],
        summary: { contracts: 2, expiries: 1, source_mode: "live_yfinance" },
      },
      status: "ok",
      sources: ["yfinance"],
    };
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    expect(
      screen.queryByLabelText("IV smile — call vs put by strike"),
    ).toBeNull();
  });
});

describe("IVOL pane — expiry dedupe", () => {
  it("renders one tab per unique expiry and emits no duplicate-key warning", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockFn.state = "ok";
    mockFn.data = dedupePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    expect(screen.getAllByRole("tab")).toHaveLength(3);
    expect(screen.getByText(/3 exp · poll 60s/)).toBeInTheDocument();
    const keyWarnings = errorSpy.mock.calls.filter((call) =>
      /same key|unique "key"/i.test(String(call[0])),
    );
    expect(keyWarnings).toHaveLength(0);
  });
});

describe("IVOL pane — surface type switch and view memory", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("serves the Delta grid from the analytics block and states the method note", () => {
    mockFn.state = "ok";
    mockFn.data = livePayloadWithDelta();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Delta" }));
    expect(screen.getByText("Surface · Delta")).toBeInTheDocument();
    showTable();
    const table = document.querySelector(".surface-table") as HTMLElement;
    expect(within(table).getByText("-0.400")).toBeInTheDocument();
    expect(screen.getByText(/Delta note from the provider/)).toBeInTheDocument();
    expect(localStorage.getItem("showme.ivol.surface-kind")).toBe("delta");
  });

  it("says why a surface is not drawn when the provider sent no skew analytics", () => {
    mockFn.state = "ok";
    mockFn.data = livePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Skew" }));
    expect(screen.getByTestId("ivol-surface-gap").textContent).toMatch(
      /provider analytics block/,
    );
    expect(screen.queryByTestId("ivol-surface")).toBeNull();
  });

  it("restores the last surface type and view on the next mount", () => {
    mockFn.state = "ok";
    mockFn.data = livePayload();
    localStorage.setItem("showme.ivol.surface-kind", "iv");
    localStorage.setItem("showme.ivol.surface-view", "table");
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    expect(screen.getByRole("radio", { name: "Table" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: "IV" })).toHaveAttribute("aria-checked", "true");
  });

  it("offers the strike window, x axis and liquidity metric controls where they apply", () => {
    mockFn.state = "ok";
    mockFn.data = livePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    expect(screen.getByRole("combobox", { name: "Strike window" })).toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "X axis" })).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup", { name: "Liquidity metric" })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Liquidity" }));
    expect(screen.getByRole("radiogroup", { name: "Liquidity metric" })).toBeInTheDocument();
  });
});

describe("IVOL pane — footer provenance", () => {
  it("keeps provider/status/cells/elapsed once and no mode echo", () => {
    mockFn.state = "ok";
    mockFn.data = livePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    const footer = document.querySelector(".ds-pane-footer") as HTMLElement;
    expect(footer).toBeTruthy();
    expect(within(footer).getByText("provider")).toBeInTheDocument();
    expect(within(footer).getByText("yfinance")).toBeInTheDocument();
    expect(within(footer).getByText("status")).toBeInTheDocument();
    expect(within(footer).getByText("ok")).toBeInTheDocument();
    expect(within(footer).getByText("cells")).toBeInTheDocument();
    expect(within(footer).getByText("5")).toBeInTheDocument();
    expect(within(footer).getByText("12 ms")).toBeInTheDocument();
    expect(within(footer).queryByText("mode")).toBeNull();
  });
});

describe("IVOL pane — WC1 IVOL#4 snapshot basis and short-expiry warning", () => {
  it("states the snapshot time and IV convention, and shows the short-expiry warning", () => {
    mockFn.state = "ok";
    const base = livePayload();
    mockFn.data = {
      ...base,
      data: {
        ...base.data,
        as_of: "2026-11-07T20:00:00+00:00",
        iv_convention: "Implied vols are taken as reported by yfinance impliedVolatility.",
        warnings: ["Front expiry 2026-11-09 is 1 calendar day(s) away."],
      },
    };
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    const snapshot = screen.getByTestId("ivol-snapshot");
    expect(snapshot.textContent).toContain("Snapshot as of 2026-11-07T20:00:00+00:00");
    expect(snapshot.textContent).toContain("as reported by yfinance");
    expect(screen.getByText(/Front expiry 2026-11-09 is 1 calendar day/)).toBeInTheDocument();
  });

  it("says the snapshot time is unknown instead of implying one when the provider gives no as_of", () => {
    mockFn.state = "ok";
    const base = livePayload();
    mockFn.data = { ...base, data: { ...base.data, as_of: null } };
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    expect(screen.getByTestId("ivol-snapshot").textContent).toContain(
      "Snapshot time not supplied by the provider.",
    );
  });
});

describe("IVOL pane — local vol coverage (surface-local-vol)", () => {
  it("states how many local-vol cells are n/a on a sparse grid, and never extrapolates", () => {
    const base = livePayloadWithDelta();
    const analytics = (base.data as Record<string, unknown>).analytics as Record<string, unknown>;
    analytics.grids = { local_vol: [[0.3, null, 0.32]] };
    analytics.methods = { local_vol: "Dupire local vol note" };
    mockFn.state = "ok";
    mockFn.data = base;
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Local vol" }));
    expect(screen.getByText(/1 of 3 cells n\/a: sparse IV grid, derived not extrapolated\./)).toBeTruthy();
  });
});

describe("IVOL pane — sparse local-vol 3D warning (surface-local-vol)", () => {
  it("shows the sparse-grid badge in the 3D view of a thin local-vol grid", () => {
    const base = livePayloadWithDelta();
    const analytics = (base.data as Record<string, unknown>).analytics as Record<string, unknown>;
    analytics.axes = {
      strikes: [180, 190, 200],
      expiries: [
        { expiry: EXPIRY, dte: 30, t: 30 / 365 },
        { expiry: NEXT_EXPIRY, dte: 120, t: 120 / 365 },
      ],
    };
    analytics.grids = {
      // The quoted IV grid is thin: 3 of 6 cells have no quote.
      iv: [
        [0.3, null, null],
        [0.31, 0.32, null],
      ],
      local_vol: [
        [0.3, 0.31, 0.32],
        [0.31, 0.32, 0.33],
      ],
    };
    analytics.methods = { local_vol: "Dupire local vol note" };
    mockFn.state = "ok";
    mockFn.data = base;
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Local vol" }));
    expect(screen.queryByTestId("ivol-sparse-badge")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "3D" }));
    const badge = screen.getByTestId("ivol-sparse-badge");
    expect(badge.textContent).toMatch(/Sparse grid: 3 of 6 cells \(50%\)/);
    expect(badge.textContent).toMatch(/not extrapolated/);
  });

  it("does not flag a dense quoted grid whose Dupire output has structural edge gaps", () => {
    // Dupire leaves edge expiries and edge strikes null by construction. A fully quoted IV
    // grid must not be called sparse because of those edge nulls.
    const base = livePayloadWithDelta();
    const analytics = (base.data as Record<string, unknown>).analytics as Record<string, unknown>;
    analytics.axes = {
      strikes: [180, 190, 200],
      expiries: [
        { expiry: EXPIRY, dte: 30, t: 30 / 365 },
        { expiry: NEXT_EXPIRY, dte: 120, t: 120 / 365 },
      ],
    };
    analytics.grids = {
      iv: [
        [0.3, 0.31, 0.32],
        [0.31, 0.32, 0.33],
      ],
      local_vol: [
        [null, null, null],
        [null, 0.32, null],
      ],
    };
    analytics.methods = { local_vol: "Dupire local vol note" };
    mockFn.state = "ok";
    mockFn.data = base;
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Local vol" }));
    fireEvent.click(screen.getByRole("radio", { name: "3D" }));
    expect(screen.queryByTestId("ivol-sparse-badge")).toBeNull();
  });
});

describe("IVOL pane — surface metrics strip", () => {
  it("renders the metrics strip beside a grid surface", () => {
    mockFn.state = "ok";
    mockFn.data = livePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    const strip = screen.getByTestId("surface-metrics-strip");
    expect(strip.textContent).toMatch(/GAPS? EXCLUDED/);
    expect(strip.textContent).toMatch(/Std dev/);
  });

  it("shows decimal vols as percent with the gap excluded and the std in percent points", () => {
    const base = livePayloadWithDelta();
    const analytics = (base.data as Record<string, unknown>).analytics as Record<string, unknown>;
    analytics.grids = { local_vol: [[0.3, null, 0.32]] };
    analytics.methods = { local_vol: "Dupire local vol note" };
    mockFn.state = "ok";
    mockFn.data = base;
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "Local vol" }));
    const strip = screen.getByTestId("surface-metrics-strip");
    expect(strip.textContent).toContain("1 GAP EXCLUDED");
    expect(strip.textContent).toContain("30.000 – 32.000 %");
    expect(strip.textContent).toContain("1.414 %");
    expect(strip.textContent).not.toContain("0.300");
  });
});

describe("IVOL pane — surfac01 control strip (IV method, DTE, basket, defaults)", () => {
  beforeEach(() => {
    localStorage.removeItem("showme.ivol.iv-method");
    localStorage.removeItem("showme.ivol.dte-range");
    recordedCalls.length = 0;
  });

  it("sends iv_method only when a solver other than the provider IV is chosen", () => {
    mockFn.state = "ok";
    mockFn.data = livePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    fireEvent.change(screen.getByRole("combobox", { name: "IV method" }), { target: { value: "brent" } });
    const last = recordedCalls[recordedCalls.length - 1];
    expect(last.params).toEqual({ underlying: "AAPL", strike_window_pct: 30, iv_method: "brent" });
    expect(localStorage.getItem("showme.ivol.iv-method")).toBe("brent");
  });

  it("sends the chosen strike window to the backend so wings are dropped before the solve", () => {
    mockFn.state = "ok";
    mockFn.data = livePayload();
    localStorage.removeItem("showme.ivol.strike-window");
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    fireEvent.change(screen.getByRole("combobox", { name: "Strike window" }), { target: { value: "10" } });
    const last = recordedCalls[recordedCalls.length - 1];
    expect(last.params).toEqual({ underlying: "AAPL", strike_window_pct: 10 });
  });

  it("offers Provider IV, Newton, Bisection and Brent with Provider IV as the seed default", () => {
    mockFn.state = "ok";
    mockFn.data = livePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    const select = screen.getByRole("combobox", { name: "IV method" }) as HTMLSelectElement;
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
      "Provider IV",
      "Newton",
      "Bisection",
      "Brent",
    ]);
    expect(select.value).toBe("provider");
    expect(screen.getByText("default Provider IV (seed)")).toBeInTheDocument();
  });

  it("shows the methodology note naming the solver the backend applied", () => {
    mockFn.state = "ok";
    const payload = livePayload();
    (payload.data as Record<string, unknown>).iv_method = {
      requested: "bisection",
      applied: true,
      note: "IV re-solved from each chain mid with the bisection solver.",
    };
    mockFn.data = payload;
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    expect(screen.getByTestId("ivol-iv-method-note").textContent).toContain("bisection solver");
  });

  it("sends the DTE preset bounds and says the choice is the user's", () => {
    mockFn.state = "ok";
    mockFn.data = livePayload();
    localStorage.removeItem("showme.ivol.dte-range");
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("radio", { name: "1-30 days" }));
    const last = recordedCalls[recordedCalls.length - 1];
    expect(last.params).toEqual({ underlying: "AAPL", strike_window_pct: 30, dte_min: 1, dte_max: 30 });
    expect(screen.getByText(/1-30 days \(you\); seed default All expiries/)).toBeInTheDocument();
  });

  it("says a multi-name basket is not supported and names the symbols it did not use", () => {
    mockFn.state = "ok";
    mockFn.data = livePayload();
    render(<IVOLPane code="IVOL" symbol="AAPL" />);
    expect(screen.queryByTestId("ivol-basket-unsupported")).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Basket symbols" }), {
      target: { value: "AAPL, MSFT" },
    });
    const notice = screen.getByTestId("ivol-basket-unsupported");
    expect(notice.textContent).toContain("Basket surfaces are not supported for IVOL");
    expect(notice.textContent).toContain("not used: MSFT");
  });
});
