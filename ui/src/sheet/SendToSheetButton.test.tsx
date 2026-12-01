import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SendToSheetButton } from "./SendToSheetButton";
import { DataGrid, type DataGridColumn } from "@/design-system";
import { __resetSheetBridgeForTests, takeQueuedSheetImports } from "./bridge";

const base = {
  sourceCode: "DVD",
  title: "Dividends",
  headers: ["Ex-date", "Amount"],
  rows: [["2026-03-01", 0.25]],
};

beforeEach(() => __resetSheetBridgeForTests());
afterEach(() => cleanup());

describe("SendToSheetButton", () => {
  it("queues a stamped sheet for the SHEET pane when clicked", () => {
    render(<SendToSheetButton {...base} asOf="2026-11-29T09:30:00.000Z" />);
    fireEvent.click(screen.getByRole("button", { name: "Send DVD table to SHEET" }));
    expect(screen.getByRole("status").textContent).toBe("Sent to SHEET");
    const queued = takeQueuedSheetImports();
    expect(queued).toHaveLength(1);
    expect(queued[0].sourceCode).toBe("DVD");
    expect(queued[0].rows[0]).toEqual(["Source", "DVD"]);
  });

  it("explains why a table without an as-of time was not sent", () => {
    render(<SendToSheetButton {...base} asOf="" />);
    fireEvent.click(screen.getByRole("button", { name: "Send DVD table to SHEET" }));
    expect(screen.getByRole("status").textContent).toMatch(/no valid as-of time/);
    expect(takeQueuedSheetImports()).toHaveLength(0);
  });
});

interface Dividend {
  ex: string;
  amount: number | null;
  currency: string;
}

const DIVIDEND_COLUMNS: DataGridColumn<Dividend>[] = [
  { key: "ex", header: "Ex-date", render: (r) => <span>{r.ex}</span> },
  { key: "amount", header: "Amount", numeric: true },
  { key: "currency", header: "Currency" },
];

const DIVIDENDS: Dividend[] = [
  { ex: "2026-03-01", amount: 0.25, currency: "USD" },
  { ex: "2025-12-01", amount: null, currency: "USD" },
];

describe("Send to SHEET from a DataGrid pane", () => {
  it("renders one send action in the grid toolbar and queues the visible table, stamped", () => {
    render(
      <DataGrid
        columns={DIVIDEND_COLUMNS}
        rows={DIVIDENDS}
        rowKey={(r) => r.ex}
        ariaLabel="Dividend history rows"
        sheetSource={{
          sourceCode: "DVD",
          title: "Dividends — AAPL history",
          asOf: "2026-11-29T09:30:00.000Z",
        }}
      />,
    );
    const buttons = screen.getAllByRole("button", { name: "Send DVD table to SHEET" });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0] as HTMLElement);

    expect(screen.getByRole("status").textContent).toBe("Sent to SHEET");
    const [sent] = takeQueuedSheetImports();
    expect(sent?.sourceCode).toBe("DVD");
    expect(sent?.asOf).toBe("2026-11-29T09:30:00.000Z");
    expect(sent?.rows).toEqual([
      ["Source", "DVD"],
      ["As of", "2026-11-29T09:30:00.000Z"],
      ["Title", "Dividends — AAPL history"],
      [],
      ["Ex-date", "Amount", "Currency"],
      ["2026-03-01", 0.25, "USD"],
      ["2025-12-01", null, "USD"],
    ]);
  });

  it("sends only the filtered rows and says so in the title", () => {
    render(
      <DataGrid
        columns={DIVIDEND_COLUMNS}
        rows={DIVIDENDS}
        rowKey={(r) => r.ex}
        ariaLabel="Dividend rows"
        filterable
        sheetSource={{
          sourceCode: "DVD",
          title: "Dividends",
          asOf: "2026-11-29T09:30:00.000Z",
        }}
      />,
    );
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter rows" }), {
      target: { value: "2026-03" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send DVD table to SHEET" }));
    const [sent] = takeQueuedSheetImports();
    expect(sent?.rows[2]).toEqual(["Title", "Dividends (1 of 2 rows)"]);
    expect(sent?.rows).toHaveLength(6);
    expect(sent?.rows[5]).toEqual(["2026-03-01", 0.25, "USD"]);
  });

  it("refuses a grid without an as-of stamp and queues nothing", () => {
    render(
      <DataGrid
        columns={DIVIDEND_COLUMNS}
        rows={DIVIDENDS}
        rowKey={(r) => r.ex}
        ariaLabel="Dividend rows"
        sheetSource={{ sourceCode: "DVD", title: "Dividends", asOf: null }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send DVD table to SHEET" }));
    expect(screen.getByRole("status").textContent).toMatch(/no valid as-of time/);
    expect(takeQueuedSheetImports()).toHaveLength(0);
  });

  it("renders no send action when the grid has no sheet source", () => {
    render(
      <DataGrid columns={DIVIDEND_COLUMNS} rows={DIVIDENDS} rowKey={(r) => r.ex} ariaLabel="Plain" />,
    );
    expect(screen.queryByRole("button", { name: /to SHEET/ })).toBeNull();
  });
});
