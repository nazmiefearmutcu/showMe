/**
 * EQS pane — row selection and row actions.
 *
 * A Shift click on the Sel column selects the run from the last clicked row.
 * Each row opens its symbol in Equity Research (DES) or News (NEWS). The
 * pager offers 250 rows per page, the backend's per-request ceiling.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runFunctionMock = vi.fn();
vi.mock("@/lib/functions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/functions")>();
  return { ...actual, runFunction: (...args: unknown[]) => runFunctionMock(...args) };
});
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));
vi.mock("@/design-system/grid-csv", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/design-system/grid-csv")>();
  return { ...actual, downloadGridCsv: vi.fn(() => true) };
});

import { navigate } from "@/lib/router";
import { EQSPane } from "./EQS";

const SYMBOLS = ["AAPL", "XOM", "MSFT", "NVDA"];

function result() {
  return {
    code: "EQS",
    data: {
      rows: SYMBOLS.map((symbol, i) => ({
        symbol,
        name: `Company ${symbol}`,
        sector: "Information Technology",
        pe: 10 + i,
        marketCap: 1e11 * (i + 1),
      })),
    },
    metadata: {
      matched: SYMBOLS.length,
      scanned: 500,
      universe: "SP500",
      run_id: "eqs-row",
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
  runFunctionMock.mockResolvedValue(result());
  vi.mocked(navigate).mockClear();
});

afterEach(() => {
  cleanup();
});

describe("EQS pane — row selection", () => {
  it("selects the run of rows between two clicks when Shift is held", async () => {
    render(<EQSPane code="EQS" />);
    runQuery();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Select AAPL" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select MSFT" }), {
      shiftKey: true,
    });
    expect(screen.getByTestId("eqs-selection-bar").textContent).toContain("3 selected");
    expect(screen.getByRole("checkbox", { name: "Select XOM" })).toHaveProperty(
      "checked",
      true,
    );
    expect(screen.getByRole("checkbox", { name: "Select NVDA" })).toHaveProperty(
      "checked",
      false,
    );
  });

  it("toggles a single row on a plain click", async () => {
    render(<EQSPane code="EQS" />);
    runQuery();
    const box = await screen.findByRole("checkbox", { name: "Select XOM" });
    fireEvent.click(box);
    expect(screen.getByTestId("eqs-selection-bar").textContent).toContain("1 selected");
    fireEvent.click(box);
    expect(screen.queryByTestId("eqs-selection-bar")).toBeNull();
  });
});

describe("EQS pane — row actions", () => {
  it("opens a row in Equity Research, News and Paper Trading", async () => {
    render(<EQSPane code="EQS" />);
    runQuery();
    fireEvent.click(
      await screen.findByRole("button", { name: "Open NVDA in Equity Research" }),
    );
    expect(navigate).toHaveBeenLastCalledWith("/symbol/NVDA/DES");
    fireEvent.click(screen.getByRole("button", { name: "Open NVDA news" }));
    expect(navigate).toHaveBeenLastCalledWith("/symbol/NVDA/NEWS");
    fireEvent.click(screen.getByRole("button", { name: "Open NVDA in Paper Trading" }));
    expect(navigate).toHaveBeenLastCalledWith("/symbol/NVDA/PAPR");
  });

  it("offers 250 rows per page as the largest page", async () => {
    render(<EQSPane code="EQS" />);
    runQuery();
    await screen.findByRole("checkbox", { name: "Select AAPL" });
    const sizes = screen.getByLabelText("Rows per page") as HTMLSelectElement;
    expect([...sizes.options].map((o) => o.value)).toEqual(["25", "50", "100", "250"]);
  });
});
