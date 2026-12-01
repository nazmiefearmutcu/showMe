import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DataGrid, type DataGridColumn } from "./DataGrid";

interface Row {
  symbol: string;
  name: string;
  px: number;
}

const columns: DataGridColumn<Row>[] = [
  { key: "symbol", header: "Symbol" },
  { key: "name", header: "Name" },
  { key: "px", header: "Price", numeric: true },
];

const rows: Row[] = [
  { symbol: "AAPL", name: "Apple Inc", px: 190 },
  { symbol: "MSFT", name: "Microsoft", px: 410 },
  { symbol: "NVDA", name: "NVIDIA", px: 880 },
  { symbol: "TSLA", name: "Tesla", px: 240 },
  { symbol: "AMZN", name: "Amazon", px: 180 },
];

function bodyRows(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("tbody tr.showme-data-row")).map(
    (tr) => tr.textContent ?? "",
  );
}

function headerTexts(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("thead th")).map(
    (th) => th.textContent ?? "",
  );
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("DataGrid — quick filter (opt-in)", () => {
  it("renders no filter box and every row when filterable is omitted", () => {
    const { container } = render(<DataGrid columns={columns} rows={rows} />);
    expect(screen.queryByLabelText("Filter rows")).toBeNull();
    expect(bodyRows(container)).toHaveLength(5);
  });

  it("matches case-insensitively over every visible column by default", () => {
    const { container } = render(<DataGrid columns={columns} rows={rows} filterable />);
    fireEvent.change(screen.getByLabelText("Filter rows"), { target: { value: "APPLE" } });
    expect(bodyRows(container)).toHaveLength(1);
    expect(bodyRows(container)[0]).toContain("AAPL");
    expect(screen.getByText("1 of 5")).toBeInTheDocument();
  });

  it("matches numeric cells through their raw value", () => {
    const { container } = render(<DataGrid columns={columns} rows={rows} filterable />);
    fireEvent.change(screen.getByLabelText("Filter rows"), { target: { value: "880" } });
    expect(bodyRows(container)).toEqual([expect.stringContaining("NVDA")]);
  });

  it("searches only the chosen filterColumns", () => {
    const { container } = render(
      <DataGrid columns={columns} rows={rows} filterable filterColumns={["symbol"]} />,
    );
    fireEvent.change(screen.getByLabelText("Filter rows"), { target: { value: "tesla" } });
    expect(bodyRows(container)).toHaveLength(0);
    expect(screen.getByText('No rows match "tesla"')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Filter rows"), { target: { value: "tsla" } });
    expect(bodyRows(container)).toEqual([expect.stringContaining("TSLA")]);
  });

  it("uses a column filterText accessor when one is given", () => {
    const withText: DataGridColumn<Row>[] = [
      { key: "symbol", header: "Symbol" },
      { key: "px", header: "Price", filterText: (r) => `${r.px}usd` },
    ];
    const { container } = render(
      <DataGrid columns={withText} rows={rows} filterable filterColumns={["px"]} />,
    );
    fireEvent.change(screen.getByLabelText("Filter rows"), { target: { value: "410usd" } });
    expect(bodyRows(container)).toEqual([expect.stringContaining("MSFT")]);
  });

  it("uses a string render result as the searchable text", () => {
    const rendered: DataGridColumn<Row>[] = [
      { key: "symbol", header: "Symbol" },
      { key: "px", header: "Price", render: (r) => `$${r.px}` },
    ];
    const { container } = render(
      <DataGrid columns={rendered} rows={rows} filterable filterColumns={["px"]} />,
    );
    fireEvent.change(screen.getByLabelText("Filter rows"), { target: { value: "$240" } });
    expect(bodyRows(container)).toEqual([expect.stringContaining("TSLA")]);
  });

  it("clears on Escape and shows every row again", () => {
    const { container } = render(<DataGrid columns={columns} rows={rows} filterable />);
    const input = screen.getByLabelText("Filter rows") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "nvidia" } });
    expect(bodyRows(container)).toHaveLength(1);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("");
    expect(bodyRows(container)).toHaveLength(5);
  });

  it("filters before pagination and returns to page 1", () => {
    const many: Row[] = Array.from({ length: 60 }, (_, i) => ({
      symbol: `X${i + 1}`,
      name: i % 2 === 0 ? "even" : "odd",
      px: i,
    }));
    const { container } = render(
      <DataGrid columns={columns} rows={many} filterable pageSize={25} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(screen.getByText("Page 2 / 3")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Filter rows"), { target: { value: "even" } });
    expect(screen.getByText("30 of 60")).toBeInTheDocument();
    expect(screen.getByText("Page 1 / 2")).toBeInTheDocument();
    expect(bodyRows(container)).toHaveLength(25);
  });
});

describe("DataGrid — column visibility menu", () => {
  it("shows no Columns button unless columnsMenu is set", () => {
    render(<DataGrid columns={columns} rows={rows} />);
    expect(screen.queryByRole("button", { name: /^Columns/ })).toBeNull();
  });

  it("hides and shows a column from the menu", () => {
    const { container } = render(<DataGrid columns={columns} rows={rows} columnsMenu />);
    expect(headerTexts(container)).toEqual(["Symbol", "Name", "Price"]);
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Name" }));
    expect(headerTexts(container)).toEqual(["Symbol", "Price"]);
    expect(bodyRows(container)[0]).not.toContain("Apple Inc");
    expect(screen.getByRole("button", { name: "Columns (2/3)" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "Name" }));
    expect(headerTexts(container)).toEqual(["Symbol", "Name", "Price"]);
  });

  it("never lets the last visible column be hidden", () => {
    const { container } = render(
      <DataGrid columns={columns} rows={rows} columnsMenu persistKey="test-last" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Name" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Price" }));
    const symbol = screen.getByRole("checkbox", { name: "Symbol" }) as HTMLInputElement;
    expect(symbol.disabled).toBe(true);
    expect(headerTexts(container)).toEqual(["Symbol"]);
  });

  it("persists hidden columns per persistKey", () => {
    const first = render(
      <DataGrid columns={columns} rows={rows} columnsMenu persistKey="port-positions" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Name" }));
    expect(window.localStorage.getItem("showme.datagrid.columns.port-positions")).toBe(
      JSON.stringify(["name"]),
    );
    first.unmount();

    const again = render(
      <DataGrid columns={columns} rows={rows} columnsMenu persistKey="port-positions" />,
    );
    expect(headerTexts(again.container)).toEqual(["Symbol", "Price"]);

    cleanup();
    const other = render(
      <DataGrid columns={columns} rows={rows} columnsMenu persistKey="watch" />,
    );
    expect(headerTexts(other.container)).toEqual(["Symbol", "Name", "Price"]);
  });

  it("ignores a corrupt stored value and keeps every column", () => {
    window.localStorage.setItem("showme.datagrid.columns.bad", "{not json");
    const { container } = render(
      <DataGrid columns={columns} rows={rows} columnsMenu persistKey="bad" />,
    );
    expect(headerTexts(container)).toEqual(["Symbol", "Name", "Price"]);
  });

  it("still hides columns for the session when storage throws", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const { container } = render(
      <DataGrid columns={columns} rows={rows} columnsMenu persistKey="blocked" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Symbol" }));
    expect(headerTexts(container)).toEqual(["Name", "Price"]);
  });
});
