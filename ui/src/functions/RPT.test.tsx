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

// Per-code live state the tests set; every call records the code it re-ran.
const live = vi.hoisted(() => ({
  byCode: {} as Record<string, { state: string; data?: unknown; error?: Error }>,
  refetched: [] as string[],
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: ({ code }: { code: string }) => ({
    state: live.byCode[code]?.state ?? "idle",
    data: live.byCode[code]?.data,
    error: live.byCode[code]?.error,
    refetch: () => {
      live.refetched.push(code);
    },
  }),
}));

vi.mock("@/lib/quotes", () => ({ fetchQuote: vi.fn(() => new Promise(() => undefined)) }));

import { fetchQuote } from "@/lib/quotes";
import { reportFileText } from "@/report/document-file";
import { createDocument } from "@/report/model";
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
    live.byCode = {};
    live.refetched = [];
    vi.mocked(fetchQuote).mockClear();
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
    expect(screen.getByText(/Sent to the print dialog/)).toBeTruthy();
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

const ONE_PIXEL_PNG = "data:image/png;base64,iVBORw0KGgo=";

describe("Report Builder: refresh, chart images and files on disk", () => {
  beforeEach(() => {
    store.listReports.mockReset().mockResolvedValue({ reports: [], skipped: 0 });
    store.downloadText.mockReset().mockReturnValue(true);
    store.printHtml.mockReset().mockReturnValue(true);
    live.byCode = {};
    live.refetched = [];
    vi.mocked(fetchQuote).mockClear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function setField(label: RegExp, value: string) {
    fireEvent.change(screen.getAllByLabelText(label)[0], { target: { value } });
  }

  it("keeps Refresh all disabled until a block names a source", () => {
    renderPane();
    addComponent("Heading");
    expect(
      (screen.getByRole("button", { name: "Refresh all" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("re-runs every bound fundamental and price block on Refresh all", () => {
    renderPane();
    addComponent("Fundamental");
    setField(/^symbol/, "MSFT");
    addComponent("Price");
    setField(/^symbol/, "AAPL");
    const quotesBefore = vi.mocked(fetchQuote).mock.calls.length;
    expect(live.refetched).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Refresh all" }));
    expect(live.refetched).toEqual(["FA"]);
    expect(vi.mocked(fetchQuote).mock.calls.length).toBe(quotesBefore + 1);
    expect(vi.mocked(fetchQuote).mock.calls.at(-1)?.[0]).toBe("AAPL");
  });

  it("embeds each chart's canvas as a PNG in the HTML export beside its table", () => {
    live.byCode.ECO = {
      state: "ok",
      data: {
        rows: [
          { date: "2026-01-02", close: 10 },
          { date: "2026-01-03", close: 11 },
        ],
      },
    };
    const original = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = vi.fn(() => ONE_PIXEL_PNG);
    try {
      renderPane();
      addComponent("Chart");
      setField(/^code/, "ECO");
      setField(/^field/, "close");
      expect(document.querySelector("[data-testid^='rpt-chart-']")).not.toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Export HTML" }));
      const html = String(store.downloadText.mock.calls[0][1]);
      expect(html).toContain(`<img src="${ONE_PIXEL_PNG}"`);
      expect(html).toContain("<table>");
      expect(html).not.toMatch(/https?:\/\//);
    } finally {
      HTMLCanvasElement.prototype.toDataURL = original;
    }
  });

  it("keeps the chart table and no image when the canvas cannot be read", () => {
    live.byCode.ECO = {
      state: "ok",
      data: { rows: [{ date: "2026-01-02", close: 10 }] },
    };
    const original = HTMLCanvasElement.prototype.toDataURL;
    HTMLCanvasElement.prototype.toDataURL = vi.fn(() => {
      throw new Error("tainted");
    });
    try {
      renderPane();
      addComponent("Chart");
      setField(/^code/, "ECO");
      setField(/^field/, "close");
      fireEvent.click(screen.getByRole("button", { name: "Export HTML" }));
      const html = String(store.downloadText.mock.calls[0][1]);
      expect(html).not.toContain("data:image/png");
      expect(html).toContain("<table>");
    } finally {
      HTMLCanvasElement.prototype.toDataURL = original;
    }
  });

  it("opens a report file from disk onto the canvas", async () => {
    renderPane();
    const input = screen.getByLabelText("Open report file") as HTMLInputElement;
    const doc = { ...createDocument(), title: "From disk" };
    const file = new File([reportFileText(doc)], "x.fincept", { type: "application/json" });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(screen.getByDisplayValue("From disk")).toBeTruthy());
    expect(screen.getByText(/Save it to add it to the report folder/)).toBeTruthy();
    expect(screen.getByText("Not saved yet")).toBeTruthy();
  });

  it("asks before a file replaces unsaved work, and keeps the canvas until confirmed", async () => {
    renderPane();
    addComponent("Divider");
    const input = screen.getByLabelText("Open report file") as HTMLInputElement;
    const doc = { ...createDocument(), title: "From disk" };
    const file = new File([reportFileText(doc)], "x.fincept", { type: "application/json" });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(screen.getByText("Discard unsaved changes?")).toBeTruthy());
    expect(screen.queryByDisplayValue("From disk")).toBeNull();
    expect(canvasTitles()).toEqual(["Divider"]);
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
    expect(canvasTitles()).toEqual(["Divider"]);

    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(screen.getByText("Discard unsaved changes?")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(screen.getByDisplayValue("From disk")).toBeTruthy());
    expect(canvasTitles()).toEqual([]);
  });
});
