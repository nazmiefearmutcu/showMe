import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { NoteSymbolQuotes } from "./NoteSymbolQuotes";

// Each test sets what the shared quote store answers for the symbol.
const quoteState: { current: Record<string, unknown> } = { current: {} };

vi.mock("@/lib/market-data", () => ({
  useLiveQuote: (symbol: string) => quoteState.current[symbol] ?? {},
}));

describe("NoteSymbolQuotes", () => {
  it("shows a dash and a waiting state, never a zero, when a symbol has no quote yet", () => {
    quoteState.current = { MSFT: { price: null, changePct: null, loading: true } };
    render(<NoteSymbolQuotes symbols={["MSFT"]} />);
    const row = within(
      screen.getByRole("region", { name: "Note symbol quotes" }),
    ).getByLabelText("Quote for MSFT");
    expect(row).toHaveTextContent("loading");
    expect(row).not.toHaveTextContent("0.00");
    expect(row).toHaveTextContent("—");
  });

  it("names the provider error when the quote store could not answer", () => {
    quoteState.current = {
      TSLA: { price: null, changePct: null, error: "provider key missing" },
    };
    render(<NoteSymbolQuotes symbols={["TSLA"]} />);
    expect(screen.getByLabelText("Quote for TSLA")).toHaveTextContent(
      "no quote: provider key missing",
    );
  });

  it("marks a priced quote as stale when the store says so", () => {
    quoteState.current = {
      NVDA: {
        price: 120.5,
        changePct: -0.4,
        stale: true,
        source: "yahoo",
        fetchedAt: Date.UTC(2026, 10, 30, 9, 15, 0),
      },
    };
    render(<NoteSymbolQuotes symbols={["NVDA"]} />);
    const row = screen.getByLabelText("Quote for NVDA");
    expect(row).toHaveTextContent("stale");
    expect(row).toHaveTextContent("as of 09:15:00 UTC");
  });

  it("labels a REST snapshot as a snapshot, not a live stream", () => {
    quoteState.current = {
      AAPL: {
        price: 201.25,
        changePct: 0.8,
        stale: false,
        sourceKind: "snapshot",
        source: "yahoo",
        fetchedAt: Date.UTC(2026, 10, 30, 10, 0, 0),
      },
    };
    render(<NoteSymbolQuotes symbols={["AAPL"]} />);
    const row = screen.getByLabelText("Quote for AAPL");
    expect(row).toHaveTextContent("snapshot");
    expect(row).not.toHaveTextContent("live");
    expect(row).toHaveTextContent("yahoo");
  });
});
