import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DataGrid, type DataGridColumn } from "./DataGrid";

interface Order {
  id: string;
  status: "pending" | "filled";
}

const columns: DataGridColumn<Order>[] = [
  { key: "id", header: "Order" },
  { key: "status", header: "Status" },
];

const rows: Order[] = [
  { id: "O-1", status: "pending" },
  { id: "O-2", status: "filled" },
];

afterEach(() => cleanup());

describe("DataGrid — row actions (opt-in)", () => {
  it("adds no actions column when rowActions is omitted", () => {
    const { container } = render(<DataGrid columns={columns} rows={rows} />);
    expect(container.querySelectorAll("thead th")).toHaveLength(2);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("renders one button per action on every row under an Actions header", () => {
    const { container } = render(
      <DataGrid
        columns={columns}
        rows={rows}
        rowActions={[
          { label: "Approve", onClick: () => undefined },
          { label: "Reject", onClick: () => undefined, danger: true },
        ]}
      />,
    );
    const headers = Array.from(container.querySelectorAll("thead th")).map(
      (th) => th.textContent,
    );
    expect(headers).toEqual(["Order", "Status", "Actions"]);
    expect(screen.getAllByRole("button", { name: "Approve" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "Reject" })).toHaveLength(2);
  });

  it("calls onClick with the row and its index, without activating the row", () => {
    const onAction = vi.fn();
    const onRowClick = vi.fn();
    render(
      <DataGrid
        columns={columns}
        rows={rows}
        onRowClick={onRowClick}
        rowActions={[{ label: "Approve", onClick: onAction }]}
      />,
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Approve" })[1]);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledWith(rows[1], 1);
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it("disables a static action and a per-row action", () => {
    render(
      <DataGrid
        columns={columns}
        rows={rows}
        rowActions={[
          { label: "Cancel", onClick: () => undefined, disabled: true },
          {
            label: "Approve",
            onClick: () => undefined,
            disabled: (row) => row.status !== "pending",
          },
        ]}
      />,
    );
    const cancel = screen.getAllByRole("button", { name: "Cancel" }) as HTMLButtonElement[];
    expect(cancel.every((b) => b.disabled)).toBe(true);
    const approve = screen.getAllByRole("button", {
      name: "Approve",
    }) as HTMLButtonElement[];
    expect(approve[0].disabled).toBe(false);
    expect(approve[1].disabled).toBe(true);
  });

  it("styles danger actions with the theme negative token", () => {
    render(
      <DataGrid
        columns={columns}
        rows={rows}
        rowActions={[
          { label: "Reject", onClick: () => undefined, danger: true },
          { label: "Approve", onClick: () => undefined },
        ]}
      />,
    );
    const reject = screen.getAllByRole("button", { name: "Reject" })[0];
    const approve = screen.getAllByRole("button", { name: "Approve" })[0];
    expect(reject.style.color).toBe("var(--negative)");
    expect(approve.style.color).toBe("");
  });

  it("does not fire the row activation when Enter is pressed on a button", () => {
    const onRowClick = vi.fn();
    render(
      <DataGrid
        columns={columns}
        rows={rows}
        onRowClick={onRowClick}
        keyboardNavigable
        rowActions={[{ label: "Approve", onClick: () => undefined }]}
      />,
    );
    fireEvent.keyDown(screen.getAllByRole("button", { name: "Approve" })[0], {
      key: "Enter",
    });
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it("uses a custom header label when given", () => {
    const { container } = render(
      <DataGrid
        columns={columns}
        rows={rows}
        rowActionsHeader="Do"
        rowActions={[{ label: "Approve", onClick: () => undefined }]}
      />,
    );
    expect(container.querySelectorAll("thead th")[2].textContent).toBe("Do");
  });

  it("keeps the actions column out of the row copy text", () => {
    const onCopyRow = vi.fn();
    const { container } = render(
      <DataGrid
        columns={columns}
        rows={rows}
        keyboardNavigable
        onCopyRow={onCopyRow}
        rowActions={[{ label: "Approve", onClick: () => undefined }]}
      />,
    );
    const cell = container.querySelector('[data-cell="0-0"]') as HTMLElement;
    fireEvent.keyDown(cell, { key: "c", ctrlKey: true, shiftKey: true });
    expect(onCopyRow).toHaveBeenCalledWith("O-1\tpending", rows[0], 0);
  });

  it("uses a per-row aria-label when given, while the visible label stays short", () => {
    render(
      <DataGrid
        columns={columns}
        rows={rows}
        rowActions={[
          {
            label: "Approve",
            onClick: () => undefined,
            ariaLabel: (row) => `Approve ${row.id}`,
          },
        ]}
      />,
    );
    expect(screen.getByRole("button", { name: "Approve O-1" }).textContent).toBe("Approve");
    expect(screen.getByRole("button", { name: "Approve O-2" })).toBeInTheDocument();
  });
});
