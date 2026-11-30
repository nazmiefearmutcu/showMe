/**
 * BQUANT notebook model: cell operations, nbformat 4 round trip, safe Markdown,
 * and per-viewer source persistence. Pure functions only (no DOM, no network).
 */
import { describe, expect, it } from "vitest";
import {
  applyRunResult,
  CELL_TITLE_MAX,
  clearAllOutputs,
  createCell,
  deleteCell,
  duplicateCell,
  escapeHtml,
  insertCell,
  ipynbToCells,
  markRunning,
  moveCell,
  normalizeCellTitle,
  notebookDocumentText,
  notebookToIpynb,
  parseNotebookText,
  renameCell,
  renderMarkdown,
  reorderCell,
  restoreSources,
  serializeSources,
  setCellSource,
  timeLimitLabel,
  type NotebookCell,
} from "./bquant-notebook";

function cellsOf(...sources: string[]): NotebookCell[] {
  return sources.map((s, i) => ({
    ...createCell(i % 2 === 0 ? "code" : "markdown", s),
    id: `c${i}`,
  }));
}

describe("cell operations", () => {
  it("moves a cell up and down and ignores moves past the ends", () => {
    const cells = cellsOf("a", "b", "c");
    expect(moveCell(cells, "c1", -1).map((c) => c.id)).toEqual(["c1", "c0", "c2"]);
    expect(moveCell(cells, "c1", 1).map((c) => c.id)).toEqual(["c0", "c2", "c1"]);
    expect(moveCell(cells, "c0", -1)).toBe(cells);
    expect(moveCell(cells, "c2", 1)).toBe(cells);
  });

  it("duplicates a cell after the original without copying its outputs or run state", () => {
    const base = cellsOf("print(1)");
    const ran = applyRunResult(base, "c0", {
      status: "ok",
      outputs: [{ type: "stdout", text: "1\n" }],
      execution_count: 3,
      duration_ms: 2,
      python: "3.13.15",
    });
    const copied = duplicateCell(ran, "c0");
    expect(copied).toHaveLength(2);
    expect(copied[1].id).not.toBe("c0");
    expect(copied[1].source).toBe("print(1)");
    expect(copied[1].outputs).toEqual([]);
    expect(copied[1].status).toBe("idle");
  });

  it("deletes and inserts cells, keeping the new cell's position", () => {
    const cells = cellsOf("a", "b");
    expect(deleteCell(cells, "c0").map((c) => c.id)).toEqual(["c1"]);
    const inserted = insertCell(cells, "code", "c0");
    expect(inserted.cells[1].id).toBe(inserted.id);
    expect(insertCell(cells, "markdown").cells.at(-1)?.type).toBe("markdown");
  });

  it("edits one cell's source and clears all outputs", () => {
    const cells = setCellSource(cellsOf("a", "b"), "c1", "changed");
    expect(cells[1].source).toBe("changed");
    const ran = applyRunResult(cells, "c0", {
      status: "error",
      outputs: [{ type: "error", ename: "X", evalue: "y" }],
    });
    expect(clearAllOutputs(ran)[0].outputs).toEqual([]);
    expect(clearAllOutputs(ran)[0].status).toBe("idle");
  });

  it("marks a cell running and clears its previous outputs", () => {
    const ran = applyRunResult(cellsOf("a"), "c0", {
      status: "ok",
      outputs: [{ type: "text", text: "1" }],
    });
    const running = markRunning(ran, "c0");
    expect(running[0].status).toBe("running");
    expect(running[0].outputs).toEqual([]);
  });
});

describe("run results", () => {
  it("marks any status other than ok as an error, never as success", () => {
    const cells = cellsOf("a");
    for (const status of [
      "timeout",
      "interrupted",
      "crashed",
      "error",
      "running",
      undefined,
    ]) {
      const out = applyRunResult(cells, "c0", { status });
      expect(out[0].status).toBe("error");
    }
  });

  it("records the interpreter version, run time and reset note", () => {
    const out = applyRunResult(cellsOf("a"), "c0", {
      status: "ok",
      outputs: [],
      execution_count: 4,
      duration_ms: 12.5,
      python: "3.13.15",
      reset_note: null,
    });
    expect(out[0]).toMatchObject({
      status: "ok",
      executionCount: 4,
      durationMs: 12.5,
      python: "3.13.15",
      resetNote: null,
    });
  });
});

describe("nbformat 4 round trip", () => {
  it("writes standard cells and reads them back with ids and outputs", () => {
    const ran = applyRunResult(
      [
        { ...createCell("markdown", "# Title\nline two"), id: "11111111-aaaa" },
        { ...createCell("code", "x = 1\nx"), id: "22222222-bbbb" },
      ],
      "22222222-bbbb",
      {
        status: "ok",
        execution_count: 2,
        duration_ms: 1,
        outputs: [
          { type: "stdout", text: "hi\n" },
          { type: "text", text: "1" },
          { type: "html", html: "<table></table>", text: "DataFrame" },
          { type: "png", data: "iVBORw0KGgo=" },
        ],
      },
    );
    const doc = notebookToIpynb(ran, { showme: { app: "BQUANT" } });
    expect(doc.nbformat).toBe(4);
    expect(doc.nbformat_minor).toBe(5);
    expect(doc.metadata.showme).toEqual({ app: "BQUANT" });
    expect(doc.cells[0].source).toEqual(["# Title\n", "line two"]);
    expect(doc.cells[1].id).toBe("22222222-bbbb");
    expect(doc.cells[1].outputs?.map((o) => o.output_type)).toEqual([
      "stream",
      "execute_result",
      "execute_result",
      "display_data",
    ]);

    const back = ipynbToCells(JSON.parse(JSON.stringify(doc)));
    expect(back.cells.map((c) => c.id)).toEqual(["11111111-aaaa", "22222222-bbbb"]);
    expect(back.cells[0].source).toBe("# Title\nline two");
    expect(back.cells[1].outputs.map((o) => o.type)).toEqual([
      "stdout",
      "text",
      "html",
      "png",
    ]);
    expect(back.cells[1].outputs[3]).toEqual({ type: "png", data: "iVBORw0KGgo=" });
    expect(back.cells[1].status).toBe("ok");
  });

  it("maps error outputs and strips terminal colour codes from tracebacks", () => {
    const parsed = ipynbToCells({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        {
          cell_type: "code",
          id: "e1",
          metadata: {},
          source: "1/0",
          execution_count: 1,
          outputs: [
            {
              output_type: "error",
              ename: "ZeroDivisionError",
              evalue: "division by zero",
              traceback: ["\u001b[0;31mZeroDivisionError\u001b[0m: division by zero"],
            },
          ],
        },
      ],
    });
    expect(parsed.cells[0].status).toBe("error");
    expect(parsed.cells[0].outputs[0]).toEqual({
      type: "error",
      ename: "ZeroDivisionError",
      evalue: "division by zero",
      traceback: "ZeroDivisionError: division by zero",
    });
  });

  it("replaces missing or duplicate cell ids with fresh ones", () => {
    const parsed = ipynbToCells({
      nbformat: 4,
      nbformat_minor: 4,
      metadata: {},
      cells: [
        { cell_type: "code", metadata: {}, source: [], outputs: [] },
        { cell_type: "markdown", id: "same", metadata: {}, source: "a" },
        { cell_type: "markdown", id: "same", metadata: {}, source: "b" },
        { cell_type: "code", id: "bad id!", metadata: {}, source: "" },
      ],
    });
    const ids = parsed.cells.map((c) => c.id);
    expect(new Set(ids).size).toBe(4);
    expect(ids[1]).toBe("same");
    expect(ids[2]).not.toBe("same");
    expect(ids[3]).not.toBe("bad id!");
  });

  it("never loads a raw cell as an executable code cell", () => {
    const parsed = ipynbToCells({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        { cell_type: "raw", id: "raw-1", metadata: {}, source: "print('x')" },
        { cell_type: "code", id: "code-1", metadata: {}, source: "1 + 1", outputs: [] },
      ],
    });
    expect(parsed.cells[0].type).toBe("markdown");
    expect(parsed.cells[0].status).toBe("idle");
    expect(parsed.cells[0].id).toBe("raw-1");
    expect(parsed.cells[1].type).toBe("code");
  });

  it("rejects files that are not nbformat 4 notebooks", () => {
    expect(() => ipynbToCells(null)).toThrow(/not a notebook/);
    expect(() => ipynbToCells({ nbformat: 3, cells: [] })).toThrow(/nbformat 4/);
    expect(() => ipynbToCells({ nbformat: 4, cells: "nope" })).toThrow(/nbformat 4/);
  });
});

describe("safe Markdown", () => {
  it("escapes raw HTML instead of rendering it", () => {
    const html = renderMarkdown("<script>alert(1)</script> and <img src=x onerror=1>");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
  });

  it("renders headings, bullets, bold, inline code and fenced code", () => {
    const html = renderMarkdown(
      "# Title\n\nSome **bold** and `x`.\n\n- one\n- two\n\n```\nprint(1) < 2\n```\n",
    );
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>x</code>");
    expect(html).toContain("<ul><li>one</li><li>two</li></ul>");
    expect(html).toContain("<pre><code>print(1) &lt; 2</code></pre>");
  });

  it("escapes every special character", () => {
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
  });
});

describe("per-viewer source persistence", () => {
  it("restores sources and drops outputs", () => {
    const cells = applyRunResult(cellsOf("x = 1", "# note"), "c0", {
      status: "ok",
      outputs: [{ type: "text", text: "1" }],
    });
    const restored = restoreSources(serializeSources(cells));
    expect(restored?.map((c) => [c.type, c.source])).toEqual([
      ["code", "x = 1"],
      ["markdown", "# note"],
    ]);
    expect(restored?.every((c) => c.outputs.length === 0)).toBe(true);
  });

  it("ignores stored values that are not ours", () => {
    expect(restoreSources(null)).toBeNull();
    expect(restoreSources("not json")).toBeNull();
    expect(restoreSources(JSON.stringify({ version: 2, cells: [] }))).toBeNull();
    expect(
      restoreSources(
        JSON.stringify({ version: 1, cells: [{ type: "image", source: "" }] }),
      ),
    ).toBeNull();
    expect(restoreSources(JSON.stringify({ version: 1, cells: [] }))).toBeNull();
  });
});

describe("time limits", () => {
  it("labels seconds and minutes", () => {
    expect(timeLimitLabel(60)).toBe("1 min");
    expect(timeLimitLabel(1800)).toBe("30 min");
    expect(timeLimitLabel(45)).toBe("45 s");
  });
});

describe("cell titles and reorder", () => {
  it("renames a cell, trims the title and clears it when blank", () => {
    const cells = cellsOf("x = 1", "# note");
    const named = renameCell(cells, "c0", "  Load data  ");
    expect(named[0].title).toBe("Load data");
    expect(named[1].title).toBeNull();
    expect(renameCell(named, "c0", "   ")[0].title).toBeNull();
    expect(renameCell(cells, "missing", "x")).toBe(cells);
  });

  it("caps very long titles instead of rejecting them", () => {
    expect(normalizeCellTitle("y".repeat(CELL_TITLE_MAX + 40))).toHaveLength(CELL_TITLE_MAX);
    expect(normalizeCellTitle(null)).toBeNull();
  });

  it("moves a cell to a target index and clamps out-of-range targets", () => {
    const cells = cellsOf("a", "b", "c", "d");
    expect(reorderCell(cells, "c0", 2).map((c) => c.id)).toEqual(["c1", "c2", "c0", "c3"]);
    expect(reorderCell(cells, "c3", 0).map((c) => c.id)).toEqual(["c3", "c0", "c1", "c2"]);
    expect(reorderCell(cells, "c1", 99).map((c) => c.id)).toEqual(["c0", "c2", "c3", "c1"]);
    expect(reorderCell(cells, "c1", 1)).toBe(cells);
    expect(reorderCell(cells, "nope", 0)).toBe(cells);
    expect(reorderCell(cells, "c0", Number.NaN)).toBe(cells);
  });

  it("duplicates a cell with its title", () => {
    const named = renameCell(cellsOf("a"), "c0", "Setup");
    const dup = duplicateCell(named, "c0");
    expect(dup).toHaveLength(2);
    expect(dup[1].title).toBe("Setup");
  });
});

describe("cell titles survive ipynb and persistence", () => {
  it("writes the title under the showme metadata namespace and reads it back", () => {
    const cells = renameCell(cellsOf("x = 1", "# note"), "c0", "Load data");
    const doc = notebookToIpynb(cells);
    expect(doc.cells[0].metadata).toEqual({ showme: { title: "Load data" } });
    expect(doc.cells[1].metadata).toEqual({});
    const back = ipynbToCells(JSON.parse(JSON.stringify(doc)));
    expect(back.cells[0].title).toBe("Load data");
    expect(back.cells[1].title).toBeNull();
  });

  it("keeps a title through the saved .ipynb text", () => {
    const cells = renameCell(cellsOf("x = 1"), "c0", "Quick check");
    const parsed = parseNotebookText(notebookDocumentText(cells, "2026-11-29T09:00:00.000Z"));
    expect(parsed.cells[0].title).toBe("Quick check");
    expect(parsed.metadata.showme).toEqual({ app: "BQUANT", saved_at: "2026-11-29T09:00:00.000Z" });
  });

  it("persists titles per viewer and restores them", () => {
    const restored = restoreSources(serializeSources(renameCell(cellsOf("x"), "c0", "Named")));
    expect(restored?.[0].title).toBe("Named");
  });

  it("gives a readable reason for text that is not JSON", () => {
    expect(() => parseNotebookText("{not json")).toThrow(/not valid JSON/);
    expect(() => parseNotebookText("[1,2]")).toThrow(/nbformat 4/);
  });
});
