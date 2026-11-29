/**
 * WATCH — quote-detail columns (Name, Open, High, Low, Bid, Ask).
 *
 * The columns start hidden, appear through the Columns menu, and render a dash
 * with the reason whenever the provider did not return a value. Template quotes
 * never show their bid or ask as market data. Live hook mocked, no network.
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WATCHPane } from "./WATCH";
import * as marketData from "@/lib/market-data";
import * as store from "@/lib/store";
import { addSymbol, clearWatchlist, resetWatchlistStoreForTests } from "@/lib/watchlist";

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: vi.fn(async () => ({ data: { ohlcv: [] } })),
}));
vi.mock("@/lib/tauri", () => ({ isInTauri: () => false, invoke: vi.fn() }));

type SnapshotOverrides = Record<string, unknown>;

function mockQuotes(snapshot: SnapshotOverrides) {
  vi.spyOn(marketData, "useLiveQuotes").mockImplementation(((symbols: string[]) =>
    Object.fromEntries(
      symbols.map((symbol) => [
        symbol,
        {
          symbol,
          price: 200,
          changePct: 1.5,
          snapshot: {
            symbol,
            volume: 1000,
            source: "yahoo_chart",
            name: "Apple Inc.",
            open: 196.5,
            high: 201.25,
            low: 195.1,
            bid: 199.9,
            ask: 200.1,
            ...snapshot,
          },
          loading: false,
          refreshing: false,
          error: null,
          sourceKind: "snapshot",
          transportState: "idle",
          fetchedAt: null,
          freshnessMs: null,
          stale: false,
          lastTick: null,
          lastTickAt: null,
          refetch: vi.fn(),
        },
      ]),
    )) as never);
}

beforeEach(async () => {
  resetWatchlistStoreForTests();
  localStorage.clear();
  await clearWatchlist();
  vi.spyOn(store, "useAppStore").mockImplementation(((
    selector: (s: { sidecarStatus: string; functionIndex: unknown[] }) => unknown,
  ) => selector({ sidecarStatus: "healthy", functionIndex: [] })) as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openColumns() {
  fireEvent.click(screen.getByRole("button", { name: "Columns" }));
}

describe("WATCH — quote-detail columns", () => {
  it("keeps the new quote columns hidden by default and offers them in the Columns menu", async () => {
    mockQuotes({});
    await addSymbol("AAPL");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    expect(screen.queryByRole("columnheader", { name: /^Bid$/ })).toBeNull();
    await openColumns();
    for (const label of ["Name", "Open", "High", "Low", "Bid", "Ask"]) {
      expect(screen.getByRole("checkbox", { name: label })).not.toBeChecked();
    }
  });

  it("shows a chosen column with the provider value formatted, right-aligned and numeric", async () => {
    mockQuotes({});
    await addSymbol("AAPL");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    await openColumns();
    fireEvent.click(screen.getByRole("checkbox", { name: "Bid" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Ask" }));
    const bidHeader = screen.getByRole("columnheader", { name: /Bid/ });
    expect(bidHeader).toBeInTheDocument();
    const row = screen.getByRole("button", { name: "AAPL" }).closest("tr");
    expect(row).not.toBeNull();
    expect(within(row as HTMLElement).getByText("199.90")).toBeInTheDocument();
    expect(within(row as HTMLElement).getByText("200.10")).toBeInTheDocument();
  });

  it("shows the name from the quote and reveals open, high and low when chosen", async () => {
    mockQuotes({});
    await addSymbol("AAPL");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    await openColumns();
    for (const label of ["Name", "Open", "High", "Low"]) {
      fireEvent.click(screen.getByRole("checkbox", { name: label }));
    }
    const row = screen.getByRole("button", { name: "AAPL" }).closest("tr") as HTMLElement;
    expect(within(row).getByText("Apple Inc.")).toBeInTheDocument();
    expect(within(row).getByText("196.50")).toBeInTheDocument();
    expect(within(row).getByText("201.25")).toBeInTheDocument();
    expect(within(row).getByText("195.10")).toBeInTheDocument();
  });

  it("renders a missing bid as a dash that names the provider, never as zero", async () => {
    mockQuotes({ bid: null, source: "yfinance_fast_info" });
    await addSymbol("AAPL");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    await openColumns();
    fireEvent.click(screen.getByRole("checkbox", { name: "Bid" }));
    const row = screen.getByRole("button", { name: "AAPL" }).closest("tr") as HTMLElement;
    const dash = within(row).getByTitle("Bid: not returned by yfinance_fast_info");
    expect(dash).toHaveTextContent("—");
    expect(row.textContent).not.toMatch(/\b0\.00\b/);
  });

  it("does not show a template quote's bid or ask as market data", async () => {
    mockQuotes({ source: "showme_quote_template", bid: 77922, ask: 78078 });
    await addSymbol("AAPL");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    await openColumns();
    fireEvent.click(screen.getByRole("checkbox", { name: "Bid" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Ask" }));
    const row = screen.getByRole("button", { name: "AAPL" }).closest("tr") as HTMLElement;
    expect(within(row).queryByText("77,922.00")).toBeNull();
    expect(within(row).queryByText("78,078.00")).toBeNull();
    expect(
      within(row).getAllByTitle(/offline template quote/).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("sorts by a quote column when its header is clicked", async () => {
    mockQuotes({});
    await addSymbol("AAPL");
    await addSymbol("MSFT");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    await openColumns();
    fireEvent.click(screen.getByRole("checkbox", { name: "Bid" }));
    const header = screen.getByRole("columnheader", { name: /Bid/ });
    fireEvent.click(header);
    await waitFor(() => {
      expect(screen.getByRole("columnheader", { name: /Bid/ })).toHaveAttribute(
        "aria-sort",
        expect.stringMatching(/ascending|descending/),
      );
    });
  });

  it("restores the quote columns to hidden when the layout is reset", async () => {
    mockQuotes({});
    await addSymbol("AAPL");
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    await screen.findByRole("button", { name: "AAPL" });
    await openColumns();
    fireEvent.click(screen.getByRole("checkbox", { name: "Bid" }));
    expect(screen.getByRole("columnheader", { name: /Bid/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reset layout" }));
    await waitFor(() => {
      expect(screen.queryByRole("columnheader", { name: /^Bid$/ })).toBeNull();
    });
  });
});
