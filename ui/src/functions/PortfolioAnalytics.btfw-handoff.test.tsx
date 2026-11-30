/**
 * BTFW takes a staged symbol list (from WATCH, the screener or a row menu).
 * BTFW runs one symbol per request, so the list becomes a picker: the first
 * symbol loads into the Symbol control and the others are one click away.
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: "idle",
    data: undefined,
    error: undefined,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));

import { PortfolioAnalyticsPane } from "./PortfolioAnalytics";
import { useBacktestHandoffStore } from "@/lib/backtest-handoff";

beforeEach(() => {
  useBacktestHandoffStore.setState({ pending: null });
});

afterEach(() => {
  cleanup();
  useBacktestHandoffStore.setState({ pending: null });
});

describe("BTFW — staged symbol handoff", () => {
  it("loads the first staged symbol and offers the rest as picks", () => {
    useBacktestHandoffStore.getState().stage(["aapl", "msft", "nvda"], "watchlist");
    render(<PortfolioAnalyticsPane code="BTFW" symbol="SPY" />);
    expect(screen.getByDisplayValue("AAPL")).toBeInTheDocument();
    const group = screen.getByRole("group", { name: "Staged symbols" });
    expect(within(group).getByRole("button", { name: "AAPL" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(within(group).getByRole("button", { name: "MSFT" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(useBacktestHandoffStore.getState().pending).toBeNull();
  });

  it("switches the symbol to a picked staged symbol", () => {
    useBacktestHandoffStore.getState().stage(["AAPL", "MSFT"], "screener");
    render(<PortfolioAnalyticsPane code="BTFW" symbol="SPY" />);
    fireEvent.click(
      within(screen.getByRole("group", { name: "Staged symbols" })).getByRole("button", {
        name: "MSFT",
      }),
    );
    expect(screen.getByDisplayValue("MSFT")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Staged symbols" })).toBeInTheDocument();
  });

  it("offers a batch run over the whole staged list", () => {
    useBacktestHandoffStore.getState().stage(["AAPL", "MSFT"], "watchlist");
    render(<PortfolioAnalyticsPane code="BTFW" symbol="SPY" />);
    expect(screen.getByRole("button", { name: "Run batch on 2" })).toBeInTheDocument();
  });

  it("keeps the route symbol and shows no picker when nothing is staged", () => {
    render(<PortfolioAnalyticsPane code="BTFW" symbol="SPY" />);
    expect(screen.getByDisplayValue("SPY")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Staged symbols" })).toBeNull();
  });

  it("says how many staged symbols were left out by the cap", () => {
    const many = Array.from({ length: 53 }, (_, i) => `T${i}`);
    useBacktestHandoffStore.getState().stage(many, "watchlist");
    render(<PortfolioAnalyticsPane code="BTFW" symbol="SPY" />);
    expect(screen.getByText(/3 more not staged \(limit 50\)/)).toBeInTheDocument();
    expect(within(screen.getByRole("group", { name: "Staged symbols" })).getAllByRole("button")).toHaveLength(50);
  });

  it("does not consume a staged list in other portfolio panes", () => {
    useBacktestHandoffStore.getState().stage(["AAPL", "MSFT"], "watchlist");
    render(<PortfolioAnalyticsPane code="PORT" symbol="SPY" />);
    expect(useBacktestHandoffStore.getState().pending?.symbols).toEqual(["AAPL", "MSFT"]);
    expect(screen.queryByRole("group", { name: "Staged symbols" })).toBeNull();
  });
});
