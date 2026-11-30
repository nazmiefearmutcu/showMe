/**
 * BTMM — currency picker and central-bank strip (macro06).
 *
 * Pins:
 *  - picking a currency opens that central bank's BIS CBPOL row (the strip names the
 *    bank and the chart is for that bank, never a different one);
 *  - a currency with no row in the feed says so instead of showing another bank;
 *  - the WIRP meeting-probability link is offered for USD only, because WIRP covers the
 *    Federal Reserve alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; warnings?: string[]; elapsed_ms?: number };
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error ?? null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/lib/palette-actions", () => ({
  openFunctionTarget: vi.fn(),
}));

import { openFunctionTarget } from "@/lib/palette-actions";
import { BTMMPane } from "./BTMM";

const ROWS = [
  {
    country_code: "US",
    country: "United States",
    central_bank: "Federal Reserve",
    currency: "USD",
    policy_rate: 4.33,
    as_of: "2026-11-20",
    freshness: "fresh",
    previous_rate: 4.58,
    previous_date: "2026-09-17",
    change_bp: -25,
    last_move: "cut",
    trend_3m_bp: -25,
    history: [
      { date: "2026-09-17", policy_rate: 4.58, country_code: "US" },
      { date: "2026-11-20", policy_rate: 4.33, country_code: "US" },
    ],
    source: "BIS CBPOL",
  },
  {
    country_code: "GB",
    country: "United Kingdom",
    central_bank: "Bank of England",
    currency: "GBP",
    policy_rate: 4.0,
    as_of: "2026-11-06",
    freshness: "fresh",
    previous_rate: 4.25,
    previous_date: "2026-08-07",
    change_bp: -25,
    last_move: "cut",
    trend_3m_bp: -25,
    history: [
      { date: "2026-08-07", policy_rate: 4.25, country_code: "GB" },
      { date: "2026-11-06", policy_rate: 4.0, country_code: "GB" },
    ],
    source: "BIS CBPOL",
  },
];

function payload(rows = ROWS) {
  return {
    data: {
      country: "ALL",
      region: "all",
      rows,
      summary: {
        rows: rows.length,
        universe: rows.length,
        hikes: 0,
        cuts: rows.length,
        holds: 0,
      },
      as_of: "2026-11-20",
    },
    sources: ["BIS CBPOL"],
    elapsed_ms: 8,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  mockFn.state = "ok";
  mockFn.data = payload();
  mockFn.error = null;
  vi.mocked(openFunctionTarget).mockClear();
});

afterEach(() => cleanup());

describe("BTMM currency picker", () => {
  it("opens the USD central bank row and offers the WIRP link", () => {
    render(<BTMMPane code="BTMM" />);
    fireEvent.click(screen.getByTitle("CCY USD"));
    const strip = screen.getByTestId("btmm-ccy-strip");
    expect(within(strip).getByText("Federal Reserve")).toBeTruthy();
    expect(
      within(strip).getByText(/FRED DFF is plotted in ECST/),
    ).toBeTruthy();
    expect(screen.queryByTestId("btmm-ccy-missing")).toBeNull();
  });

  it("opens the WIRP meeting-probability pane from the USD strip", () => {
    render(<BTMMPane code="BTMM" />);
    fireEvent.click(screen.getByTitle("CCY USD"));
    fireEvent.click(screen.getByTestId("btmm-wirp-link"));
    expect(openFunctionTarget).toHaveBeenCalledWith("WIRP");
  });

  it("queues FRED DFF for the explorer and opens the Data Explorer from the USD strip", () => {
    window.sessionStorage.clear();
    render(<BTMMPane code="BTMM" />);
    fireEvent.click(screen.getByTitle("CCY USD"));
    fireEvent.click(screen.getByTestId("btmm-explorer-link"));
    expect(openFunctionTarget).toHaveBeenCalledWith("DEXP");
    const queued = JSON.parse(window.sessionStorage.getItem("showme.dexp-handoff") ?? "null");
    expect(queued).toEqual({
      provider: "fred",
      seriesId: "DFF",
      label: "Effective federal funds rate",
      unit: "%",
    });
  });

  it.each([
    ["GBP", "IUDSOIA", "SONIA overnight rate (tracks the Bank Rate)"],
    ["JPY", "IRSTCB01JPM156N", "Bank of Japan policy rate (OECD via FRED, monthly)"],
    ["TRY", "INTDSRTRM193N", "Turkey central bank discount rate (IMF via FRED, monthly)"],
  ])("queues the keyless FRED series for %s's central bank in the explorer", (ccy, seriesId, label) => {
    window.sessionStorage.clear();
    // JPY and TRY need their BIS row in the feed for the strip (and its link) to show.
    const bankRow = (countryCode: string, currency: string, bank: string) => ({
      ...ROWS[1],
      country_code: countryCode,
      country: bank,
      central_bank: bank,
      currency,
    });
    mockFn.data = payload([
      ...ROWS,
      bankRow("JP", "JPY", "Bank of Japan"),
      bankRow("TR", "TRY", "Central Bank of the Republic of Türkiye"),
    ]);
    render(<BTMMPane code="BTMM" />);
    fireEvent.click(screen.getByTitle(`CCY ${ccy}`));
    fireEvent.click(screen.getByTestId("btmm-explorer-link"));
    expect(openFunctionTarget).toHaveBeenCalledWith("DEXP");
    const queued = JSON.parse(window.sessionStorage.getItem("showme.dexp-handoff") ?? "null");
    expect(queued).toEqual({ provider: "fred", seriesId, label, unit: "%" });
  });

  it("offers no explorer link for the euro area, which opens ECBS instead", () => {
    window.sessionStorage.clear();
    render(<BTMMPane code="BTMM" />);
    fireEvent.click(screen.getByTitle("CCY EUR"));
    expect(screen.queryByTestId("btmm-explorer-link")).toBeNull();
  });

  it("offers no WIRP link for a non-USD bank and says WIRP covers the Fed only", () => {
    render(<BTMMPane code="BTMM" />);
    fireEvent.click(screen.getByTitle("CCY GBP"));
    const strip = screen.getByTestId("btmm-ccy-strip");
    expect(within(strip).getByText("Bank of England")).toBeTruthy();
    expect(within(strip).getByText("WIRP covers the Federal Reserve only")).toBeTruthy();
    expect(screen.queryByTestId("btmm-wirp-link")).toBeNull();
  });

  it("states when a currency has no central bank in the feed instead of showing another", () => {
    render(<BTMMPane code="BTMM" />);
    fireEvent.click(screen.getByTitle("CCY TRY"));
    expect(screen.queryByTestId("btmm-ccy-strip")).toBeNull();
    const missing = screen.getByTestId("btmm-ccy-missing");
    expect(missing.textContent).toContain("TRY has no central bank in the BIS CBPOL feed");
    expect(screen.queryByTestId("btmm-wirp-link")).toBeNull();
  });

  it("shows no strip while every currency is in view", () => {
    render(<BTMMPane code="BTMM" />);
    expect(screen.queryByTestId("btmm-ccy-strip")).toBeNull();
    expect(screen.queryByTestId("btmm-ccy-missing")).toBeNull();
  });
});
