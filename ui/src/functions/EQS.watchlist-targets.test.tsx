/**
 * EQS pane — multi-list watchlist target and server-minted export provenance.
 *
 * The selection bar picks the target watchlist when the store holds more than
 * one list. The CSV provenance header carries the run id the backend returned,
 * never a client-invented one.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navigate } from "@/lib/router";
import { useBacktestHandoffStore } from "@/lib/backtest-handoff";

const runFunctionMock = vi.fn();
vi.mock("@/lib/functions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/functions")>();
  return { ...actual, runFunction: (...args: unknown[]) => runFunctionMock(...args) };
});
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));

const storeMock = vi.hoisted(() => ({
  value: null as null | {
    activeId: string;
    lists: { id: string; name: string; rows: { symbol: string }[] }[];
  },
}));

vi.mock("@/lib/watchlist", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/watchlist")>();
  return {
    ...actual,
    addSymbol: vi.fn(async () => []),
    // Mirrors the real store: the returned store holds the symbol appended to the list.
    addSymbolToList: vi.fn(async (listId: string, symbol: string) => {
      const cur = storeMock.value;
      return {
        activeId: cur?.activeId ?? "",
        lists: (cur?.lists ?? []).map((l) =>
          l.id === listId ? { ...l, rows: [...l.rows, { symbol }] } : l,
        ),
      };
    }),
    isWatched: vi.fn(() => false),
    useWatchlistStore: () => storeMock.value,
  };
});
vi.mock("@/design-system/grid-csv", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/design-system/grid-csv")>();
  return { ...actual, downloadGridCsv: vi.fn(() => true) };
});

import * as watchlist from "@/lib/watchlist";
import * as gridCsv from "@/design-system/grid-csv";
import { EQSPane } from "./EQS";

function result(runId?: string) {
  return {
    code: "EQS",
    data: {
      rows: [
        {
          symbol: "AAPL",
          name: "Apple Inc.",
          sector: "Information Technology",
          pe: 31.2,
          marketCap: 3e12,
        },
        {
          symbol: "XOM",
          name: "Exxon Mobil",
          sector: "Energy",
          pe: 12.5,
          marketCap: 4.5e11,
        },
      ],
    },
    metadata: {
      matched: 2,
      scanned: 500,
      universe: "SP500",
      data_mode: "delayed_reference",
      ...(runId ? { run_id: runId } : {}),
    },
    sources: ["yfinance"],
    elapsed_ms: 1,
  };
}

function runQuery() {
  fireEvent.click(screen.getByRole("button", { name: /^run$/i }));
}

beforeEach(() => {
  localStorage.clear();
  runFunctionMock.mockReset();
  vi.mocked(watchlist.addSymbol).mockClear();
  vi.mocked(watchlist.addSymbolToList).mockClear();
  vi.mocked(gridCsv.downloadGridCsv).mockClear();
  storeMock.value = null;
});

afterEach(() => {
  cleanup();
});

describe("EQS pane — watchlist target list", () => {
  it("shows a list picker only when more than one list exists", async () => {
    runFunctionMock.mockResolvedValue(result("eqs-abc"));
    storeMock.value = {
      activeId: "default",
      lists: [{ id: "default", name: "Watchlist", rows: [] }],
    };
    render(<EQSPane code="EQS" />);
    runQuery();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select AAPL" }));
    expect(screen.queryByLabelText("Target watchlist")).toBeNull();
  });

  it("adds to the chosen non-active list and skips symbols already in that list", async () => {
    runFunctionMock.mockResolvedValue(result("eqs-abc"));
    storeMock.value = {
      activeId: "default",
      lists: [
        { id: "default", name: "Watchlist", rows: [] },
        { id: "tech", name: "Tech", rows: [{ symbol: "XOM" }] },
      ],
    };
    render(<EQSPane code="EQS" />);
    runQuery();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select AAPL" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select XOM" }));
    fireEvent.change(screen.getByLabelText("Target watchlist"), {
      target: { value: "tech" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add to watchlist" }));

    await waitFor(() => expect(watchlist.addSymbolToList).toHaveBeenCalledTimes(1));
    expect(vi.mocked(watchlist.addSymbolToList).mock.calls[0]?.slice(0, 2)).toEqual([
      "tech",
      "AAPL",
    ]);
    expect(watchlist.addSymbol).not.toHaveBeenCalled();
    expect(
      await screen.findByText(/Added 1 to watchlist "Tech", 1 already watched\./),
    ).toBeInTheDocument();
  });

  it("does not report a symbol as added when the store rejected it", async () => {
    runFunctionMock.mockResolvedValue(result("eqs-abc"));
    storeMock.value = {
      activeId: "default",
      lists: [
        { id: "default", name: "Watchlist", rows: [] },
        { id: "tech", name: "Tech", rows: [] },
      ],
    };
    // The store ignores an invalid symbol and returns the list unchanged.
    vi.mocked(watchlist.addSymbolToList).mockImplementationOnce(async () => ({
      activeId: "default",
      lists: storeMock.value?.lists ?? [],
    }));
    render(<EQSPane code="EQS" />);
    runQuery();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select AAPL" }));
    fireEvent.change(screen.getByLabelText("Target watchlist"), {
      target: { value: "tech" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add to watchlist" }));
    expect(
      await screen.findByText(/Added 0 to watchlist "Tech", 1 not added/),
    ).toBeInTheDocument();
  });

  it("stages the whole selection for BTFW and opens it on the first symbol", async () => {
    runFunctionMock.mockResolvedValue(result("eqs-abc"));
    useBacktestHandoffStore.setState({ pending: null });
    vi.mocked(navigate).mockClear();
    render(<EQSPane code="EQS" />);
    runQuery();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select AAPL" }));
    fireEvent.click(screen.getByRole("button", { name: "Backtest 1 in BTFW" }));
    expect(useBacktestHandoffStore.getState().pending?.symbols).toEqual(["AAPL"]);
    expect(useBacktestHandoffStore.getState().pending?.source).toBe("screener");
    expect(navigate).toHaveBeenCalledWith("/symbol/AAPL/BTFW");
  });
});

describe("EQS pane — export provenance", () => {
  it("uses the backend run id in the CSV provenance and never a client id", async () => {
    runFunctionMock.mockResolvedValue(result("eqs-9f8e7d6c5b4a3210"));
    render(<EQSPane code="EQS" />);
    runQuery();
    await screen.findByRole("checkbox", { name: "Select AAPL" });
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    const csv = String(vi.mocked(gridCsv.downloadGridCsv).mock.calls[0]?.[1] ?? "");
    expect(csv).toContain("eqs-9f8e7d6c5b4a3210");
  });

  it("says the run id was not returned when the backend omits it", async () => {
    runFunctionMock.mockResolvedValue(result(undefined));
    render(<EQSPane code="EQS" />);
    runQuery();
    await screen.findByRole("checkbox", { name: "Select AAPL" });
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    const csv = String(vi.mocked(gridCsv.downloadGridCsv).mock.calls[0]?.[1] ?? "");
    expect(csv).toContain("not-returned-by-server");
    expect(csv).not.toMatch(/eqs-[0-9a-z]{6,}\b/);
  });
});
