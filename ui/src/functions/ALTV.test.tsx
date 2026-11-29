/**
 * ALTV pane — calculator contract tests.
 *
 * Pins: the startup defaults send every method block (berkus and scorecard in
 * the same units as the other methods); the hedge fund tab sends monthly returns
 * as decimals; the private fund tab sends dated flows; an invalid input is named
 * and blocks the request; results render from the backend envelope.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ALTVPane } from "./ALTV";

interface MockFn {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown } | undefined;
  error?: Error | null;
}

const mockFn: MockFn = { state: "ok", data: undefined, error: null };
const calls: {
  params?: Record<string, unknown>;
  enabled?: boolean;
  autoRefreshMs?: unknown;
}[] = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: {
    params?: Record<string, unknown>;
    enabled?: boolean;
    autoRefreshMs?: unknown;
  }) => {
    calls.push({
      params: args.params,
      enabled: args.enabled,
      autoRefreshMs: args.autoRefreshMs,
    });
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error ?? null,
      refetch: () => undefined,
    };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    BarChart: () => null,
    TimeSeriesChart: () => null,
  };
});

function lastCall() {
  return calls[calls.length - 1];
}

function lastPayload(): Record<string, unknown> {
  return JSON.parse(String(lastCall().params?.payload)) as Record<string, unknown>;
}

beforeEach(() => {
  calls.length = 0;
  mockFn.state = "ok";
  mockFn.data = undefined;
  mockFn.error = null;
});

afterEach(() => {
  cleanup();
});

describe("ALTVPane", () => {
  it("sends every startup method block with units matching the other methods", () => {
    render(<ALTVPane code="ALTV" />);
    expect(lastCall().params?.analysis).toBe("startup");
    expect(lastCall().autoRefreshMs).toBe(false);
    const payload = lastPayload();
    expect(payload.vc).toMatchObject({ exit_value: 500, years_to_exit: 5, retention: 0.7 });
    const berkus = payload.berkus as {
      max_per_factor: number;
      berkus_scores: Record<string, number>;
    };
    expect(berkus.max_per_factor).toBe(0.5);
    expect(berkus.berkus_scores.sound_idea).toBe(0.5);
    const scorecard = payload.scorecard as { scorecard_weights: Record<string, number> };
    const weightSum = Object.values(scorecard.scorecard_weights).reduce((a, b) => a + b, 0);
    expect(weightSum).toBeCloseTo(1);
    expect(payload.first_chicago).toMatchObject({ target_return: 0.4, investment: 5 });
    expect(payload.required_exit).toMatchObject({ exit_metric: 20 });
  });

  it("names an invalid startup input and blocks the request", () => {
    render(<ALTVPane code="ALTV" />);
    fireEvent.change(screen.getByLabelText("Exit value ($m)"), { target: { value: "x" } });
    expect(screen.getByRole("status", { name: "Input problems" }).textContent).toContain(
      "Exit value: must be a number",
    );
    expect(lastCall().enabled).toBe(false);
  });

  it("sends hedge fund monthly returns as decimals", async () => {
    render(<ALTVPane code="ALTV" />);
    fireEvent.click(screen.getByRole("tab", { name: "Hedge fund fees" }));
    await waitFor(() => expect(lastCall().params?.analysis).toBe("hedge_fund"));
    const returns = lastPayload().monthly_returns as number[];
    expect(returns).toHaveLength(12);
    expect(returns[0]).toBeCloseTo(0.012);
    expect(lastPayload().performance_fee).toBeCloseTo(0.2);
  });

  it("sends private fund cash flows as dated rows with negative contributions", async () => {
    render(<ALTVPane code="ALTV" />);
    fireEvent.click(screen.getByRole("tab", { name: "Private funds" }));
    await waitFor(() => expect(lastCall().params?.analysis).toBe("private_funds"));
    const flows = lastPayload().cash_flows as { date: string; amount: number }[];
    expect(flows[0]).toEqual({ date: "2021-03-31", amount: -10 });
    expect(flows.some((f) => f.amount > 0)).toBe(true);
  });

  it("renders real estate results from the backend envelope", () => {
    mockFn.data = {
      data: {
        status: "ok",
        analysis: "real_estate",
        as_of: "2026-11-29T00:00:00+00:00",
        result: {
          noi: 500000,
          going_in_cap_rate: 0.065,
          dcf_value: 7000000,
          dcf_value_vs_price_pct: 0.4,
          loan_amount: 3000000,
          annual_debt_service: 200000,
          equity_invested: 2000000,
          dscr_min_x: 1.8,
          cash_on_cash_by_year: [0.15],
          schedule: [],
          warnings: [],
        },
      },
    };
    render(<ALTVPane code="ALTV" />);
    fireEvent.click(screen.getByRole("tab", { name: "Real estate" }));
    expect(screen.getByText("6.5%")).toBeTruthy();
    expect(screen.getByText("$500,000")).toBeTruthy();
  });

  it("shows the backend reason when an analysis input is invalid", () => {
    mockFn.data = {
      data: {
        status: "input_error",
        analysis: "startup",
        reason: "missing risk ratings: management",
      },
    };
    render(<ALTVPane code="ALTV" />);
    expect(screen.getByText("missing risk ratings: management")).toBeTruthy();
  });
});

describe("ALTVPane income, contract and market analysers", () => {
  it("shows only the return inputs the chosen annuity type reads", async () => {
    render(<ALTVPane code="ALTV" />);
    fireEvent.click(screen.getByRole("tab", { name: "Income and contracts" }));
    await waitFor(() => expect(lastCall().params?.analysis).toBe("annuity"));
    expect(screen.getByLabelText(/^Crediting rate/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/^Contract type/), { target: { value: "indexed" } });
    expect(screen.queryByLabelText(/^Crediting rate/)).toBeNull();
    expect(screen.getByLabelText(/^Participation rate/)).toBeTruthy();
    expect(screen.getByLabelText(/^Cap/)).toBeTruthy();
  });

  it("leaves a blank annuity return input out of the payload instead of sending zero", async () => {
    render(<ALTVPane code="ALTV" />);
    fireEvent.click(screen.getByRole("tab", { name: "Income and contracts" }));
    await waitFor(() => expect(lastPayload().annuity_type).toBe("fixed"));
    const payload = lastPayload();
    expect(payload.crediting_rate).toBeUndefined();
    expect(payload.payout_rate).toBeCloseTo(0.03);
    expect(payload.mortality_expense_pct).toBeUndefined();
  });

  it("sends a covered call strike and omits the blank premium so the backend can read the chain", async () => {
    render(<ALTVPane code="ALTV" />);
    fireEvent.click(screen.getByRole("tab", { name: "Income and contracts" }));
    fireEvent.click(screen.getByRole("tab", { name: "Covered call" }));
    fireEvent.change(screen.getByLabelText(/^Strike/), { target: { value: "105" } });
    await waitFor(() => expect(lastCall().params?.analysis).toBe("covered_call"));
    await waitFor(() => expect(lastPayload().strike).toBe(105));
    expect(lastPayload().premium).toBeUndefined();
  });

  it("names the missing live series when a market source is unavailable", () => {
    mockFn.data = {
      data: {
        status: "provider_unavailable",
        analysis: "tips_ibond",
        reason: "Live data unavailable from FRED fredgraph.csv (keyless); missing: DFII10.",
        live_missing: ["DFII10"],
      },
    };
    render(<ALTVPane code="ALTV" />);
    fireEvent.click(screen.getByRole("tab", { name: "Income and contracts" }));
    fireEvent.click(screen.getByRole("tab", { name: "TIPS and I-bond" }));
    const notice = screen.getByRole("status").textContent ?? "";
    expect(notice).toContain("DFII10");
    expect(notice).toContain("No value is substituted");
  });

  it("sends the commodity root and contract count for the futures basis", async () => {
    render(<ALTVPane code="ALTV" />);
    fireEvent.click(screen.getByRole("tab", { name: "Commodities and digital" }));
    fireEvent.click(screen.getByRole("tab", { name: "Futures basis" }));
    await waitFor(() => expect(lastCall().params?.analysis).toBe("commodity_basis"));
    expect(lastPayload().root).toBe("CL");
    expect(lastPayload().contracts).toBe(4);
  });
});
