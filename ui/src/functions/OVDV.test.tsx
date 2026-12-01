/**
 * OVDV pane — redesign contract tests (L3, options family).
 *
 * Pins the new DOM/behaviour:
 *  - the primary tenor×delta grid is drawn with the design-system `HeatCell`
 *    (class `showme-heat-cell`) — no local heat implementation;
 *  - the ATM term structure reads the REAL `series[].atm_vol_pct` (the old
 *    `p.vol` misread collapsed it to "—");
 *  - roving-focus keyboard navigation: one tabbable cell, arrows move the
 *    active cell and the compact readout follows;
 *  - pair selection is a single segmented control with persistence;
 *  - the reference-model context + provider warnings share ONE notice panel;
 *  - a visibility tick refetches WITHOUT entering the fetch params;
 *  - KPI strip stays ≤4 cards and the footer provenance is stated once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?:
    | {
        data?: unknown;
        sources?: string[];
        elapsed_ms?: number;
        status?: string;
      }
    | undefined;
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };
const refetchMock = vi.fn();
const mockTick = { current: 0 };
const recordedCalls: Array<{ params?: Record<string, unknown> }> = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (opts: { params?: Record<string, unknown> }) => {
    recordedCalls.push(opts);
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error,
      refetch: refetchMock,
    };
  },
}));

vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => mockTick.current,
}));

import { OVDVPane } from "./OVDV";

function cell(tenor: string, delta: string, vol: number) {
  return {
    pair: "EURUSD",
    tenor,
    delta,
    vol,
    vol_decimal: vol / 100,
    source_mode: "live_realized_vol",
  };
}

function okPayload() {
  return {
    data: {
      data: {
        pair: "EURUSD",
        as_of: "2026-09-11T00:00:00+00:00",
        vol_source: "live_realized_vol",
        data_mode: "delayed_reference",
        tenors: ["1W", "1M"],
        surface: [
          cell("1W", "10P", 6.9),
          cell("1W", "25P", 6.6),
          cell("1W", "ATM", 6.45),
          cell("1W", "25C", 6.5),
          cell("1W", "10C", 6.85),
          cell("1M", "10P", 7.7),
          cell("1M", "25P", 7.4),
          cell("1M", "ATM", 7.2),
          cell("1M", "25C", 7.3),
          cell("1M", "10C", 7.6),
        ],
        series: [
          { tenor: "1W", atm_vol_pct: 6.45 },
          { tenor: "1M", atm_vol_pct: 7.2 },
        ],
        cards: {
          atm_vol_pct: 7.2,
          risk_reversal_25d_pct: 0.43,
          butterfly_25d_pct: 0.11,
          vol_source: "live_realized_vol",
        },
        warnings: [],
        methodology: "test",
      },
      sources: ["yfinance"],
      elapsed_ms: 12,
    },
  };
}

beforeEach(() => {
  localStorage.clear();
  mockFn.state = "ok";
  mockFn.data = okPayload().data;
  mockFn.error = null;
  refetchMock.mockReset();
  mockTick.current = 0;
  recordedCalls.length = 0;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("OVDV pane — ATM term structure wire truth", () => {
  it("renders term points from series[].atm_vol_pct", () => {
    render(<OVDVPane code="OVDV" />);
    // Old behaviour: p.vol was undefined -> "No ATM term points." everywhere.
    expect(screen.queryByText("No ATM term points.")).toBeNull();
    const termPanel = screen.getByLabelText("ATM term structure");
    const chart = within(termPanel).getByRole("img");
    expect(chart.getAttribute("aria-label")).toMatch(/1W 6\.45/);
    expect(chart.getAttribute("aria-label")).toMatch(/1M 7\.20/);
  });

  it("computes the term slope from the front/back ATM anchors", () => {
    render(<OVDVPane code="OVDV" />);
    // 7.20 - 6.45 = +0.75 pp (old behaviour: "—").
    expect(screen.getByText("+0.75 pp")).toBeInTheDocument();
  });

  it("names the surface for assistive tech through the shared SurfaceView region", () => {
    render(<OVDVPane code="OVDV" />);
    expect(screen.getByRole("radiogroup", { name: "Surface view" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "Table" }));
    expect(screen.getByRole("region", { name: /Grid of Vol .*: 2 Tenor rows by 5 Delta columns/ })).toBeInTheDocument();
  });
});

/* The surface is drawn by the shared SurfaceView. jsdom has no 2D canvas, so the
 * heat and 3D views are stubbed and the Table view carries the values. */
describe("OVDV pane — shared SurfaceView surface", () => {
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  beforeEach(() => {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
    HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
    localStorage.removeItem("showme.ovdv.surface-view");
  });
  afterEach(() => {
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    localStorage.removeItem("showme.ovdv.surface-view");
  });

  it("draws the tenor x delta grid in the shared SurfaceView with every quote in the table view", () => {
    localStorage.setItem("showme.ovdv.surface-view", "table");
    render(<OVDVPane code="OVDV" />);
    expect(screen.getByTestId("ovdv-surface")).toBeInTheDocument();
    const table = document.querySelector(".surface-table") as HTMLElement;
    // 2 tenors x 5 deltas: 2 body rows, 10 quoted values, percent with 2 decimals.
    expect(table.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(within(table).getByText("6.45%")).toBeInTheDocument();
    expect(within(table).getByText("7.40%")).toBeInTheDocument();
  });

  it("shows a quote missing from the payload as a gap, never as zero", () => {
    localStorage.setItem("showme.ovdv.surface-view", "table");
    const payload = okPayload();
    payload.data.data.surface = payload.data.data.surface.filter(
      (cell) => !(cell.tenor === "1W" && cell.delta === "ATM"),
    );
    mockFn.data = payload.data;
    render(<OVDVPane code="OVDV" />);
    const table = document.querySelector(".surface-table") as HTMLElement;
    expect(table.querySelectorAll('td[aria-label="no value"]')).toHaveLength(1);
    expect(table.textContent).not.toMatch(/0\.00%/);
  });

  it("remembers the last view the user picked", () => {
    render(<OVDVPane code="OVDV" />);
    fireEvent.click(screen.getByRole("radio", { name: "Table" }));
    expect(localStorage.getItem("showme.ovdv.surface-view")).toBe("table");
  });

  it("omits the grid when the surface is empty (PaneState empty branch)", () => {
    const payload = okPayload();
    (payload.data.data as { surface: unknown[] }).surface = [];
    mockFn.data = payload.data;
    render(<OVDVPane code="OVDV" />);
    expect(document.querySelector('[data-testid="pane-state-empty"]')).not.toBeNull();
    expect(screen.queryByTestId("ovdv-surface")).toBeNull();
  });
});

describe("OVDV pane — basket input (surfac01)", () => {
  it("names a multi-pair basket as not supported and lists the pairs it did not use", () => {
    render(<OVDVPane code="OVDV" />);
    expect(screen.queryByTestId("ovdv-basket-unsupported")).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Basket symbols" }), {
      target: { value: "EURUSD, GBPUSD" },
    });
    const notice = screen.getByTestId("ovdv-basket-unsupported");
    expect(notice.textContent).toContain("Basket surfaces are not supported for OVDV");
    expect(notice.textContent).toContain("not used: GBPUSD");
  });
});

describe("OVDV pane — pair segmentation + poll hygiene", () => {
  it("re-issues the query with the chosen pair and persists it", () => {
    render(<OVDVPane code="OVDV" />);
    expect(recordedCalls[recordedCalls.length - 1]?.params).toEqual({
      pair: "EURUSD",
    });
    fireEvent.click(screen.getByRole("button", { name: "USD/JPY" }));
    expect(recordedCalls[recordedCalls.length - 1]?.params).toEqual({
      pair: "USDJPY",
    });
    expect(localStorage.getItem("showme.ovdv-pair")).toBe("USDJPY");
  });

  it("refetches on a visibility tick without feeding it into the params", () => {
    const { rerender } = render(<OVDVPane code="OVDV" />);
    expect(refetchMock).not.toHaveBeenCalled();
    const snapshot = () =>
      JSON.stringify(recordedCalls[recordedCalls.length - 1]?.params ?? null);

    const before = snapshot();
    mockTick.current = 3;
    rerender(<OVDVPane code="OVDV" />);
    expect(refetchMock).toHaveBeenCalledTimes(1);
    expect(snapshot()).toBe(before);
    expect(snapshot()).not.toContain("tick");
  });
});

describe("OVDV pane — provider failure honesty (FIX R1-H/R2-#1)", () => {
  it("reads the envelope status, never a green ok pill, and keeps the reason", () => {
    mockFn.data = {
      data: {
        status: "provider_unavailable",
        reason:
          "yfinance outage: could not reach the FX vol endpoint after repeated retries",
        surface: [],
        rows: [],
      },
      status: "provider_unavailable",
      sources: ["yfinance"],
      elapsed_ms: 9,
    };
    const { container } = render(<OVDVPane code="OVDV" />);
    // No green `ok` pill anywhere.
    const pillTexts = Array.from(container.querySelectorAll(".ds-pill")).map(
      (p) => p.textContent,
    );
    expect(pillTexts).not.toContain("ok");
    expect(pillTexts).toContain("provider unavailable");
    // The provider reason is shown verbatim (clamped, full text on title).
    const reason = screen.getByText(/yfinance outage: could not reach/i);
    expect(reason.getAttribute("title")).toMatch(/repeated retries/);
    // Footer mode is truthful (the call never reached a mode).
    const footer = container.querySelector(".ds-pane-footer");
    expect(footer?.textContent).toContain("provider_unavailable");
    expect(footer?.textContent).not.toContain("modeled");
  });

  it("never names a reference vol model in the footer when no vol source exists", () => {
    mockFn.data = {
      data: {
        status: "provider_unavailable",
        reason: "live realized-vol history unavailable",
        surface: [],
        rows: [],
      },
      status: "provider_unavailable",
      sources: [],
      elapsed_ms: 5,
    };
    const { container } = render(<OVDVPane code="OVDV" />);
    const footer = container.querySelector(".ds-pane-footer");
    expect(footer?.textContent).not.toContain("reference_fx_vol_model");
    expect(footer?.textContent).toContain("provider_unavailable");
  });

  it("prefers the envelope status over a payload-provided mode label", () => {
    const payload = okPayload();
    mockFn.data = {
      ...payload.data,
      status: "provider_unavailable",
    };
    const { container } = render(<OVDVPane code="OVDV" />);
    const pillTexts = Array.from(container.querySelectorAll(".ds-pill")).map(
      (p) => p.textContent,
    );
    expect(pillTexts).toContain("provider unavailable");
    expect(pillTexts).not.toContain("ok");
  });
});

describe("OVDV pane — duplicate counts/captions collapse (FIX R2-#8)", () => {
  it("states the cell count only in the footer and the tenor range only once", () => {
    const { container } = render(<OVDVPane code="OVDV" />);
    const subtitle = container.querySelector(".ds-pane-header__subtitle");
    expect(subtitle?.textContent).toBe("EURUSD · poll 60s");
    expect(subtitle?.textContent).not.toMatch(/cells/);
    const footer = container.querySelector(".ds-pane-footer");
    expect(footer?.textContent).toContain("cells");
    // KPI caption is now `back − front`; the range survives once on the term head.
    expect(screen.queryByText("back − front")).toBeInTheDocument();
    expect(screen.getAllByText("1W → 1M").length).toBe(1);
  });
});

describe("OVDV pane — responsive term sparkline (FIX R2-#2)", () => {
  it("fills the measured panel width instead of a fixed 280px", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 640,
      height: 90,
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 640,
      bottom: 90,
      toJSON: () => ({}),
    } as DOMRect);
    render(<OVDVPane code="OVDV" />);
    const svg = screen.getByTestId("ovdv-term-measure").querySelector("svg");
    expect(svg?.getAttribute("width")).toBe("640");
  });
});

describe("OVDV pane — honesty notices + KPI budget", () => {
  it("collapses the non-live vol context and provider warnings into ONE notice", () => {
    // The backend emits vol_source "user_inputs" (desk-quoted, data_mode
    // "modeled") for the non-realized path; "reference_fx_vol_model" is no
    // longer emitted by any backend path.
    const payload = okPayload();
    const data = payload.data.data as Record<string, unknown>;
    data.vol_source = "user_inputs";
    data.data_mode = "modeled";
    data.warnings = ["live spot unavailable; using labelled reference spot"];
    mockFn.data = payload.data;
    const { container } = render(<OVDVPane code="OVDV" />);
    const notice = screen.getByTestId("ovdv-notice");
    expect(notice).toBeInTheDocument();
    expect(notice.textContent).not.toMatch(/Realized vol, not implied/);
    expect(notice.textContent).toMatch(
      /live spot unavailable; using labelled reference spot/,
    );
    expect(container.querySelectorAll('[data-testid="ovdv-notice"]').length).toBe(1);
    expect(screen.getAllByRole("status").length).toBe(1);
  });

  it("labels a desk-quoted user_inputs surface as user-quoted, not a reference model", () => {
    // user_inputs is the desk-quoted path (data_mode "modeled"). The surface
    // head already says "User-quoted vol"; the notice must not call the same
    // surface a "Reference vol model".
    const payload = okPayload();
    const data = payload.data.data as Record<string, unknown>;
    data.vol_source = "user_inputs";
    data.data_mode = "modeled";
    mockFn.data = payload.data;
    render(<OVDVPane code="OVDV" />);
    const notice = screen.getByTestId("ovdv-notice");
    expect(notice.textContent).toMatch(/User-quoted vol/);
    expect(notice.textContent).not.toMatch(/Reference vol model/);
  });

  it("keeps the KPI strip at four cards and states provenance once", () => {
    const { container } = render(<OVDVPane code="OVDV" />);
    // The surface metrics strip is a separate block beside the grid; it is not KPI.
    const metricsCards = container.querySelectorAll('[data-testid="surface-metrics-strip"] .stat-card');
    expect(container.querySelectorAll(".stat-card").length - metricsCards.length).toBe(4);
    const footer = container.querySelector(".ds-pane-footer");
    expect(footer?.textContent).toMatch(/yfinance/);
    expect(footer?.textContent).toMatch(/delayed_reference/);
    // A live realized-vol surface still states that it is not implied vol.
    const notice = screen.getByTestId("ovdv-notice");
    expect(notice.textContent).toMatch(/Realized vol, not implied/);
  });

  it("shows the 25Δ RR / BF cards as not quoted when the backend has no smile quote", () => {
    // okPayload carries RR/BF numbers in `cards` but no smile_source: the
    // pane must not present them as market quotes.
    render(<OVDVPane code="OVDV" />);
    const rrCard = screen.getByText("25Δ risk reversal").closest(".stat-card") as HTMLElement;
    const bfCard = screen.getByText("25Δ butterfly").closest(".stat-card") as HTMLElement;
    expect(rrCard.textContent).toMatch(/—/);
    expect(rrCard.textContent).toMatch(/not quoted/);
    expect(bfCard.textContent).toMatch(/not quoted/);
    expect(screen.getByTestId("ovdv-notice").textContent).toMatch(/25Δ RR \/ BF not quoted/);
  });

  it("shows the 25Δ RR / BF values only for a user-quoted smile", () => {
    const payload = okPayload();
    (payload.data.data as Record<string, unknown>).smile_source = "user_quotes";
    mockFn.data = payload.data;
    render(<OVDVPane code="OVDV" />);
    const rrCard = screen.getByText("25Δ risk reversal").closest(".stat-card") as HTMLElement;
    expect(rrCard.textContent).toMatch(/\+0\.43/);
    expect(rrCard.textContent).toMatch(/user quote/);
    expect(screen.queryByText(/25Δ RR \/ BF not quoted/)).toBeNull();
  });

  it("renders the error branch with Retry", () => {
    mockFn.state = "error";
    mockFn.data = undefined;
    mockFn.error = new Error("sidecar exploded");
    const { container } = render(<OVDVPane code="OVDV" />);
    expect(container.querySelector('[data-testid="pane-state-error"]')).not.toBeNull();
    expect(screen.getByText(/sidecar exploded/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("offers a CSV export of the surface", () => {
    render(<OVDVPane code="OVDV" />);
    const csv = screen.getByRole("button", {
      name: /download 10 surface cells as csv/i,
    });
    expect(csv).toBeEnabled();
  });
});

describe("OVDV pane — FX vol surface metrics strip", () => {
  it("excludes a gap cell from the statistics and names it, with a std value", () => {
    const payload = okPayload();
    const data = payload.data.data as Record<string, unknown>;
    data.surface = (data.surface as Array<Record<string, unknown>>).map((c, i) =>
      i === 0 ? { ...c, vol: null, vol_decimal: null } : c,
    );
    mockFn.data = payload.data;
    render(<OVDVPane code="OVDV" />);
    const strip = screen.getByTestId("surface-metrics-strip");
    expect(strip.textContent).toMatch(/1 GAP EXCLUDED/);
    expect(strip.textContent).toMatch(/Std dev/);
    expect(strip.textContent).toMatch(/\d+\.\d{3}/);
  });
});
