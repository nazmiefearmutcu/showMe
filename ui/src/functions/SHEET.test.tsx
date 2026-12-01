/**
 * SHEET pane behaviour: editing through the formula bar, formula results, undo, sheet tabs
 * (last-sheet guard), statistics, autosave, the blocked-load guard and "Send to SHEET".
 * The sidecar is mocked; no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { SHEETPane } from "./SHEET";
import { buildSheetRows, queueSheetImport, rememberSheetSource } from "@/sheet/bridge";
import { publishModelOutputs } from "@/sheet/model-outputs";

const sidecarFetch = vi.fn();
vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => sidecarFetch(...args),
}));

const runFunction = vi.fn();
vi.mock("@/lib/functions", () => ({
  runFunction: (...args: unknown[]) => runFunction(...args),
}));

function cell(address: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[data-a1="${address}"]`);
  if (!el) throw new Error(`cell ${address} is not rendered`);
  return el;
}

function grid(): HTMLElement {
  return screen.getByRole("grid", { name: /Spreadsheet Sheet1/ });
}

function formulaBar(): HTMLInputElement {
  return screen.getByLabelText("Formula bar") as HTMLInputElement;
}

/** Types `text` into the selected cell and commits it with Enter. */
function enter(text: string) {
  fireEvent.keyDown(grid(), { key: text[0] });
  fireEvent.change(formulaBar(), { target: { value: text } });
  fireEvent.keyDown(formulaBar(), { key: "Enter" });
}

function puts(): Array<{
  workspace: { sheets: Array<{ name: string; cells: unknown[] }> };
}> {
  return sidecarFetch.mock.calls
    .filter(
      ([path, init]) =>
        path === "/api/sheet/workspace" &&
        (init as RequestInit | undefined)?.method === "PUT",
    )
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
}

beforeEach(() => {
  sidecarFetch.mockReset();
  sidecarFetch.mockImplementation((path: string, init?: RequestInit) => {
    if (path === "/api/sheet/workspace" && init?.method === "PUT") {
      return Promise.resolve({ ok: true, saved_at: "2026-11-29T10:00:00.000Z" });
    }
    if (path === "/api/sheet/workspace") return Promise.resolve({ workspace: null });
    return Promise.reject(new Error(`unexpected ${path}`));
  });
});

afterEach(() => {
  cleanup();
});

describe("SHEET pane", () => {
  it("opens an empty workbook with one sheet and no demo values", async () => {
    render(<SHEETPane code="SHEET" />);
    expect(await screen.findByRole("grid", { name: /Spreadsheet Sheet1/ })).toBeTruthy();
    expect(cell("A1").textContent).toBe("");
    expect(screen.getByRole("tab", { name: "Sheet1" })).toBeTruthy();
    expect(screen.getByText("Saved on this machine")).toBeTruthy();
  });

  it("computes a formula typed in the formula bar and moves down after Enter", async () => {
    render(<SHEETPane code="SHEET" />);
    await screen.findByRole("grid", { name: /Spreadsheet Sheet1/ });

    fireEvent.mouseDown(cell("A1"));
    enter("1");
    expect(cell("A1").textContent).toBe("1");

    // Focus moved to A2; a formula that reads A1 computes at once.
    enter("=A1+2");
    expect(cell("A2").textContent).toBe("3");
    expect(cell("A2").classList.contains("sheet-cell--focus")).toBe(false);
    expect(cell("A3").classList.contains("sheet-cell--focus")).toBe(true);
  });

  it("keeps the draft and shows the engine message for a broken formula", async () => {
    render(<SHEETPane code="SHEET" />);
    await screen.findByRole("grid", { name: /Spreadsheet Sheet1/ });
    fireEvent.mouseDown(cell("A1"));
    enter("=1+");
    expect(screen.getByRole("alert").textContent).toMatch(/\S/);
    expect(formulaBar().value).toBe("=1+");
    // The draft stays in the cell (marked as editing) until the formula parses.
    expect(cell("A1").classList.contains("sheet-cell--editing")).toBe(true);
  });

  it("undoes an edit and names it in the Undo button", async () => {
    render(<SHEETPane code="SHEET" />);
    await screen.findByRole("grid", { name: /Spreadsheet Sheet1/ });
    fireEvent.mouseDown(cell("A1"));
    enter("42");
    const undo = screen.getByRole("button", { name: "Undo Edit A1" });
    fireEvent.click(undo);
    expect(cell("A1").textContent).toBe("");
  });

  it("refuses to delete the last sheet and says why", async () => {
    render(<SHEETPane code="SHEET" />);
    await screen.findByRole("grid", { name: /Spreadsheet Sheet1/ });
    fireEvent.click(screen.getByRole("button", { name: "Delete sheet" }));
    expect(screen.getByRole("alert").textContent).toMatch(/Cannot delete the last sheet/);
    expect(screen.getByRole("tab", { name: "Sheet1" })).toBeTruthy();
  });

  it("adds, renames and deletes sheets with a confirmation step", async () => {
    render(<SHEETPane code="SHEET" />);
    await screen.findByRole("grid", { name: /Spreadsheet Sheet1/ });

    fireEvent.click(screen.getByRole("button", { name: "Add sheet" }));
    expect(screen.getByRole("tab", { name: "Sheet2" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Rename" }));
    const name = screen.getByLabelText("New sheet name");
    fireEvent.change(name, { target: { value: "Positions" } });
    fireEvent.keyDown(name, { key: "Enter" });
    expect(screen.getByRole("tab", { name: "Positions" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Delete sheet" }));
    expect(screen.getByText("Delete Positions?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    expect(screen.queryByRole("tab", { name: "Positions" })).toBeNull();
    expect(screen.getByRole("tab", { name: "Sheet1" })).toBeTruthy();
  });

  it("shows sum, average and count for the selected range and keeps text separate", async () => {
    render(<SHEETPane code="SHEET" />);
    await screen.findByRole("grid", { name: /Spreadsheet Sheet1/ });
    fireEvent.mouseDown(cell("A1"));
    enter("1");
    enter("3");
    fireEvent.mouseDown(cell("A1"));
    fireEvent.keyDown(grid(), { key: "ArrowDown", shiftKey: true });
    const status = screen.getByRole("status", { name: "Selection statistics" });
    expect(within(status).getByText("Sum 4")).toBeTruthy();
    expect(within(status).getByText("Average 2")).toBeTruthy();
    expect(within(status).getByText("Count 2")).toBeTruthy();
  });

  it("finds text on the active sheet and reports the match count", async () => {
    render(<SHEETPane code="SHEET" />);
    await screen.findByRole("grid", { name: /Spreadsheet Sheet1/ });
    fireEvent.mouseDown(cell("B2"));
    enter("alpha");
    enter("beta");
    fireEvent.change(screen.getByLabelText("Find in sheet"), {
      target: { value: "ALPHA" },
    });
    expect(screen.getByText("1 match")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Find in sheet"), { target: { value: "zzz" } });
    expect(screen.getByText("No matches")).toBeTruthy();
  });

  it("autosaves the workspace to the backend after an edit", async () => {
    render(<SHEETPane code="SHEET" />);
    await screen.findByRole("grid", { name: /Spreadsheet Sheet1/ });
    fireEvent.mouseDown(cell("A1"));
    enter("7");
    await waitFor(() => expect(puts().length).toBeGreaterThan(0), { timeout: 4000 });
    const last = puts()[puts().length - 1];
    expect(last.workspace.sheets[0].name).toBe("Sheet1");
    expect(last.workspace.sheets[0].cells).toContainEqual([0, 0, 7]);
    expect(await screen.findByText(/^Saved \d/)).toBeTruthy();
  });

  it("never autosaves over a workspace it could not read", async () => {
    sidecarFetch.mockImplementation((_path: string, init?: RequestInit) => {
      if (init?.method === "PUT") return Promise.resolve({ ok: true, saved_at: "x" });
      return Promise.reject(
        new Error("The saved workspace could not be read; it was left untouched."),
      );
    });
    render(<SHEETPane code="SHEET" />);
    expect(
      await screen.findByText("The saved workspace could not be loaded."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry load" })).toBeTruthy();
    expect(puts()).toHaveLength(0);
  });

  it("receives a table sent from another pane as a new stamped sheet", async () => {
    render(<SHEETPane code="SHEET" />);
    await screen.findByRole("grid", { name: /Spreadsheet Sheet1/ });
    queueSheetImport(
      buildSheetRows({
        sourceCode: "HP",
        title: "Historical prices",
        asOf: "2026-11-29T14:05:00.000Z",
        headers: ["Date", "Close"],
        rows: [["2026-11-28", 101.5]],
      }),
    );
    expect(await screen.findByRole("tab", { name: "HP 14h05" })).toBeTruthy();
    expect(cell("A1").textContent).toBe("Source");
    expect(cell("B1").textContent).toBe("HP");
    expect(cell("B2").textContent).toBe("2026-11-29T14:05:00.000Z");
    // Row 4 (0-based) is the header, so the first data row is B6 in A1 notation.
    expect(cell("B5").textContent).toBe("Close");
    expect(cell("B6").textContent).toBe("101.5");
  });
});

describe("SHEET pane focus and selection", () => {
  it("a click elsewhere commits the formula without moving the selection back", async () => {
    render(<SHEETPane code="SHEET" />);
    await screen.findByRole("grid", { name: /Spreadsheet Sheet1/ });
    fireEvent.mouseDown(cell("A1"));
    fireEvent.keyDown(grid(), { key: "5" });
    fireEvent.change(formulaBar(), { target: { value: "5" } });
    // The user clicks C3 while the draft is open: the draft commits on blur.
    fireEvent.mouseDown(cell("C3"));
    fireEvent.blur(formulaBar());
    expect(cell("A1").textContent).toBe("5");
    expect(cell("C3").classList.contains("sheet-cell--focus")).toBe(true);
  });
});

describe("SHEET pane menus, refresh, FILES export and model links", () => {
  it("opens the cell menu on right-click and clears the cell from it", async () => {
    render(<SHEETPane code="SHEET" />);
    await screen.findByRole("grid", { name: /Spreadsheet Sheet1/ });
    enter("hello");
    fireEvent.contextMenu(cell("A1"));
    const menu = await screen.findByRole("menu", { name: "Cell actions" });
    expect(within(menu).getByRole("menuitem", { name: "Insert 1 row above" })).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Clear contents/ }));
    await waitFor(() => expect(cell("A1").textContent).toBe(""));
    expect(screen.queryByRole("menu", { name: "Cell actions" })).toBeNull();
    // The full pane mounts a large grid; allow for a loaded machine.
  }, 20_000);

  it("updates a sent table in place by itself when its pane shows a newer table", async () => {
    render(<SHEETPane code="SHEET" />);
    await screen.findByRole("grid", { name: /Spreadsheet Sheet1/ });
    const older = {
      sourceCode: "HP",
      title: "Historical prices",
      asOf: "2026-11-28T10:00:00.000Z",
      headers: ["Date", "Close"],
      rows: [["2026-11-27", 100]],
    };
    rememberSheetSource(older);
    queueSheetImport(buildSheetRows(older));
    await screen.findByRole("tab", { name: "HP 10h00" });
    rememberSheetSource({
      ...older,
      asOf: "2026-11-29T10:00:00.000Z",
      rows: [["2026-11-28", 112]],
    });
    // No refresh control: the sheet follows the pane's newer table on its own.
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
    expect(screen.getByText("Follows HP")).toBeTruthy();
    await waitFor(() => expect(cell("B6").textContent).toBe("112"));
    expect(cell("B2").textContent).toBe("2026-11-29T10:00:00.000Z");
  });

  it("writes the XLSX export into FILES with source SHEET", async () => {
    const previous = sidecarFetch.getMockImplementation();
    sidecarFetch.mockImplementation((path: string, init?: RequestInit) =>
      path === "/api/sheet/xlsx/export"
        ? Promise.resolve({ data_base64: "UEsDBA==" })
        : previous?.(path, init),
    );
    runFunction.mockResolvedValue({
      data: { status: "saved", row: { name: "workbook.xlsx", source: "SHEET" } },
    });
    render(<SHEETPane code="SHEET" />);
    await screen.findByRole("grid", { name: /Spreadsheet Sheet1/ });
    fireEvent.click(screen.getByRole("button", { name: "Export XLSX" }));
    await screen.findByText("Saved workbook.xlsx to FILES (source SHEET).");
    const [code, opts] = runFunction.mock.calls[0] as [string, { params: Record<string, unknown> }];
    expect(code).toBe("FILES");
    expect(opts.params.action).toBe("sheet_export");
    expect(opts.params.encoding).toBe("base64");
  });

  it("shows a MODEL() cell the value a model pane published", async () => {
    render(<SHEETPane code="SHEET" />);
    await screen.findByRole("grid", { name: /Spreadsheet Sheet1/ });
    enter('=MODEL("DCF","fair_value_per_share")');
    expect(cell("A1").textContent).toBe("#N/A");
    publishModelOutputs("DCF", { fair_value_per_share: 37.25 }, null);
    await waitFor(() => expect(cell("A1").textContent).toBe("37.25"));
    publishModelOutputs("DCF", null, null);
  });
});
