/**
 * DataGrid layout props: column order, controlled widths and the row context
 * menu trigger (pointer, ContextMenu key and Shift+F10).
 */
import { cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DataGrid, type DataGridColumn } from "./DataGrid";

interface Row {
  symbol: string;
  price: number;
  volume: number;
}

const ROWS: Row[] = [
  { symbol: "AAPL", price: 190, volume: 10 },
  { symbol: "MSFT", price: 410, volume: 20 },
];

const COLUMNS: DataGridColumn<Row>[] = [
  { key: "symbol", header: "Symbol", width: 100 },
  { key: "price", header: "Price", numeric: true, width: 90 },
  { key: "volume", header: "Volume", numeric: true, width: 80 },
];

function headerOrder(): string[] {
  return screen
    .getAllByRole("columnheader")
    .map((th) => th.textContent?.replace(/[▲▼⇅]/g, "").trim() ?? "");
}

afterEach(() => {
  cleanup();
});

describe("DataGrid — column order", () => {
  it("renders listed keys first in the requested order and keeps unlisted columns after them", () => {
    render(<DataGrid columns={COLUMNS} rows={ROWS} columnOrder={["volume", "symbol"]} />);
    expect(headerOrder()).toEqual(["Volume", "Symbol", "Price"]);
  });

  it("ignores unknown keys and keeps declared order when no order is given", () => {
    const { unmount } = render(
      <DataGrid columns={COLUMNS} rows={ROWS} columnOrder={["nope"]} />,
    );
    expect(headerOrder()).toEqual(["Symbol", "Price", "Volume"]);
    unmount();
  });
});

describe("DataGrid — controlled column widths", () => {
  it("applies the controlled width map to the column definitions", () => {
    const { container } = render(
      <DataGrid columns={COLUMNS} rows={ROWS} columnWidths={{ price: 150 }} />,
    );
    const cols = Array.from(container.querySelectorAll("col"));
    expect(cols[1].style.width).toBe("150px");
    // A column without a stored width keeps its declared width.
    expect(cols[0].style.width).toBe("100px");
  });

  it("reports drag steps through onColumnWidthChange and clamps to the minimum", () => {
    const onChange = vi.fn();
    const { container } = render(
      <DataGrid
        columns={COLUMNS}
        rows={ROWS}
        resizable
        columnWidths={{}}
        onColumnWidthChange={onChange}
        minColumnWidth={60}
      />,
    );
    const handle = container.querySelector<HTMLElement>('[data-resize-key="price"]');
    expect(handle).not.toBeNull();
    fireEvent.mouseDown(handle!, { clientX: 200 });
    fireEvent(window, createMouseMove(260));
    expect(onChange).toHaveBeenLastCalledWith("price", 150);
    fireEvent(window, createMouseMove(-1000));
    expect(onChange).toHaveBeenLastCalledWith("price", 60);
    fireEvent.mouseUp(window);
  });

  it("reports a double-click reset as a null width", () => {
    const onChange = vi.fn();
    const { container } = render(
      <DataGrid
        columns={COLUMNS}
        rows={ROWS}
        resizable
        columnWidths={{ price: 150 }}
        onColumnWidthChange={onChange}
      />,
    );
    const handle = container.querySelector<HTMLElement>('[data-resize-key="price"]');
    fireEvent.doubleClick(handle!);
    expect(onChange).toHaveBeenCalledWith("price", null);
  });
});

describe("DataGrid — row context menu", () => {
  it("opens on right-click with the pointer position and suppresses the native menu", () => {
    const onMenu = vi.fn();
    const { container } = render(
      <DataGrid columns={COLUMNS} rows={ROWS} onRowContextMenu={onMenu} />,
    );
    const row = container.querySelectorAll("tbody tr")[1];
    const event = createEvent.contextMenu(row, { clientX: 320, clientY: 210 });
    fireEvent(row, event);
    expect(event.defaultPrevented).toBe(true);
    expect(onMenu).toHaveBeenCalledWith(ROWS[1], 1, { x: 320, y: 210 });
  });

  it("opens from the keyboard with Shift+F10 on a focused cell", () => {
    const onMenu = vi.fn();
    const { container } = render(
      <DataGrid
        columns={COLUMNS}
        rows={ROWS}
        keyboardNavigable
        onRowContextMenu={onMenu}
      />,
    );
    const cell = container.querySelector<HTMLElement>('td[data-cell="0-0"]');
    expect(cell).not.toBeNull();
    fireEvent.keyDown(cell!, { key: "F10", shiftKey: true });
    expect(onMenu).toHaveBeenCalledTimes(1);
    expect(onMenu.mock.calls[0][0]).toBe(ROWS[0]);
    expect(onMenu.mock.calls[0][1]).toBe(0);
  });

  it("opens from the ContextMenu key on a focused cell", () => {
    const onMenu = vi.fn();
    const { container } = render(
      <DataGrid
        columns={COLUMNS}
        rows={ROWS}
        keyboardNavigable
        onRowContextMenu={onMenu}
      />,
    );
    const cell = container.querySelector<HTMLElement>('td[data-cell="1-1"]');
    fireEvent.keyDown(cell!, { key: "ContextMenu" });
    expect(onMenu).toHaveBeenCalledTimes(1);
    expect(onMenu.mock.calls[0][0]).toBe(ROWS[1]);
  });

  it("does not open for plain F10", () => {
    const onMenu = vi.fn();
    const { container } = render(
      <DataGrid
        columns={COLUMNS}
        rows={ROWS}
        keyboardNavigable
        onRowContextMenu={onMenu}
      />,
    );
    const cell = container.querySelector<HTMLElement>('td[data-cell="0-0"]');
    fireEvent.keyDown(cell!, { key: "F10" });
    expect(onMenu).not.toHaveBeenCalled();
  });
});

function createMouseMove(clientX: number): Event {
  const ev = new MouseEvent("mousemove", { clientX });
  return ev;
}
