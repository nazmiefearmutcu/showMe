/**
 * FA pane — analytics tabs and the statement CSV export.
 *
 * useFunction, the persisted tab and SymbolBar are mocked so each test drives
 * the pane into a specific tab. downloadGridCsv is spied to assert the exact
 * CSV rows the export hands to the browser.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FAPane } from "./FA";

const downloadSpy = vi.hoisted(() => vi.fn(() => true));

vi.mock("@/design-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/design-system")>()),
  downloadGridCsv: downloadSpy,
}));

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[] } | undefined;
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/shell/SymbolBar", () => ({
  SymbolBar: () => null,
}));

let mockTab = "statements";
let mockStatement = "income";
vi.mock("./function-control-state", () => ({
  usePersistentOption: (key: string) => [
    key.endsWith("statement") ? mockStatement : mockTab,
    vi.fn(),
  ],
}));

function payload(extra: Record<string, unknown> = {}) {
  return {
    data: {
      data: {
        status: "ok",
        symbol: "AAPL",
        currency: "USD",
        source: "sec_edgar",
        period_end: "2024-12-31",
        latest_period_end: "2024-12-31",
        prior_period_end: "2023-12-31",
        income_statement: [
          {
            line_item: "revenue",
            latest: 391_000_000_000,
            "2024-12-31": 391_000_000_000,
            "2023-12-31": 383_000_000_000,
          },
          {
            line_item: "net_income",
            latest: -12_500_000_000,
            "2024-12-31": -12_500_000_000,
          },
        ],
        balance_sheet: [],
        cash_flow: [],
        ratios: { gross_margin: 0.46, debt_to_assets: 0.3, quick_ratio: 1.1 },
        trends: {
          periods: ["2023-12-31", "2024-12-31"],
          rows: { revenue: [383, 391], net_income: [null, -12.5] },
          not_reported: [],
        },
        dupont: null,
        scores: {
          altman: {
            status: "not_applicable",
            reason: "Financial-sector balance sheets are not scored by Altman Z.",
          },
          piotroski: {
            status: "unavailable",
            reason: "No F-score test could be evaluated from the reported statements.",
          },
          beneish: {
            status: "unavailable",
            reason: "The M-score needs all eight indices.",
            missing_inputs: ["sga"],
          },
        },
        valuation: {
          status: "provider_unavailable",
          reason: "No market snapshot was returned.",
          missing_inputs: ["price"],
        },
        market_snapshot: null,
        methodology: "FA normalizes statement rows.",
        ...extra,
      },
      sources: ["sec_edgar"],
    },
  };
}

beforeEach(() => {
  mockTab = "statements";
  mockStatement = "income";
  mockFn.state = "ok";
  mockFn.data = payload().data;
  mockFn.error = null;
  downloadSpy.mockClear();
});

afterEach(() => {
  cleanup();
});

describe("FA pane — tabs", () => {
  it("offers Statements, Trends, Ratios, Scores and Valuation", () => {
    render(<FAPane code="FA" symbol="AAPL" />);
    for (const label of ["Statements", "Trends", "Ratios", "Scores", "Valuation"]) {
      expect(screen.getByRole("tab", { name: label })).toBeInTheDocument();
    }
  });

  it("renders the trend charts on the Trends tab", () => {
    mockTab = "trends";
    render(<FAPane code="FA" symbol="AAPL" />);
    expect(screen.getByTestId("fa-trends")).toBeInTheDocument();
  });

  it("renders the score cards on the Scores tab, each with its reason", () => {
    mockTab = "scores";
    render(<FAPane code="FA" symbol="AAPL" />);
    expect(screen.getByText("Altman Z-score")).toBeInTheDocument();
    expect(screen.getByText(/Financial-sector balance sheets/)).toBeInTheDocument();
    expect(screen.getByText(/Missing inputs: SG&A/)).toBeInTheDocument();
  });

  it("renders the valuation state on the Valuation tab", () => {
    mockTab = "valuation";
    render(<FAPane code="FA" symbol="AAPL" />);
    expect(screen.getByText("Market snapshot unavailable")).toBeInTheDocument();
  });

  it("shows the DuPont panel on the Ratios tab", () => {
    mockTab = "ratios";
    render(<FAPane code="FA" symbol="AAPL" />);
    expect(screen.getByText("DuPont not returned")).toBeInTheDocument();
  });

  it("falls back to an empty trends state for a payload without trend rows", () => {
    mockTab = "trends";
    mockFn.data = payload({ trends: undefined }).data;
    render(<FAPane code="FA" symbol="AAPL" />);
    expect(screen.getByText("No trend periods")).toBeInTheDocument();
  });
});

describe("FA pane — statement CSV export", () => {
  it("exports the visible income statement with currency in the header", () => {
    render(<FAPane code="FA" symbol="AAPL" />);
    fireEvent.click(
      screen.getByRole("button", { name: /export income statement as csv/i }),
    );
    expect(downloadSpy).toHaveBeenCalledTimes(1);
    const [filename, csv] = downloadSpy.mock.calls[0] as unknown as [string, string];
    expect(filename).toMatch(/^fa-AAPL-income-\d{4}-\d{2}-\d{2}\.csv$/);
    const lines = csv.split("\n");
    expect(lines[0]).toBe("Line item (USD),Latest (USD),2024-12-31 (USD),2023-12-31 (USD)");
    expect(lines[1]).toBe("revenue,391000000000,391000000000,383000000000");
    expect(lines[2]).toBe("net_income,-12500000000,-12500000000,");
  });

  it("exports the balance sheet when that statement is selected", () => {
    mockStatement = "balance";
    mockFn.data = payload({
      balance_sheet: [{ line_item: "total_assets", latest: 100, "2024-12-31": 100 }],
    }).data;
    render(<FAPane code="FA" symbol="AAPL" />);
    fireEvent.click(screen.getByRole("button", { name: /export balance sheet as csv/i }));
    const [filename] = downloadSpy.mock.calls[0] as unknown as [string, string];
    expect(filename).toContain("fa-AAPL-balance-");
  });

  it("disables the export when the statement has no rows", () => {
    mockStatement = "cash";
    render(<FAPane code="FA" symbol="AAPL" />);
    expect(
      screen.getByRole("button", { name: /export cash flow statement as csv/i }),
    ).toBeDisabled();
  });
});
