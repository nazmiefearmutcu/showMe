/**
 * CACS pane — corporate action calendar contract tests.
 *
 * Pins: provider_unavailable shows AwarenessUnavailable; the honest empty state; dividend and split
 * tables render with their columns; the factor shows as text with its direction; a missing value shows
 * the missing sentinel; the filters are sent to the function; the provider strip receives the datasets.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { CACSPane } from "./CACS";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: Record<string, unknown> | undefined;
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };
const calls: Array<{ code: string; params: Record<string, unknown> }> = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { code: string; params: Record<string, unknown> }) => {
    calls.push(args);
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error,
      refetch: vi.fn(),
    };
  },
}));

function setMockFn(next: MockFnState) {
  mockFn.state = next.state;
  mockFn.data = next.data;
  mockFn.error = next.error ?? null;
}

const ROWS = [
  {
    type: "dividend",
    symbol: "AAPL",
    company: "Apple",
    date: "2026-12-04",
    status: "confirmed",
    provider: "zacks",
    url: "https://z.example/aapl",
    amount: 0.26,
    currency: "USD",
    yield_pct: 0.41,
    pay_date: "2026-12-11",
    record_date: "2026-12-04",
    net_amount: null,
    market_cap_musd: 3900000,
  },
  {
    type: "split",
    symbol: "AAA",
    company: "Aaa Corp",
    date: "2026-12-04",
    status: "scheduled",
    provider: "zacks",
    ratio: "1.05:1",
    new_per_old: 1.05,
    kind: "forward",
    factor: "1.05-for-1",
    market_cap_musd: 800,
  },
  {
    type: "split",
    symbol: "BBB",
    company: null,
    date: "2026-12-06",
    status: "completed",
    provider: "zacks",
    ratio: "0.1250:1",
    new_per_old: 0.125,
    kind: "reverse",
    factor: "1-for-8",
    market_cap_musd: null,
  },
  {
    type: "dividend",
    symbol: "THYAO.IS",
    company: "Turkish Airlines",
    date: "2026-12-06",
    status: "confirmed",
    provider: "corp.kap_detail",
    url: null,
    amount: null,
    currency: "TRY",
    yield_pct: null,
    pay_date: null,
    market_cap_musd: null,
  },
];

const BY_DAY = [
  { date: "2026-12-04", dividends: 1, splits: 1 },
  { date: "2026-12-06", dividends: 1, splits: 1 },
];

beforeEach(() => {
  calls.length = 0;
  setMockFn({ state: "idle" });
});
afterEach(() => cleanup());

describe("CACSPane", () => {
  it("renders AwarenessUnavailable with the reason and no tables", () => {
    setMockFn({
      state: "ok",
      data: { data: { status: "provider_unavailable", reason: "no route", rows: [] } },
    });
    render(<CACSPane code="CACS" />);
    expect(screen.getByRole("alert").textContent).toContain("no route");
    expect(screen.queryByRole("table", { name: "Dividends" })).toBeNull();
  });

  it("shows the honest empty state when the window has no rows", () => {
    setMockFn({ state: "ok", data: { data: { status: "empty", rows: [], by_day: [] } } });
    render(<CACSPane code="CACS" />);
    expect(screen.getByText("No corporate actions in this window")).toBeTruthy();
    expect(screen.getByText(/Nothing is estimated/)).toBeTruthy();
  });

  it("renders rows in day groups with dividend and split tables and their columns", () => {
    setMockFn({ state: "ok", data: { data: { status: "ok", rows: ROWS, by_day: BY_DAY } } });
    render(<CACSPane code="CACS" />);
    const dividends = screen.getAllByRole("table", { name: "Dividends" });
    expect(dividends).toHaveLength(2);
    const headers = within(dividends[0]).getAllByRole("columnheader").map((th) => th.textContent);
    expect(headers).toEqual(["Symbol", "Ex-date", "Amount", "Yield %", "Pay date", "Mkt cap"]);
    const splits = screen.getAllByRole("table", { name: "Splits" });
    expect(splits).toHaveLength(2);
    const splitHeaders = within(splits[0]).getAllByRole("columnheader").map((th) => th.textContent);
    expect(splitHeaders).toEqual(["Symbol", "Date", "Factor", "New per old", "Mkt cap"]);
    expect(screen.getAllByRole("columnheader").every((th) => th.getAttribute("scope") === "col")).toBe(true);
  });

  it("shows the factor as text with its direction, and the new-per-old value", () => {
    setMockFn({ state: "ok", data: { data: { status: "ok", rows: ROWS, by_day: BY_DAY } } });
    render(<CACSPane code="CACS" />);
    expect(screen.getByText("1.05-for-1")).toBeTruthy();
    expect(screen.getByText("1-for-8")).toBeTruthy();
    const forwardRow = screen.getByText("1.05-for-1").closest("tr") as HTMLElement;
    expect(forwardRow.textContent).toContain("forward");
    expect(forwardRow.textContent).toContain("1.05");
    const reverseRow = screen.getByText("1-for-8").closest("tr") as HTMLElement;
    expect(reverseRow.textContent).toContain("reverse");
    expect(reverseRow.textContent).toContain("0.125");
  });

  it("shows the missing sentinel for a missing amount, yield, market cap or ratio", () => {
    setMockFn({ state: "ok", data: { data: { status: "ok", rows: ROWS, by_day: BY_DAY } } });
    render(<CACSPane code="CACS" />);
    const kap = screen.getByText("THYAO.IS").closest("tr") as HTMLElement;
    expect(kap.textContent).toContain("—");
    expect(kap.textContent).not.toContain("0.00");
    const noCompany = screen.getByText("BBB").closest("tr") as HTMLElement;
    expect(noCompany.textContent).toContain("—");
  });

  it("formats the amount with its currency and the market cap in USD", () => {
    setMockFn({ state: "ok", data: { data: { status: "ok", rows: ROWS, by_day: BY_DAY } } });
    render(<CACSPane code="CACS" />);
    const aapl = screen.getByText("AAPL").closest("tr") as HTMLElement;
    expect(aapl.textContent).toContain("0.26 USD");
    expect(aapl.textContent).toContain("0.41%");
    expect(aapl.textContent).toContain("$3.90T");
  });

  it("sends the filters: days, types, market and minimum market cap", () => {
    setMockFn({ state: "ok", data: { data: { status: "ok", rows: ROWS, by_day: BY_DAY } } });
    render(<CACSPane code="CACS" />);
    const first = calls.at(-1)!;
    expect(first.code).toBe("CACS");
    expect(first.params).toEqual({ days_ahead: 14, types: "dividend,split", market: "all" });

    fireEvent.click(screen.getByRole("button", { name: "Splits" }));
    fireEvent.click(screen.getByRole("button", { name: "Borsa Istanbul" }));
    fireEvent.change(screen.getByLabelText("Minimum market cap"), { target: { value: "1000" } });
    const last = calls.at(-1)!;
    expect(last.params).toEqual({ days_ahead: 14, types: "split", market: "tr", min_market_cap_musd: 1000 });
  });

  it("passes the Awareness dataset freshness to the provider strip", () => {
    setMockFn({
      state: "ok",
      data: {
        data: {
          status: "ok",
          rows: ROWS,
          by_day: BY_DAY,
          dataset_freshness: [
            { dataset: "corp", status: "stale", reason: "corp feed behind", newest_at: "2026-11-20T00:00:00+00:00" },
          ],
        },
      },
    });
    render(<CACSPane code="CACS" />);
    expect(screen.getByText(/corp data stale/)).toBeTruthy();
  });

  it("shows how many rows the market-cap floor hid, as a muted note", () => {
    setMockFn({
      state: "ok",
      data: {
        data: { status: "ok", rows: ROWS, by_day: BY_DAY, filters: { min_market_cap_musd: 100, dropped_no_market_cap: 3 } },
        warnings: [],
      },
    });
    render(<CACSPane code="CACS" />);
    expect(screen.getByText("3 rows without a market cap are hidden by the floor")).toBeTruthy();
  });

  it("reports the floor drop once (no duplicate backend warning) and in the singular for one row", () => {
    setMockFn({
      state: "ok",
      data: {
        data: { status: "ok", rows: ROWS, by_day: BY_DAY, filters: { min_market_cap_musd: 100, dropped_no_market_cap: 1 } },
        warnings: [
          "min_market_cap_musd: 1 row(s) with no market cap were dropped",
          "79 row(s) beyond limit=500 were not returned",
        ],
      },
    });
    render(<CACSPane code="CACS" />);
    expect(screen.getByText("1 row without a market cap is hidden by the floor")).toBeTruthy();
    expect(screen.queryByText(/with no market cap were dropped/)).toBeNull();
    expect(screen.getByText("79 row(s) beyond limit=500 were not returned")).toBeTruthy();
  });

  it("shows no floor note when nothing was dropped for want of a market cap", () => {
    setMockFn({
      state: "ok",
      data: {
        data: { status: "ok", rows: ROWS, by_day: BY_DAY, filters: { min_market_cap_musd: 0, dropped_no_market_cap: 0 } },
        warnings: [],
      },
    });
    render(<CACSPane code="CACS" />);
    expect(screen.queryByText(/hidden by the floor/)).toBeNull();
  });

  it("renders the answer warnings the way the other panes do, next to the rows", () => {
    setMockFn({
      state: "ok",
      data: {
        data: { status: "ok", rows: ROWS, by_day: BY_DAY, filters: { dropped_no_market_cap: 0 } },
        warnings: ["Yahoo blocked: provider coverage is partial", "50 row(s) beyond limit=500 were not returned"],
      },
    });
    render(<CACSPane code="CACS" />);
    expect(screen.getByText("Yahoo blocked: provider coverage is partial")).toBeTruthy();
    expect(screen.getByText("50 row(s) beyond limit=500 were not returned")).toBeTruthy();
    expect(screen.getByText("Apple")).toBeTruthy();
  });
});
