/**
 * SWPM pane — honest states, input sending and tab interaction.
 *
 * useFunction and the viz charts are replaced with stubs: the tests assert what
 * the pane sends and renders, not canvas output. Missing values must show as
 * em-dashes, and the fixed rate must not be sent until the user enters one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SWPMPane } from "./SWPM";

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
    BarChart: (props: { categories: string[]; testId?: string }) =>
      React.createElement("div", {
        "data-testid": "bar-chart",
        "data-categories": props.categories.join("|"),
      }),
    TimeSeriesChart: (props: { series: unknown[]; testId?: string }) =>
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
      direction: "PAYER",
      pay_or_receive: "pay fixed / receive floating",
      swap_value: -2475.25,
      par_swap_rate: 3.994489,
      fixed_leg_pv: 1796611.97,
      floating_leg_pv: 1794136.72,
      dv01: {
        position: 4242.9,
        fixed_leg: -469.47,
        floating_leg: 3773.43,
        unit: "PV change per +1bp",
      },
      first_floating_fixing: { source: "FRED SOFR", value_pct: 3.9, as_of: "2026-11-20" },
      fixed_schedule: [
        {
          period: 1,
          end_years: 0.5,
          pay_date: "2027-05-20",
          accrual: 0.5,
          discount_factor: 0.98,
          fixed_rate_pct: 4,
          fixed_cashflow: 200000,
          fixed_pv: 196000,
        },
      ],
      floating_schedule: [
        {
          period: 1,
          end_years: 0.25,
          pay_date: "2027-02-20",
          accrual: 0.25,
          discount_factor: 0.99,
          rate_pct: 3.9,
          rate_source: "sofr_fixing",
          float_cashflow: 97500,
          float_pv: 96525,
        },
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
    sources: ["fred", "fred:SOFR"],
    elapsed_ms: 12,
  };
}

function inputRequiredPayload() {
  const payload = okPayload();
  return {
    data: {
      ...payload.data,
      status: "input_required",
      reason: "fixed_rate_pct is not supplied.",
      missing_inputs: ["fixed_rate_pct"],
      swap_value: null,
      fixed_leg_pv: null,
      dv01: {
        position: null,
        fixed_leg: null,
        floating_leg: 3773.43,
        unit: "PV change per +1bp",
      },
    },
    sources: ["fred"],
    elapsed_ms: 9,
  };
}

function unavailablePayload() {
  return {
    data: {
      status: "provider_unavailable",
      reason:
        "Treasury curve unavailable (FRED returned fewer than two usable DGS* Treasury yields). No swap is valued without a live curve.",
      rows: [],
      fixed_schedule: [],
      floating_schedule: [],
      curve_basis: CURVE_BASIS,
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

describe("SWPM pane states", () => {
  it("shows the valuation KPIs from an ok payload with signed swap value", () => {
    setMockFn({ state: "ok", data: okPayload() });
    render(<SWPMPane code="SWPM" />);
    expect(screen.getAllByText("−2,475").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("3.9945%")).toBeTruthy();
    expect(screen.getByText("Swap value")).toBeTruthy();
    expect(screen.getByText("FRED live")).toBeTruthy();
  });

  it("shows input_required with the par rate and no swap value or fixed leg", () => {
    setMockFn({ state: "ok", data: inputRequiredPayload() });
    render(<SWPMPane code="SWPM" />);
    expect(screen.getByText(/Fixed rate not entered\./)).toBeTruthy();
    expect(screen.getByText("3.9945%")).toBeTruthy();
    // The swap value and the fixed leg are em-dashes, never zero.
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText("+0")).toBeNull();
    expect(screen.getAllByText("needs fixed rate").length).toBeGreaterThanOrEqual(1);
  });

  it("names the provider outage and does not show a model value", () => {
    setMockFn({ state: "ok", data: unavailablePayload() });
    render(<SWPMPane code="SWPM" />);
    expect(screen.getByText("Treasury curve unavailable")).toBeTruthy();
    expect(screen.getByText(/fewer than two usable DGS/)).toBeTruthy();
    expect(screen.getByText("unavailable")).toBeTruthy();
    expect(screen.queryByText("3.9945%")).toBeNull();
  });

  it("renders the loading state without a payload", () => {
    setMockFn({ state: "loading", data: undefined });
    render(<SWPMPane code="SWPM" />);
    expect(screen.queryByText("Swap value")).toBeNull();
  });
});

describe("SWPM pane inputs", () => {
  it("does not send a fixed rate until the user enters one", () => {
    setMockFn({ state: "ok", data: inputRequiredPayload() });
    render(<SWPMPane code="SWPM" />);
    const last = calls[calls.length - 1];
    expect(last.code).toBe("SWPM");
    expect(last.params).not.toHaveProperty("fixed_rate_pct");
    expect(last.params).toMatchObject({
      tenor_years: 5,
      direction: "payer",
      use_sofr: true,
    });
  });

  it("sends the fixed rate once typed, accepting a decimal comma", () => {
    setMockFn({ state: "ok", data: okPayload() });
    render(<SWPMPane code="SWPM" />);
    fireEvent.change(screen.getByLabelText("Fixed rate percent"), {
      target: { value: "4,25" },
    });
    const last = calls[calls.length - 1];
    expect(last.params?.fixed_rate_pct).toBe(4.25);
  });

  it("does not send an out-of-range fixed rate", () => {
    setMockFn({ state: "ok", data: okPayload() });
    render(<SWPMPane code="SWPM" />);
    fireEvent.change(screen.getByLabelText("Fixed rate percent"), {
      target: { value: "90" },
    });
    const last = calls[calls.length - 1];
    expect(last.params).not.toHaveProperty("fixed_rate_pct");
  });
});

describe("SWPM pane tabs", () => {
  it("shows the fixed-leg schedule by default and the floating leg on toggle", () => {
    setMockFn({ state: "ok", data: okPayload() });
    render(<SWPMPane code="SWPM" />);
    fireEvent.click(screen.getByRole("tab", { name: "Cash flows" }));
    expect(screen.getByLabelText("Fixed leg cash flows")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "FLOATING LEG" }));
    expect(screen.getByLabelText("Floating leg cash flows")).toBeTruthy();
  });

  it("renders the curve chart on the curve tab", () => {
    setMockFn({ state: "ok", data: okPayload() });
    render(<SWPMPane code="SWPM" />);
    fireEvent.click(screen.getByRole("tab", { name: "Curve" }));
    expect(screen.getByTestId("ts-chart")).toBeTruthy();
  });

  it("renders the leg PV chart with both legs on the valuation tab", () => {
    setMockFn({ state: "ok", data: okPayload() });
    render(<SWPMPane code="SWPM" />);
    expect(screen.getByTestId("bar-chart").getAttribute("data-categories")).toBe(
      "Fixed leg|Floating leg",
    );
  });
});

describe("SWPM fixed rate is never stale", () => {
  it("stops sending the fixed rate when the field is cleared", () => {
    setMockFn({ state: "ok", data: okPayload() });
    render(<SWPMPane code="SWPM" />);
    const field = screen.getByLabelText("Fixed rate percent");
    fireEvent.change(field, { target: { value: "4.25" } });
    expect(calls[calls.length - 1].params?.fixed_rate_pct).toBe(4.25);
    fireEvent.change(field, { target: { value: "" } });
    expect(calls[calls.length - 1].params).not.toHaveProperty("fixed_rate_pct");
  });

  it("stops sending the fixed rate on unparsable text and keeps a lone minus sign", () => {
    setMockFn({ state: "ok", data: okPayload() });
    render(<SWPMPane code="SWPM" />);
    const field = screen.getByLabelText("Fixed rate percent") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "4" } });
    fireEvent.change(field, { target: { value: "-" } });
    expect(calls[calls.length - 1].params).not.toHaveProperty("fixed_rate_pct");
    expect(field.value).toBe("-");
    fireEvent.change(field, { target: { value: "-2.5" } });
    expect(calls[calls.length - 1].params?.fixed_rate_pct).toBe(-2.5);
  });

  it("shows pending, not FRED live, before a payload arrives", () => {
    setMockFn({ state: "loading", data: undefined });
    render(<SWPMPane code="SWPM" />);
    expect(screen.queryByText("FRED live")).toBeNull();
    expect(screen.getByText("pending")).toBeTruthy();
  });
});
