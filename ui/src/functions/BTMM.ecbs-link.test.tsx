/**
 * BTMM — the euro-area currency opens the ECB Data Portal pane (ECBS) from its central
 * bank strip. The USD strip keeps its FRED DFF and WIRP links; EUR gets ECBS and is told
 * that WIRP covers the Federal Reserve only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

const mockFn: { state: "ok"; data: unknown } = { state: "ok", data: undefined };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/lib/palette-actions", () => ({
  openFunctionTarget: vi.fn(),
}));

import { openFunctionTarget } from "@/lib/palette-actions";
import { BTMMPane } from "./BTMM";

const EUR_ROW = {
  country_code: "EU",
  country: "Euro area",
  central_bank: "European Central Bank",
  currency: "EUR",
  policy_rate: 2.0,
  as_of: "2026-11-20",
  freshness: "fresh",
  previous_rate: 2.25,
  previous_date: "2026-09-17",
  change_bp: -25,
  last_move: "cut",
  trend_3m_bp: -25,
  history: [
    { date: "2026-09-17", policy_rate: 2.25, country_code: "EU" },
    { date: "2026-11-20", policy_rate: 2.0, country_code: "EU" },
  ],
  source: "BIS CBPOL",
};

beforeEach(() => {
  window.localStorage.clear();
  mockFn.data = {
    data: {
      country: "ALL",
      region: "all",
      rows: [EUR_ROW],
      summary: { rows: 1, universe: 1, hikes: 0, cuts: 1, holds: 0 },
      as_of: "2026-11-20",
    },
    sources: ["BIS CBPOL"],
    elapsed_ms: 5,
  };
  vi.mocked(openFunctionTarget).mockClear();
});

afterEach(() => cleanup());

describe("BTMM → ECBS link", () => {
  it("offers the ECB rates pane on the EUR central bank strip", () => {
    render(<BTMMPane code="BTMM" />);
    fireEvent.click(screen.getByTitle("CCY EUR"));
    const strip = screen.getByTestId("btmm-ccy-strip");
    expect(within(strip).getByText("European Central Bank")).toBeTruthy();
    expect(within(strip).getByText("WIRP covers the Federal Reserve only")).toBeTruthy();
    expect(screen.queryByTestId("btmm-wirp-link")).toBeNull();
  });

  it("opens the ECBS pane through openFunctionTarget when clicked", () => {
    render(<BTMMPane code="BTMM" />);
    fireEvent.click(screen.getByTitle("CCY EUR"));
    fireEvent.click(screen.getByTestId("btmm-ecbs-link"));
    expect(openFunctionTarget).toHaveBeenCalledWith("ECBS");
  });

  it("offers no ECBS link for the US dollar strip", () => {
    render(<BTMMPane code="BTMM" />);
    fireEvent.click(screen.getByTitle("CCY USD"));
    expect(screen.queryByTestId("btmm-ecbs-link")).toBeNull();
  });
});
