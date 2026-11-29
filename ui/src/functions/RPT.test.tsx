import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

const store = vi.hoisted(() => ({
  listReports: vi.fn(),
  saveReport: vi.fn(),
  loadReport: vi.fn(),
  deleteReport: vi.fn(),
  downloadText: vi.fn(),
  printHtml: vi.fn(),
}));

vi.mock("@/report/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/report/store")>();
  return { ...actual, ...store };
});

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: "idle",
    data: undefined,
    error: undefined,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/lib/quotes", () => ({ fetchQuote: vi.fn(() => new Promise(() => undefined)) }));

import { RPTPane } from "./RPT";

function renderPane() {
  return render(<RPTPane code="RPT" />);
}

function addComponent(label: string) {
  fireEvent.click(screen.getByRole("button", { name: `Add ${label}` }));
}

function canvasTitles(): string[] {
  return Array.from(document.querySelectorAll(".rpt-block__type")).map(
    (el) => el.textContent ?? "",
  );
}

describe("Report Builder pane", () => {
  beforeEach(() => {
    store.listReports.mockReset().mockResolvedValue({ reports: [], skipped: 0 });
    store.saveReport.mockReset();
    store.loadReport.mockReset();
    store.deleteReport.mockReset().mockResolvedValue(true);
    store.downloadText.mockReset().mockReturnValue(true);
    store.printHtml.mockReset().mockReturnValue(true);
  });
  afterEach(() => cleanup());

  it("opens on an empty page with the palette grouped by kind", () => {
    renderPane();
    expect(screen.getByText("Report Builder")).toBeTruthy();
    expect(screen.getByText("Empty report")).toBeTruthy();
    const palette = screen.getByRole("navigation", { name: "Add component" });
    for (const group of ["Text", "Data", "Live market", "Layout"]) {
      expect(within(palette).getAllByText(group).length).toBeGreaterThan(0);
    }
    expect(screen.getByRole("button", { name: "Add Price" })).toBeTruthy();
    expect(screen.getByText("Not saved yet")).toBeTruthy();
  });

  it("adds a component from the palette and selects it for editing", () => {
    renderPane();
    addComponent("Heading");
    expect(canvasTitles()).toEqual(["Heading"]);
    expect(screen.getByText("Level 2")).toBeTruthy();
    fireEvent.change(screen.getByDisplayValue("Section heading"), {
      target: { value: "Macro outlook" },
    });
    expect(screen.getByRole("heading", { level: 2, name: "Macro outlook" })).toBeTruthy();
  });

  it("undoes and redoes an addition with the toolbar", () => {
    renderPane();
    addComponent("Divider");
    expect(canvasTitles()).toEqual(["Divider"]);
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(canvasTitles()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Redo" }));
    expect(canvasTitles()).toEqual(["Divider"]);
  });

  it("undoes with Ctrl+Z and redoes with Ctrl+Shift+Z from the pane", () => {
    renderPane();
    addComponent("Divider");
    const root = document.querySelector(".rpt-root") as HTMLElement;
    fireEvent.keyDown(root, { key: "z", ctrlKey: true });
    expect(canvasTitles()).toEqual([]);
    fireEvent.keyDown(root, { key: "z", ctrlKey: true, shiftKey: true });
    expect(canvasTitles()).toEqual(["Divider"]);
  });

  it("moves a block up and down and disables the edges", () => {
    renderPane();
    addComponent("Callout");
    addComponent("Quote");
    expect(canvasTitles()).toEqual(["Callout", "Quote"]);
    fireEvent.click(screen.getByRole("button", { name: "Move Quote up" }));
    expect(canvasTitles()).toEqual(["Quote", "Callout"]);
    expect(
      (screen.getByRole("button", { name: "Move Quote up" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Move Quote down" }));
    expect(canvasTitles()).toEqual(["Callout", "Quote"]);
  });

  it("duplicates and deletes a block", () => {
    renderPane();
    addComponent("Divider");
    fireEvent.click(screen.getByRole("button", { name: "Duplicate Divider" }));
    expect(canvasTitles()).toEqual(["Divider", "Divider"]);
    fireEvent.click(screen.getAllByRole("button", { name: "Delete Divider" })[0]);
    expect(canvasTitles()).toEqual(["Divider"]);
  });

  it("applies a template, shows the function codes it reads and keeps the title", () => {
    renderPane();
    fireEvent.click(screen.getByText("Templates"));
    expect(screen.getByText("Reads: ECO, ECST, BTMM, REGM")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Apply Macro template" }));
    expect(screen.getByDisplayValue("Macro report")).toBeTruthy();
    expect(canvasTitles()).toContain("Table");
    expect(screen.getByText(/Applied the Macro template/)).toBeTruthy();
  });

  it("asks before replacing unsaved work with a new report", () => {
    renderPane();
    addComponent("Divider");
    fireEvent.click(screen.getByRole("button", { name: "New" }));
    expect(screen.getByText("Discard unsaved changes?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(canvasTitles()).toEqual(["Divider"]);
    fireEvent.click(screen.getByRole("button", { name: "New" }));
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(canvasTitles()).toEqual([]);
  });

  it("saves the document and reports the saved state", async () => {
    store.saveReport.mockResolvedValue({
      id: "macro-note",
      title: "Untitled report",
      saved_at: "t",
      blocks: 1,
    });
    renderPane();
    addComponent("Divider");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByText(/Saved "Untitled report"/)).toBeTruthy());
    expect(store.saveReport).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Untitled report" }),
      expect.objectContaining({ title: "Untitled report" }),
    );
    expect(screen.getByText("Saved")).toBeTruthy();
  });

  it("shows the backend's refusal when a save fails", async () => {
    store.saveReport.mockRejectedValue(new Error("report is larger than 2 MB"));
    renderPane();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(screen.getByText("report is larger than 2 MB")).toBeTruthy(),
    );
  });

  it("opens a saved report from the Reports tab", async () => {
    store.listReports.mockResolvedValue({
      reports: [
        { id: "q3", title: "Q3 review", saved_at: "2026-10-01T10:00:00Z", blocks: 1 },
      ],
      skipped: 0,
    });
    store.loadReport.mockResolvedValue({
      id: "q3",
      title: "Q3 review",
      saved_at: "2026-10-01T10:00:00Z",
      blocks: 1,
      document: {
        schema: 1,
        title: "Q3 review",
        theme: "slate",
        blocks: [{ id: "h1", type: "divider" }],
      },
    });
    renderPane();
    fireEvent.click(screen.getByText("Reports"));
    await waitFor(() => expect(screen.getByText("Q3 review")).toBeTruthy());
    fireEvent.click(screen.getByText("Q3 review"));
    await waitFor(() => expect(screen.getByDisplayValue("Q3 review")).toBeTruthy());
    expect(store.loadReport).toHaveBeenCalledWith("q3");
    expect(canvasTitles()).toEqual(["Divider"]);
    expect((screen.getByLabelText("Theme") as HTMLSelectElement).value).toBe("slate");
  });

  it("shows an empty list state when nothing has been saved", async () => {
    renderPane();
    fireEvent.click(screen.getByText("Reports"));
    await waitFor(() => expect(screen.getByText(/No saved reports yet/)).toBeTruthy());
  });

  it("exports a self-contained HTML file named after the report", () => {
    renderPane();
    addComponent("Heading");
    fireEvent.click(screen.getByRole("button", { name: "Export HTML" }));
    expect(store.downloadText).toHaveBeenCalledTimes(1);
    const [name, html] = store.downloadText.mock.calls[0];
    expect(name).toMatch(/^untitled-report-\d{4}-\d{2}-\d{2}\.html$/);
    expect(html).toContain("<!doctype html>");
    expect(html).not.toMatch(/<script/);
    expect(screen.getByText(/HTML exported/)).toBeTruthy();
  });

  it("sends the print layout to the print dialog", () => {
    renderPane();
    addComponent("Heading");
    fireEvent.click(screen.getByRole("button", { name: "Print or PDF" }));
    expect(store.printHtml).toHaveBeenCalledTimes(1);
    expect(store.printHtml.mock.calls[0][0]).toContain("@page");
    expect(screen.getByText(/print dialog opened/)).toBeTruthy();
  });

  it("previews the same print layout in a frame and returns to the canvas", () => {
    renderPane();
    addComponent("Heading");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    const frame = screen.getByTitle("Print preview") as HTMLIFrameElement;
    expect(frame.getAttribute("srcdoc")).toContain("@page");
    expect(screen.queryByRole("button", { name: "Add Heading" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.queryByTitle("Print preview")).toBeNull();
  });

  it("changes the report theme from the toolbar", () => {
    renderPane();
    fireEvent.change(screen.getByLabelText("Theme"), { target: { value: "terminal" } });
    expect((screen.getByLabelText("Theme") as HTMLSelectElement).value).toBe("terminal");
  });

  it("names a deleted saved report in the confirmation before removing it", async () => {
    store.listReports.mockResolvedValue({
      reports: [{ id: "old", title: "Old note", saved_at: null, blocks: 0 }],
      skipped: 0,
    });
    renderPane();
    fireEvent.click(screen.getByText("Reports"));
    await waitFor(() => expect(screen.getByText("Old note")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Delete Old note" }));
    expect(screen.getByText("Delete this saved report?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(store.deleteReport).toHaveBeenCalledWith("old"));
  });
});

describe("contents block on the canvas", () => {
  afterEach(() => cleanup());

  it("lists the headings that are on the canvas", () => {
    renderPane();
    addComponent("Heading");
    fireEvent.change(screen.getByDisplayValue("Section heading"), {
      target: { value: "Findings" },
    });
    addComponent("Contents");
    const nav = screen.getByRole("navigation", { name: "Contents" });
    expect(within(nav).getByText("Findings")).toBeTruthy();
  });
});
