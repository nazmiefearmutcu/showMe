import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DataGrid, type DataGridColumn } from "./DataGrid";

interface Row {
  symbol: string;
}

const columns: DataGridColumn<Row>[] = [{ key: "symbol", header: "Symbol" }];
const rows: Row[] = Array.from({ length: 60 }, (_, i) => ({ symbol: `S${i + 1}` }));

afterEach(() => cleanup());

function bodyText(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("tbody tr")).map(
    (tr) => tr.textContent ?? "",
  );
}

describe("DataGrid — opt-in pagination", () => {
  it("renders every row and no pager when pageSize is omitted", () => {
    const { container } = render(<DataGrid columns={columns} rows={rows} />);
    expect(bodyText(container)).toHaveLength(60);
    expect(screen.queryByRole("navigation", { name: "Table pages" })).toBeNull();
  });

  it("shows one page at a time with a range label", () => {
    const { container } = render(<DataGrid columns={columns} rows={rows} pageSize={25} />);
    expect(bodyText(container)).toHaveLength(25);
    expect(screen.getByText("1–25 of 60")).toBeInTheDocument();
    expect(screen.getByText("Page 1 / 3")).toBeInTheDocument();
  });

  it("moves between pages and disables Prev on the first page", () => {
    const { container } = render(<DataGrid columns={columns} rows={rows} pageSize={25} />);
    const prev = screen.getByRole("button", { name: "Previous page" }) as HTMLButtonElement;
    expect(prev.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(screen.getByText("Page 2 / 3")).toBeInTheDocument();
    expect(bodyText(container)[0]).toContain("S26");
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(bodyText(container)).toHaveLength(10);
    const next = screen.getByRole("button", { name: "Next page" }) as HTMLButtonElement;
    expect(next.disabled).toBe(true);
  });

  it("resets to page 1 when the page size changes", () => {
    const { container } = render(<DataGrid columns={columns} rows={rows} pageSize={25} />);
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Rows per page" }), {
      target: { value: "50" },
    });
    expect(bodyText(container)).toHaveLength(50);
    expect(screen.getByText("Page 1 / 2")).toBeInTheDocument();
  });
});

describe("DataGrid — pagination on large grids", () => {
  const big: Row[] = Array.from({ length: 150 }, (_, i) => ({ symbol: `B${i + 1}` }));

  it("renders exactly one page, not the virtualized full list, above the virtual threshold", () => {
    const { container } = render(<DataGrid columns={columns} rows={big} pageSize={25} />);
    const lines = bodyText(container);
    expect(lines).toHaveLength(25);
    expect(lines[0]).toContain("B1");
    expect(lines[24]).toContain("B25");
  });

  it("pages through a large grid with the absolute row numbering", () => {
    const { container } = render(<DataGrid columns={columns} rows={big} pageSize={25} />);
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(bodyText(container)[0]).toContain("B26");
    expect(screen.getByText("26–50 of 150")).toBeTruthy();
  });
});

describe("DataGrid — keyboard focus on a paged grid", () => {
  it("keeps one focusable cell on the visible page after Next", () => {
    const { container } = render(
      <DataGrid columns={columns} rows={rows} pageSize={25} keyboardNavigable />,
    );
    const focusableText = () =>
      Array.from(container.querySelectorAll<HTMLElement>('td[tabindex="0"]')).map(
        (td) => td.textContent ?? "",
      );
    expect(focusableText().some((t) => t.includes("S1"))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    const onPageTwo = focusableText();
    expect(onPageTwo).toHaveLength(1);
    expect(onPageTwo[0]).toContain("S26");
  });
});
