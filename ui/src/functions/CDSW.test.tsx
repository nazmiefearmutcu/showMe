/**
 * CDSW pane — honest states, market-input sending and tab interaction.
 *
 * useFunction and the viz charts are replaced with stubs. The market spread
 * and the recovery rate must never be sent or shown until the user enters them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CDSWPane } from "./CDSW";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; elapsed_ms?: number } | undefined;
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };
const calls: Array<{ code: string; params?: Record<string, unknown> }> = [];

function setMockFn(next: MockFnState) {
  mockFn.state = next.state;
  mockFn.data = next.data;
  mockFn.error = next.error ?? null;
}

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { code: string; params?: Record<string, unknown> }) => {
    calls.push(args);
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error,
      refetch: vi.fn(),
    };
  },
}));

vi.mock("@/viz", async () => {
  const React = await import("react");
  return {
    TimeSeriesChart: (props: { series: unknown[] }) =>
      React.createElement("div", {
        "data-testid": "ts-chart",
        "data-series": String(props.series.length),
      }),
  };
});

const CURVE_BASIS = "Treasury par-yield proxy (not a dealer OIS curve)";

function okPayload() {
  return {
    data: {
      status: "ok",
      as_of: "2026-11-20",
      curve_basis: CURVE_BASIS,
      notional: 10_000_000,
      spread_bps: 120,
      recovery_pct: 40,
      coupon_bps: 100,
      maturity_years: 5,
      upfront_value: 86072.05,
      upfront_points: 0.860721,
      risky_pv01: 4303.6,
      premium_leg_pv: 4303600,
      protection_leg_pv: 4389672,
      breakeven_spread_bps: 120,
      hazard_rate: 1.990128,
      survival_probability: 90.528413,
      premium_payments: 20,
      hazard_term_structure: "flat",
      survival_curve: [
        { t_years: 0, date: "2026-11-20", survival_pct: 100 },
        { t_years: 0.25, date: "2026-12-20", survival_pct: 99.5 },
        { t_years: 5, date: "2031-11-20", survival_pct: 90.528413 },
      ],
      curve: [
        {
          tenor: "5Y",
          tenor_years: 5,
          par_yield_pct: 4,
          zero_rate_pct: 3.96,
          discount_factor: 0.82,
          as_of: "2026-11-20",
        },
      ],
    },
    sources: ["fred"],
    elapsed_ms: 15,
  };
}

function inputRequiredPayload() {
  return {
    data: {
      status: "input_required",
      reason:
        "spread_bps not supplied. No CDS is priced without a market spread and a recovery rate.",
      missing_inputs: ["spread_bps"],
      rows: [],
      survival_curve: [],
      curve_basis: CURVE_BASIS,
    },
    sources: [],
  };
}

function unavailablePayload() {
  return {
    data: {
      status: "provider_unavailable",
      reason:
        "Treasury discount curve unavailable (FRED returned fewer than two usable DGS* Treasury yields). No CDS is valued without a curve.",
      rows: [],
      survival_curve: [],
    },
    sources: [],
  };
}

beforeEach(() => {
  localStorage.clear();
  calls.length = 0;
  setMockFn({ state: "idle", data: undefined });
});

afterEach(() => {
  cleanup();
});

describe("CDSW pane states", () => {
  it("shows the upfront, value to buyer and par spread from an ok payload", () => {
    setMockFn({ state: "ok", data: okPayload() });
    render(<CDSWPane code="CDSW" />);
    expect(screen.getByText("0.8607 pts")).toBeTruthy();
    expect(screen.getByText("+86,072")).toBeTruthy();
    expect(screen.getByText("120.00 bp")).toBeTruthy();
    expect(screen.getByText("priced")).toBeTruthy();
  });

  it("shows input_required as a notice with no upfront value", () => {
    setMockFn({ state: "ok", data: inputRequiredPayload() });
    render(<CDSWPane code="CDSW" />);
    expect(screen.getByText(/Market spread and recovery are required\./)).toBeTruthy();
    expect(screen.queryByText(/pts$/)).toBeNull();
    expect(screen.queryByText("+86,072")).toBeNull();
    expect(screen.getByText("needs spread")).toBeTruthy();
  });

  it("names the curve outage and does not show a price", () => {
    setMockFn({ state: "ok", data: unavailablePayload() });
    render(<CDSWPane code="CDSW" />);
    expect(screen.getByText("Discount curve unavailable")).toBeTruthy();
    expect(screen.queryByText(/pts$/)).toBeNull();
    expect(screen.getByText("unavailable")).toBeTruthy();
  });
});

describe("CDSW pane inputs", () => {
  it("sends no spread or recovery before the user enters them", () => {
    setMockFn({ state: "ok", data: inputRequiredPayload() });
    render(<CDSWPane code="CDSW" />);
    const last = calls[calls.length - 1];
    expect(last.code).toBe("CDSW");
    expect(last.params).not.toHaveProperty("spread_bps");
    expect(last.params).not.toHaveProperty("recovery_pct");
  });

  it("sends the spread and recovery once both are entered", () => {
    setMockFn({ state: "ok", data: okPayload() });
    render(<CDSWPane code="CDSW" />);
    fireEvent.change(screen.getByLabelText("Market CDS spread in basis points"), {
      target: { value: "120" },
    });
    fireEvent.change(screen.getByLabelText("Recovery rate percent"), {
      target: { value: "40" },
    });
    const last = calls[calls.length - 1];
    expect(last.params).toMatchObject({
      spread_bps: 120,
      recovery_pct: 40,
      coupon_bps: 100,
      maturity_years: 5,
    });
  });

  it("sends the chosen contract coupon", () => {
    setMockFn({ state: "ok", data: okPayload() });
    render(<CDSWPane code="CDSW" />);
    fireEvent.click(screen.getByRole("button", { name: "500 BP" }));
    const last = calls[calls.length - 1];
    expect(last.params?.coupon_bps).toBe(500);
  });

  it("does not send a spread that is not a number", () => {
    setMockFn({ state: "ok", data: okPayload() });
    render(<CDSWPane code="CDSW" />);
    fireEvent.change(screen.getByLabelText("Market CDS spread in basis points"), {
      target: { value: "wide" },
    });
    const last = calls[calls.length - 1];
    expect(last.params).not.toHaveProperty("spread_bps");
  });
});

describe("CDSW pane tabs", () => {
  it("renders the survival chart on the survival tab", () => {
    setMockFn({ state: "ok", data: okPayload() });
    render(<CDSWPane code="CDSW" />);
    fireEvent.click(screen.getByRole("tab", { name: "Survival" }));
    expect(screen.getByTestId("ts-chart")).toBeTruthy();
    expect(screen.getByLabelText("Survival curve table")).toBeTruthy();
  });

  it("renders the discount curve on the curve tab", () => {
    setMockFn({ state: "ok", data: okPayload() });
    render(<CDSWPane code="CDSW" />);
    fireEvent.click(screen.getByRole("tab", { name: "Curve" }));
    expect(screen.getByLabelText("Discount curve table")).toBeTruthy();
  });
});

describe("CDSW market inputs are never stale", () => {
  it("stops sending the spread and recovery when they are cleared", () => {
    setMockFn({ state: "ok", data: okPayload() });
    render(<CDSWPane code="CDSW" />);
    const spread = screen.getByLabelText("Market CDS spread in basis points");
    const recovery = screen.getByLabelText("Recovery rate percent");
    fireEvent.change(spread, { target: { value: "120" } });
    fireEvent.change(recovery, { target: { value: "40" } });
    expect(calls[calls.length - 1].params).toMatchObject({ spread_bps: 120, recovery_pct: 40 });
    fireEvent.change(spread, { target: { value: "" } });
    fireEvent.change(recovery, { target: { value: "" } });
    expect(calls[calls.length - 1].params).not.toHaveProperty("spread_bps");
    expect(calls[calls.length - 1].params).not.toHaveProperty("recovery_pct");
  });

  it("shows pending, not priced, before a payload arrives", () => {
    setMockFn({ state: "loading", data: undefined });
    render(<CDSWPane code="CDSW" />);
    expect(screen.queryByText("priced")).toBeNull();
    expect(screen.getByText("pending")).toBeTruthy();
  });
});
