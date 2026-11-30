/**
 * A memoised DataGrid row re-renders when the display currency changes, so an open grid
 * shows the new currency without waiting for its next data load.
 */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (path: string) => fetchMock(path),
}));

import { DataGrid, type DataGridColumn } from "./DataGrid";
import {
  __resetFxForTests,
  loadFxRates,
  writeDisplayCurrency,
} from "@/lib/display-currency";
import { formatCurrency } from "@/lib/format";

interface Row {
  symbol: string;
  price: number;
}

const ROWS: Row[] = [{ symbol: "AAPL", price: 190 }];

const COLUMNS: DataGridColumn<Row>[] = [
  { key: "symbol", header: "Symbol", width: 100 },
  {
    key: "price",
    header: "Price",
    numeric: true,
    width: 120,
    render: (row) => formatCurrency(row.price),
  },
];

const TODAY = new Date().toISOString().slice(0, 10);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  __resetFxForTests();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({
    source: "ECB",
    base: "EUR",
    state: "ok",
    error: null,
    as_of: TODAY,
    fetched_at: new Date().toISOString(),
    rates: {
      USD: { rate: 1.1, as_of: TODAY },
      GBP: { rate: 0.88, as_of: TODAY },
    },
    missing: [],
  });
});

afterEach(() => {
  cleanup();
  __resetFxForTests();
  localStorage.clear();
});

describe("DataGrid — display currency", () => {
  it("re-renders its cells in the new display currency when the currency changes", async () => {
    await act(async () => {
      await loadFxRates();
    });
    render(<DataGrid columns={COLUMNS} rows={ROWS} />);
    expect(screen.getByText("$190")).toBeTruthy();

    act(() => {
      writeDisplayCurrency("GBP");
    });
    // 190 USD at the ECB fixing: 190 / 1.1 * 0.88 = 152 GBP.
    expect(screen.getByText("£152")).toBeTruthy();
    expect(screen.queryByText("$190")).toBeNull();
  });

  it("falls back to USD in the cells when no usable rate is loaded", () => {
    render(<DataGrid columns={COLUMNS} rows={ROWS} />);
    act(() => {
      writeDisplayCurrency("GBP");
    });
    expect(screen.getByText("$190")).toBeTruthy();
  });
});
