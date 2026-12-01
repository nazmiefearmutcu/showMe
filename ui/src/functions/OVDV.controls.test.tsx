/**
 * OVDV control strip (pane level): the strip is generated from the seed manifest,
 * every change re-issues the query with the backend parameter name, the captions
 * say seed default or user choice, and a DTE window with no tenor shows the reason.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { FunctionManifest, InputSpec } from "@/manifest/types";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?:
    | {
        data?: unknown;
        sources?: string[];
        elapsed_ms?: number;
        status?: string;
        reason?: string;
      }
    | undefined;
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };
const refetchMock = vi.fn();
const recordedCalls: Array<{ params?: Record<string, unknown> }> = [];
const mockManifest: { value: FunctionManifest | null } = { value: null };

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
  useVisibilityTick: () => 0,
}));

vi.mock("@/manifest/registry", () => ({
  useManifest: () => mockManifest.value,
}));

import { OVDVPane } from "./OVDV";

function spec(name: string, patch: Partial<InputSpec>): InputSpec {
  return {
    name,
    label: name,
    control: "number",
    required: false,
    description: `${name} help`,
    depends_on: [],
    ...patch,
  } as InputSpec;
}

function seedManifest(): FunctionManifest {
  return {
    code: "OVDV",
    name: "FX Option Volatility Surface",
    category: "fx",
    intent: "test",
    asset_classes: ["fx"],
    inputs: [
      spec("dte_min", { label: "DTE min", min: 0, max: 3650, step: 1, unit: "days" }),
      spec("dte_max", { label: "DTE max", min: 0, max: 3650, step: 1, unit: "days" }),
      spec("strike_window_pct", {
        label: "Strike window",
        min: 0,
        max: 100,
        step: 5,
        unit: "%",
      }),
      spec("iv_method", {
        label: "IV method",
        control: "select",
        options: ["realized_stdev", "realized_ewma"],
        description: "FX option quotes are not available, so there is no solver to choose.",
      }),
      spec("risk_reversal_25d", {
        label: "25Δ RR",
        min: -0.1,
        max: 0.1,
        step: 0.0001,
        unit: "vol",
        description: "Optional 25-delta risk reversal.",
      }),
      spec("butterfly_25d", {
        label: "25Δ BF",
        min: 0,
        max: 0.1,
        step: 0.0001,
        unit: "vol",
        description: "Optional 25-delta butterfly.",
      }),
      spec("lookback", {
        label: "Lookback",
        control: "select",
        options: ["1D", "5D", "1M", "3M", "1Y"],
        description: "Realized-vol history window.",
      }),
      spec("start_date", { label: "Start date", control: "text", description: "First day." }),
      spec("end_date", { label: "End date", control: "text", description: "Last day." }),
    ],
    defaults: { strike_window_pct: 0, iv_method: "realized_stdev", lookback: "1Y" },
  } as unknown as FunctionManifest;
}

function okPayload() {
  return {
    data: {
      pair: "EURUSD",
      as_of: "2026-09-11T00:00:00+00:00",
      vol_source: "live_realized_vol",
      data_mode: "delayed_reference",
      tenors: ["1W", "1M"],
      surface: [
        {
          pair: "EURUSD",
          tenor: "1W",
          delta: "ATM",
          vol: 6.45,
          vol_decimal: 0.0645,
          source_mode: "live_realized_vol",
        },
        {
          pair: "EURUSD",
          tenor: "1M",
          delta: "ATM",
          vol: 7.2,
          vol_decimal: 0.072,
          source_mode: "live_realized_vol",
        },
      ],
      series: [
        { tenor: "1W", atm_vol_pct: 6.45 },
        { tenor: "1M", atm_vol_pct: 7.2 },
      ],
      cards: { atm_vol_pct: 7.2 },
      warnings: [],
      methodology: "test",
    },
    sources: ["yfinance"],
    elapsed_ms: 12,
  };
}

beforeEach(() => {
  localStorage.clear();
  mockFn.state = "ok";
  mockFn.data = okPayload();
  mockFn.error = null;
  mockManifest.value = seedManifest();
  refetchMock.mockReset();
  recordedCalls.length = 0;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function lastParams(): Record<string, unknown> | undefined {
  return recordedCalls[recordedCalls.length - 1]?.params;
}

describe("OVDV control strip", () => {
  it("renders the four seed controls with the seed's labels", () => {
    render(<OVDVPane code="OVDV" />);
    const strip = screen.getByTestId("ovdv-control-strip");
    expect(strip).toBeTruthy();
    expect(screen.getByRole("spinbutton", { name: "DTE min" })).toBeTruthy();
    expect(screen.getByRole("spinbutton", { name: "DTE max" })).toBeTruthy();
    expect(screen.getByRole("spinbutton", { name: "Strike window" })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "IV method" })).toBeTruthy();
  });

  it("explains the IV method with the seed's own help text, since there is no solver", () => {
    render(<OVDVPane code="OVDV" />);
    expect(screen.getByTestId("ovdv-iv-method-note").textContent).toContain(
      "no solver to choose",
    );
  });

  it("says the controls appear once the seed loads, and sends no control values meanwhile", () => {
    mockManifest.value = null;
    render(<OVDVPane code="OVDV" />);
    expect(screen.queryByTestId("ovdv-control-strip")).toBeNull();
    expect(screen.getByTestId("ovdv-strip-pending").textContent).toContain(
      "seed manifest loads",
    );
    expect(lastParams()).toEqual({ pair: "EURUSD" });
  });

  it("states each seed default and the blank DTE bounds as seed defaults", () => {
    render(<OVDVPane code="OVDV" />);
    const strip = screen.getByTestId("ovdv-control-strip");
    expect(strip.textContent).toContain("no lower bound (seed)");
    expect(strip.textContent).toContain("no upper bound (seed)");
    expect(strip.textContent).toContain("default All delta buckets (seed)");
    expect(strip.textContent).toContain("default Realized stdev (seed)");
  });

  it("sends dte_max when the user sets an upper bound, and reissues the query", () => {
    render(<OVDVPane code="OVDV" />);
    fireEvent.change(screen.getByRole("spinbutton", { name: "DTE max" }), {
      target: { value: "30" },
    });
    expect(lastParams()).toEqual({ pair: "EURUSD", dte_max: 30 });
    expect(screen.getByTestId("ovdv-control-strip").textContent).toContain("30 days (you)");
  });

  it("sends dte_min alongside the pair when the user sets a lower bound", () => {
    render(<OVDVPane code="OVDV" />);
    fireEvent.change(screen.getByRole("spinbutton", { name: "DTE min" }), {
      target: { value: "7" },
    });
    expect(lastParams()).toEqual({ pair: "EURUSD", dte_min: 7 });
  });

  it("sends the strike window and the IV method only once the user changes them, and persists them", () => {
    render(<OVDVPane code="OVDV" />);
    fireEvent.change(screen.getByRole("spinbutton", { name: "Strike window" }), {
      target: { value: "8" },
    });
    expect(lastParams()).toEqual({ pair: "EURUSD", strike_window_pct: 8 });
    expect(localStorage.getItem("showme.ovdv.strike-window")).toBe("8");
    expect(screen.getByTestId("ovdv-control-strip").textContent).toContain(
      "± 8% of forward (you); seed default All delta buckets",
    );

    fireEvent.change(screen.getByRole("combobox", { name: "IV method" }), {
      target: { value: "realized_ewma" },
    });
    expect(lastParams()).toEqual({
      pair: "EURUSD",
      strike_window_pct: 8,
      iv_method: "realized_ewma",
    });
    expect(localStorage.getItem("showme.ovdv.iv-method")).toBe("realized_ewma");
    expect(screen.getByTestId("ovdv-control-strip").textContent).toContain(
      "Realized EWMA (λ 0.94) (you); seed default Realized stdev",
    );
  });

  it("keeps the strike window within the seed's 0 to 100 bound", () => {
    render(<OVDVPane code="OVDV" />);
    fireEvent.change(screen.getByRole("spinbutton", { name: "Strike window" }), {
      target: { value: "250" },
    });
    expect(lastParams()).toEqual({ pair: "EURUSD", strike_window_pct: 100 });
  });

  it("offers no manual Refresh button and no auto-refresh toggle", () => {
    render(<OVDVPane code="OVDV" />);
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /auto/i })).toBeNull();
  });

  it("shows the backend reason when the DTE window leaves no tenor, and keeps the strip for correction", () => {
    mockFn.data = {
      status: "no_tenors_in_range",
      data: {
        status: "no_tenors_in_range",
        reason:
          "No requested tenor (1W, 1M) falls inside the DTE window of 0 to 3 days; no surface is drawn.",
      },
      sources: [],
      elapsed_ms: 4,
    };
    render(<OVDVPane code="OVDV" />);
    expect(screen.getByText(/falls inside the DTE window of 0 to 3 days/)).toBeTruthy();
    expect(screen.getByTestId("ovdv-control-strip")).toBeTruthy();
  });

  it("leaves the 25Δ quotes blank and draws no smile until the user types both", () => {
    render(<OVDVPane code="OVDV" />);
    const strip = screen.getByTestId("ovdv-control-strip");
    expect(strip.textContent).toContain("not quoted (blank)");
    expect(lastParams()).toEqual({ pair: "EURUSD" });

    fireEvent.change(screen.getByRole("spinbutton", { name: "25Δ RR" }), {
      target: { value: "0.002" },
    });
    expect(lastParams()).toEqual({ pair: "EURUSD", risk_reversal_25d: 0.002 });
    expect(strip.textContent).toContain("0.2 vol pts (you)");

    fireEvent.change(screen.getByRole("spinbutton", { name: "25Δ BF" }), {
      target: { value: "0.0015" },
    });
    expect(lastParams()).toEqual({
      pair: "EURUSD",
      risk_reversal_25d: 0.002,
      butterfly_25d: 0.0015,
    });
  });

  it("keeps the strike window at its last value when the field is cleared, rather than snapping to 0", () => {
    render(<OVDVPane code="OVDV" />);
    const input = screen.getByRole("spinbutton", { name: "Strike window" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "8" } });
    expect(lastParams()).toEqual({ pair: "EURUSD", strike_window_pct: 8 });
    fireEvent.change(input, { target: { value: "" } });
    expect(lastParams()).toEqual({ pair: "EURUSD", strike_window_pct: 8 });
    expect(input.value).toBe("8");
  });

  it("shows the 1M ATM as a gap when no 1M tenor is in the window, not a neighbour's vol", () => {
    const payload: { data: Record<string, unknown>; sources: string[]; elapsed_ms: number } =
      okPayload();
    payload.data = {
      ...payload.data,
      tenors: ["1W", "3M"],
      atm_vol_pct: null,
      atm_1m_vol_pct: null,
      cards: {},
    };
    mockFn.data = payload;
    render(<OVDVPane code="OVDV" />);
    expect(screen.getByText("no 1M tenor in window")).toBeTruthy();
    const card = screen.getByText("ATM vol (1M)").closest(".stat-card") as HTMLElement;
    expect(card.textContent).toContain("—");
    expect(card.textContent).not.toContain("7.20");
  });

  it("names a rejected control value in the empty state title", () => {
    mockFn.data = {
      status: "input_error",
      data: {
        status: "input_error",
        reason: "iv_method 'newton' is not supported; choose one of realized_stdev, realized_ewma",
      },
      sources: [],
      elapsed_ms: 3,
    };
    render(<OVDVPane code="OVDV" />);
    expect(screen.getByText("Check the OVDV controls")).toBeTruthy();
    expect(screen.getByText(/iv_method 'newton' is not supported/)).toBeTruthy();
  });
});

describe("OVDV Period row: lookback presets and a start/end date range", () => {
  it("offers the seed's lookback presets and sends nothing at the seed default", () => {
    render(<OVDVPane code="OVDV" />);
    const row = screen.getByTestId("ovdv-period-row");
    expect(row.textContent).toContain("default 1 year (seed)");
    const lookback = within(screen.getByLabelText("Lookback"));
    expect(lookback.getByRole("button", { name: "3 months" })).toBeTruthy();
    expect(lastParams()).toEqual({ pair: "EURUSD" });
  });

  it("sends the lookback the user picks and persists it", () => {
    render(<OVDVPane code="OVDV" />);
    fireEvent.click(within(screen.getByLabelText("Lookback")).getByRole("button", { name: "3 months" }));
    expect(lastParams()).toEqual({ pair: "EURUSD", lookback: "3M" });
    expect(localStorage.getItem("showme.ovdv.lookback")).toBe("3M");
  });

  it("sends a start date and says it overrides the lookback", () => {
    render(<OVDVPane code="OVDV" />);
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2026-06-01" } });
    expect(lastParams()).toEqual({ pair: "EURUSD", start_date: "2026-06-01" });
    expect(screen.getByTestId("ovdv-period-row").textContent).toContain(
      "From 2026-06-01 to the latest close (dates override the lookback)",
    );
  });

  it("sends the end date with the lookback that counts back from it", () => {
    render(<OVDVPane code="OVDV" />);
    fireEvent.click(within(screen.getByLabelText("Lookback")).getByRole("button", { name: "1 month" }));
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2026-09-30" } });
    expect(lastParams()).toEqual({ pair: "EURUSD", lookback: "1M", end_date: "2026-09-30" });
  });

  it("clears both dates and returns to the lookback", () => {
    render(<OVDVPane code="OVDV" />);
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2026-06-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear dates" }));
    expect(lastParams()).toEqual({ pair: "EURUSD" });
    expect((screen.getByLabelText("Start date") as HTMLInputElement).value).toBe("");
  });

  it("states the window the backend applied, not the typed dates it ignored", () => {
    const base = okPayload();
    mockFn.data = {
      ...base,
      data: {
        ...base.data,
        history: {
          source: "lookback",
          lookback: "1Y",
          lookback_source: "seed_default",
          start_date: null,
          end_date: null,
          warnings: ["start_date is after end_date, so the date range is ignored."],
        },
      },
    } as typeof mockFn.data;
    render(<OVDVPane code="OVDV" />);
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2026-09-01" } });
    fireEvent.change(screen.getByLabelText("End date"), { target: { value: "2026-06-01" } });
    const caption = screen.getByTestId("ovdv-period-caption").textContent ?? "";
    expect(caption).toBe("1 year of history (seed default)");
    expect(caption).not.toContain("dates override");
  });

  it("keeps the stored lookback in place when the seed does not offer it", () => {
    localStorage.setItem("showme.ovdv.lookback", "10Y");
    render(<OVDVPane code="OVDV" />);
    expect(lastParams()).toEqual({ pair: "EURUSD" });
    expect(screen.getByTestId("ovdv-period-row").textContent).toContain("default 1 year (seed)");
  });
});
