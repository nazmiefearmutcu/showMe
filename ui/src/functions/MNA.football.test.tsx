/**
 * MNA football-field prefill and regression view.
 *
 * Pins: the valuation ranges are prefilled from the DCFS grid and the RV implied
 * price for the symbol (no placeholder numbers); the reverse-DCF inputs and the
 * LBO band inputs reach the backend payload; an edited table is no longer
 * overwritten and "Reset to model outputs" restores the model rows; the regression
 * view sends the deal rows and shows an honest insufficient-data state.
 *
 * useFunction answers per function code, so each call's params can be checked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MNAPane } from "./MNA";

interface Answer {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown } | undefined;
  error?: Error | null;
}

const answers: Record<string, Answer> = {};
const calls: { code: string; params?: Record<string, unknown>; symbol?: string }[] = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: {
    code: string;
    params?: Record<string, unknown>;
    symbol?: string;
  }) => {
    calls.push({ code: args.code, params: args.params, symbol: args.symbol });
    const a = answers[args.code] ?? { state: "idle" };
    return {
      state: a.state,
      data: a.data,
      error: a.error ?? null,
      refetch: () => undefined,
    };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    BarChart: () => null,
    Heatmap: () => null,
    TimeSeriesChart: () => null,
    Histogram: () => null,
  };
});

const DCFS_OK = {
  status: "ok",
  grid: [
    { wacc: 0.085, g_terminal: 0.02, fair_value_per_share: 31.25 },
    { wacc: 0.09, g_terminal: 0.025, fair_value_per_share: 44.5 },
    { wacc: 0.095, g_terminal: 0.03, fair_value_per_share: null },
  ],
  assumptions: {
    starting_fcfe: 1.2e9,
    years: 5,
    g_terminal: 0.025,
    discount_rate: 0.09,
    shares_outstanding: 1.0e9,
  },
};

const RV_OK = {
  status: "ok",
  implied_price: { low: 28.1, high: 39.4, currency: "USD" },
};

function lastCallFor(code: string) {
  return [...calls].reverse().find((c) => c.code === code);
}

function lastMnaPayload(): Record<string, unknown> {
  const call = lastCallFor("MNA");
  return JSON.parse(String(call?.params?.payload ?? "{}")) as Record<string, unknown>;
}

beforeEach(() => {
  calls.length = 0;
  for (const key of Object.keys(answers)) delete answers[key];
  answers.DCFS = { state: "ok", data: { data: DCFS_OK } };
  answers.RV = { state: "ok", data: { data: RV_OK } };
  answers.MNA = { state: "ok", data: undefined };
});

afterEach(() => {
  cleanup();
});

function openFootball() {
  fireEvent.click(screen.getByRole("tab", { name: "Premium & football field" }));
  const views = screen.getByRole("tablist", { name: "Premium views" });
  fireEvent.click(within(views).getByRole("tab", { name: "Football field" }));
}

describe("MNA football field prefill", () => {
  it("fills the valuation ranges from the DCFS grid and the RV implied price", async () => {
    render(<MNAPane code="MNA" symbol="AAPL" />);
    openFootball();
    await waitFor(() =>
      expect(
        screen.getByDisplayValue("DCFS sensitivity (Ke x terminal growth)"),
      ).toBeTruthy(),
    );
    // The DCFS range is the lowest and highest fair value per share in the grid (blank cells ignored).
    expect(screen.getByDisplayValue("31.25")).toBeTruthy();
    expect(screen.getByDisplayValue("44.5")).toBeTruthy();
    expect(screen.getByDisplayValue("RV peer implied price")).toBeTruthy();
    expect(screen.getByDisplayValue("28.1")).toBeTruthy();
    expect(screen.getByDisplayValue("39.4")).toBeTruthy();
    // The DCFS and RV outputs are requested for the symbol.
    expect(calls.some((c) => c.code === "DCFS" && c.symbol === "AAPL")).toBe(true);
    expect(calls.some((c) => c.code === "RV" && c.symbol === "AAPL")).toBe(true);
  });

  it("shows no placeholder range when a source has no value", async () => {
    answers.RV = {
      state: "ok",
      data: { data: { status: "provider_unavailable", implied_price: null } },
    };
    render(<MNAPane code="MNA" symbol="AAPL" />);
    openFootball();
    await waitFor(() =>
      expect(
        screen.getByDisplayValue("DCFS sensitivity (Ke x terminal growth)"),
      ).toBeTruthy(),
    );
    const rvName = screen.getByDisplayValue("RV peer implied price");
    const row = rvName.closest("tr") as HTMLElement;
    const inputs = within(row).getAllByRole("textbox") as HTMLInputElement[];
    expect(inputs.map((i) => i.value)).toEqual(["RV peer implied price", "", ""]);
    expect(screen.queryByText("52-week range")).toBeNull();
    expect(screen.getByText(/RV \(provider_unavailable\)/)).toBeTruthy();
  });

  it("sends the reverse-DCF inputs from the DCFS base case with the football payload", async () => {
    render(<MNAPane code="MNA" symbol="AAPL" />);
    openFootball();
    await waitFor(() => expect(lastMnaPayload().reverse_dcf).toBeTruthy());
    expect(lastMnaPayload().reverse_dcf).toEqual({
      fcfe: 1.2e9,
      years: 5,
      terminal_growth: 0.025,
      discount_rate: 0.09,
      shares_outstanding: 1.0e9,
    });
    expect(lastCallFor("MNA")?.params?.analysis).toBe("football_field");
  });

  it("does not overwrite the table once the user has edited it, and reset restores the model rows", async () => {
    render(<MNAPane code="MNA" symbol="AAPL" />);
    openFootball();
    const low = await waitFor(() => screen.getByDisplayValue("31.25"));
    fireEvent.change(low, { target: { value: "33" } });
    expect(screen.getByText(/has your edits/)).toBeTruthy();
    // A later DCFS refresh does not replace the user's edit.
    answers.DCFS = {
      state: "ok",
      data: { data: { ...DCFS_OK, grid: [{ fair_value_per_share: 50 }] } },
    };
    fireEvent.change(screen.getByLabelText(/Valuation ranges \(\$\/share\) row 1 Low/), {
      target: { value: "33" },
    });
    expect(screen.queryByDisplayValue("50")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reset to model outputs" }));
    await waitFor(() =>
      expect(screen.getAllByDisplayValue("50").length).toBeGreaterThan(0),
    );
  });

  it("keeps the user's edits when the football view is left and reopened", async () => {
    render(<MNAPane code="MNA" symbol="AAPL" />);
    openFootball();
    const low = await waitFor(() => screen.getByDisplayValue("31.25"));
    fireEvent.change(low, { target: { value: "29" } });
    fireEvent.click(screen.getByRole("tab", { name: "Deal scanner" }));
    fireEvent.click(screen.getByRole("tab", { name: "Premium & football field" }));
    openFootball();
    await waitFor(() => expect(screen.getByDisplayValue("29")).toBeTruthy());
    expect(screen.queryByDisplayValue("31.25")).toBeNull();
  });

  it("does not price the LBO band from placeholder terms; it names the reason instead", async () => {
    render(<MNAPane code="MNA" symbol="AAPL" />);
    openFootball();
    await waitFor(() => expect(lastMnaPayload().lbo).toBeTruthy());
    const lbo = lastMnaPayload().lbo as Record<string, unknown>;
    expect(lbo.target_irr_low).toBeCloseTo(0.2);
    expect(lbo.target_irr_high).toBeCloseTo(0.25);
    expect(lbo.shares_outstanding).toBeUndefined();
    expect(lbo.payload).toBeUndefined();
    expect(String(lbo.reason)).toMatch(/placeholder terms/);
  });

  it("sends the LBO payload once the user has changed an LBO deal term", async () => {
    render(<MNAPane code="MNA" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("tab", { name: "LBO" }));
    fireEvent.change(screen.getByLabelText(/Entry EBITDA/), { target: { value: "120" } });
    openFootball();
    await waitFor(() =>
      expect(((lastMnaPayload().lbo as Record<string, unknown>) ?? {}).payload).toBeTruthy(),
    );
    const lbo = lastMnaPayload().lbo as Record<string, unknown>;
    expect((lbo.payload as Record<string, unknown>).entry_ebitda).toBe(120);
    expect(lbo.reason).toBeUndefined();
  });

  it("forwards the provider net debt from DCFS as the reverse-DCF net debt in $m", async () => {
    answers.DCFS = {
      state: "ok",
      data: { data: { ...DCFS_OK, assumptions: { ...DCFS_OK.assumptions, net_debt_millions: 250 } } },
    };
    render(<MNAPane code="MNA" symbol="AAPL" />);
    openFootball();
    await waitFor(() => expect(lastMnaPayload().reverse_dcf).toBeTruthy());
    expect((lastMnaPayload().reverse_dcf as Record<string, unknown>).net_debt).toBe(250);
  });
});

describe("MNA regression view", () => {
  it("sends the comparable deal rows as the regression payload", async () => {
    render(<MNAPane code="MNA" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("tab", { name: "Premium & football field" }));
    const views = screen.getByRole("tablist", { name: "Premium views" });
    fireEvent.click(within(views).getByRole("tab", { name: "Regression" }));
    fireEvent.click(screen.getByRole("button", { name: "Add Comparable deals row" }));
    fireEvent.change(screen.getByLabelText("Comparable deals row 1 Multiple (x)"), {
      target: { value: "9" },
    });
    fireEvent.change(screen.getByLabelText("Comparable deals row 1 Premium"), {
      target: { value: "30" },
    });
    fireEvent.change(screen.getByLabelText("Comparable deals row 1 Year"), {
      target: { value: "2021" },
    });
    // The calculation runs after the typing debounce, so the last call carries the regression payload.
    await waitFor(() => expect(lastCallFor("MNA")?.params?.analysis).toBe("regression"));
    await waitFor(() =>
      expect(lastMnaPayload().rows).toEqual([{ premium: 0.3, multiple: 9, year: 2021 }]),
    );
    expect(lastMnaPayload().target).toBe("premium");
  });

  it("shows an honest insufficient-data state instead of a fit", async () => {
    answers.MNA = {
      state: "ok",
      data: {
        data: {
          status: "ok",
          analysis: "regression",
          as_of: "2026-11-30T00:00:00+00:00",
          result: {
            status: "insufficient_data",
            target: "premium",
            rows_used: 3,
            rows_excluded: 0,
            required_rows: 8,
            reason:
              "3 usable deal rows; at least 8 complete rows (premium, multiple and year) are needed for a fit.",
          },
        },
      },
    };
    render(<MNAPane code="MNA" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("tab", { name: "Premium & football field" }));
    const views = screen.getByRole("tablist", { name: "Premium views" });
    fireEvent.click(within(views).getByRole("tab", { name: "Regression" }));
    expect(await screen.findByText(/Not enough data for a fit/)).toBeTruthy();
    expect(screen.getAllByText(/3 usable deal rows/).length).toBeGreaterThan(0);
  });

  it("renders coefficients and R squared when the fit is ok", async () => {
    answers.MNA = {
      state: "ok",
      data: {
        data: {
          status: "ok",
          analysis: "regression",
          as_of: "2026-11-30T00:00:00+00:00",
          result: {
            status: "ok",
            target: "premium",
            regressors: ["multiple", "year"],
            rows_used: 10,
            rows_excluded: 0,
            required_rows: 8,
            r_squared: 0.998,
            residual_df: 7,
            method: "OLS with intercept, numpy.linalg.lstsq",
            coefficients: [
              { term: "intercept", estimate: 0.1, std_error: 0.01, t_stat: 10 },
              { term: "multiple", estimate: 0.02, std_error: 0.001, t_stat: 20 },
              { term: "year", estimate: 0.005, std_error: 0.0005, t_stat: 10 },
            ],
          },
        },
      },
    };
    render(<MNAPane code="MNA" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("tab", { name: "Premium & football field" }));
    const views = screen.getByRole("tablist", { name: "Premium views" });
    fireEvent.click(within(views).getByRole("tab", { name: "Regression" }));
    expect(await screen.findByText("0.998")).toBeTruthy();
    expect(screen.getByText("intercept")).toBeTruthy();
    expect(screen.getByText("year")).toBeTruthy();
    expect(screen.getByText("0.0200")).toBeTruthy();
  });
});
