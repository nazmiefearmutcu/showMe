import { describe, expect, it } from "vitest";
import {
  BLOCK_CATALOG,
  BLOCK_TYPES,
  MAX_BLOCKS,
  boundCodes,
  headingsOf,
  cleanTitle,
  clampText,
  createDocument,
  duplicateBlock,
  insertBlock,
  makeBlock,
  moveBlock,
  parseDocument,
  removeBlock,
  safeImageSrc,
  sanitizeBlock,
  sequentialIds,
  setTheme,
  setTitle,
  updateBlock,
  documentFingerprint,
  type Block,
} from "./model";

const ids = () => sequentialIds("b");

describe("document creation and block factory", () => {
  it("creates a titled, empty paper document", () => {
    const doc = createDocument("  Macro note  ");
    expect(doc).toEqual({ schema: 1, title: "Macro note", theme: "paper", blocks: [] });
  });

  it("falls back to a default title when the title is blank", () => {
    expect(createDocument("   ").title).toBe("Untitled report");
    expect(cleanTitle("")).toBe("Untitled report");
  });

  it("makes a block of every catalogued type with a unique id", () => {
    const next = ids();
    const made = BLOCK_TYPES.map((t) => makeBlock(t, next));
    expect(made.map((b) => b.type)).toEqual([...BLOCK_TYPES]);
    expect(new Set(made.map((b) => b.id)).size).toBe(BLOCK_TYPES.length);
  });

  it("the catalogue covers every block type with a label and group", () => {
    expect(BLOCK_CATALOG.map((b) => b.type).sort()).toEqual([...BLOCK_TYPES].sort());
    for (const item of BLOCK_CATALOG) {
      expect(item.label.length).toBeGreaterThan(0);
      expect(["Text", "Data", "Live market", "Layout"]).toContain(item.group);
    }
  });

  it("makes market and data blocks unbound by default, never with a placeholder number", () => {
    const next = ids();
    const market = makeBlock("market", next);
    expect(market).toMatchObject({ type: "market", symbol: "" });
    const table = makeBlock("table", next);
    expect(table).toMatchObject({ type: "table", code: "", symbol: "" });
  });
});

describe("document edits return new documents", () => {
  it("inserts at an index and at the end", () => {
    const next = ids();
    let doc = createDocument("t");
    const a = makeBlock("divider", next);
    const b = makeBlock("pagebreak", next);
    doc = insertBlock(doc, a);
    doc = insertBlock(doc, b, 0);
    expect(doc.blocks.map((x) => x.id)).toEqual([b.id, a.id]);
  });

  it("removes a block and leaves the document alone when the id is unknown", () => {
    const next = ids();
    const doc = insertBlock(createDocument("t"), makeBlock("divider", next));
    expect(removeBlock(doc, "nope")).toBe(doc);
    expect(removeBlock(doc, doc.blocks[0].id).blocks).toEqual([]);
  });

  it("duplicates a block right after the original with a new id", () => {
    const next = ids();
    const original = makeBlock("list", next);
    const doc = insertBlock(createDocument("t"), original);
    const copy = duplicateBlock(doc, original.id, next);
    expect(copy.blocks).toHaveLength(2);
    expect(copy.blocks[1].id).not.toBe(original.id);
    expect(copy.blocks[1]).toMatchObject({
      type: "list",
      items: ["First point", "Second point"],
    });
  });

  it("moves a block up and down and ignores the edges", () => {
    const next = ids();
    let doc = createDocument("t");
    const blocks = [
      makeBlock("divider", next),
      makeBlock("pagebreak", next),
      makeBlock("divider", next),
    ];
    for (const b of blocks) doc = insertBlock(doc, b);
    const [first, second, third] = blocks.map((b) => b.id);
    expect(moveBlock(doc, second, -1).blocks.map((b) => b.id)).toEqual([
      second,
      first,
      third,
    ]);
    expect(moveBlock(doc, second, 1).blocks.map((b) => b.id)).toEqual([
      first,
      third,
      second,
    ]);
    expect(moveBlock(doc, first, -1)).toBe(doc);
    expect(moveBlock(doc, third, 1)).toBe(doc);
  });

  it("refuses to grow past the block limit", () => {
    const next = ids();
    let doc = createDocument("t");
    for (let i = 0; i < MAX_BLOCKS; i++) doc = insertBlock(doc, makeBlock("divider", next));
    expect(doc.blocks).toHaveLength(MAX_BLOCKS);
    expect(insertBlock(doc, makeBlock("divider", next))).toBe(doc);
  });

  it("sets the title and theme, and rejects an unknown theme", () => {
    const doc = createDocument("a");
    expect(setTitle(doc, "Quarterly").title).toBe("Quarterly");
    expect(setTheme(doc, "slate").theme).toBe("slate");
    expect(setTheme(doc, "neon" as never)).toBe(doc);
  });

  it("changes a fingerprint when the content changes and not otherwise", () => {
    const doc = createDocument("a");
    expect(documentFingerprint(doc)).toBe(documentFingerprint(createDocument("a")));
    expect(documentFingerprint(setTitle(doc, "b"))).not.toBe(documentFingerprint(doc));
  });
});

describe("updateBlock keeps the id and type and sanitises the result", () => {
  it("applies a text edit without trimming a typed space", () => {
    const next = ids();
    const block = makeBlock("text", next);
    const doc = insertBlock(createDocument("t"), block);
    const edited = updateBlock(doc, block.id, { markdown: "hello " });
    expect(edited.blocks[0]).toMatchObject({
      id: block.id,
      type: "text",
      markdown: "hello ",
    });
  });

  it("cannot change the id or the type", () => {
    const next = ids();
    const block = makeBlock("divider", next);
    const doc = insertBlock(createDocument("t"), block);
    const edited = updateBlock(doc, block.id, { id: "other", type: "pagebreak" });
    expect(edited.blocks[0]).toMatchObject({ id: block.id, type: "divider" });
  });

  it("uppercases function codes and strips characters a code cannot hold", () => {
    const next = ids();
    const block = makeBlock("table", next);
    const doc = insertBlock(createDocument("t"), block);
    const edited = updateBlock(doc, block.id, { code: "des;drop", symbol: "aapl" });
    expect(edited.blocks[0]).toMatchObject({ code: "DESDROP", symbol: "AAPL" });
  });

  it("clamps numeric fields and heading levels", () => {
    const next = ids();
    const table = makeBlock("table", next);
    let doc = insertBlock(createDocument("t"), table);
    doc = updateBlock(doc, table.id, { maxRows: 9999 });
    expect(doc.blocks[0]).toMatchObject({ maxRows: 200 });
    doc = updateBlock(doc, table.id, { maxRows: "abc" });
    expect(doc.blocks[0]).toMatchObject({ maxRows: 25 });
    const heading = makeBlock("heading", next);
    doc = insertBlock(doc, heading);
    doc = updateBlock(doc, heading.id, { level: 7 });
    expect(doc.blocks[1]).toMatchObject({ level: 2 });
  });
});

describe("parseDocument accepts only well-formed reports", () => {
  it("round-trips a document it produced", () => {
    const next = ids();
    const doc = insertBlock(
      setTitle(createDocument("a"), "Round trip"),
      makeBlock("callout", next),
    );
    const parsed = parseDocument(JSON.stringify(doc));
    expect(parsed.ok).toBe(true);
    expect(parsed.dropped).toBe(0);
    expect(parsed.doc?.title).toBe("Round trip");
    expect(parsed.doc?.blocks[0]).toMatchObject({ type: "callout", tone: "info" });
  });

  it("refuses text that is not JSON, a non-object, or a document without blocks", () => {
    expect(parseDocument("{not json").ok).toBe(false);
    expect(parseDocument([1, 2]).ok).toBe(false);
    expect(parseDocument({ title: "x" }).reason).toMatch(/blocks/);
  });

  it("refuses an unknown schema version rather than guessing", () => {
    expect(parseDocument({ schema: 9, blocks: [] }).reason).toMatch(/schema 9/);
  });

  it("drops unknown or malformed blocks and counts them", () => {
    const parsed = parseDocument({
      title: "x",
      blocks: [
        { type: "divider" },
        { type: "script", text: "alert(1)" },
        null,
        "heading",
        { type: "heading", level: 1, text: "ok" },
      ],
    });
    expect(parsed.ok).toBe(true);
    expect(parsed.dropped).toBe(3);
    expect(parsed.doc?.blocks.map((b) => b.type)).toEqual(["divider", "heading"]);
  });

  it("falls back to the paper theme for an unknown theme", () => {
    expect(parseDocument({ theme: "neon", blocks: [] }).doc?.theme).toBe("paper");
  });

  it("drops a block list beyond the limit and reports how many were left out", () => {
    const blocks = Array.from({ length: MAX_BLOCKS + 3 }, () => ({ type: "divider" }));
    const parsed = parseDocument({ blocks });
    expect(parsed.doc?.blocks).toHaveLength(MAX_BLOCKS);
    expect(parsed.dropped).toBe(3);
  });

  it("gives a fresh id to a block whose id is unsafe", () => {
    const parsed = parseDocument({ blocks: [{ id: "../evil", type: "divider" }] });
    expect(parsed.doc?.blocks[0].id).not.toBe("../evil");
    expect(parsed.doc?.blocks[0].id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  });
});

describe("image sources", () => {
  it("accepts https addresses and inline raster image data", () => {
    expect(safeImageSrc("https://example.com/chart.png")).toBe(
      "https://example.com/chart.png",
    );
    expect(safeImageSrc("data:image/png;base64,iVBORw0KGgo=")).toBe(
      "data:image/png;base64,iVBORw0KGgo=",
    );
  });

  it("refuses http, javascript, svg and quoted or spaced URLs", () => {
    expect(safeImageSrc("http://example.com/a.png")).toBe("");
    expect(safeImageSrc("javascript:alert(1)")).toBe("");
    expect(safeImageSrc("data:image/svg+xml;base64,PHN2Zz4=")).toBe("");
    expect(safeImageSrc('https://example.com/a.png" onerror="x')).toBe("");
    expect(safeImageSrc(42)).toBe("");
  });

  it("sanitises an image block whose source is refused to an empty source", () => {
    const block = sanitizeBlock({ type: "image", src: "javascript:alert(1)", alt: "x" });
    expect(block).toMatchObject({ type: "image", src: "", alt: "x" });
  });
});

describe("text helpers", () => {
  it("normalises line endings and caps length without trimming", () => {
    expect(clampText("a\r\nb  ", 100)).toBe("a\nb  ");
    expect(clampText("abcdef", 3)).toBe("abc");
  });
});

describe("boundCodes lists what the document reads", () => {
  it("collects data codes in order of first use, once each", () => {
    const next = ids();
    let doc = createDocument("t");
    const bind = (type: "table" | "chart", code: string): Block =>
      ({
        ...makeBlock(type, next),
        code,
      }) as Block;
    doc = insertBlock(doc, bind("table", "DES"));
    doc = insertBlock(doc, bind("chart", "DES"));
    doc = insertBlock(doc, bind("table", "ECO"));
    doc = insertBlock(doc, makeBlock("market", next));
    doc = insertBlock(doc, makeBlock("fundamental", next));
    expect(boundCodes(doc)).toEqual(["DES", "ECO", "QUOTE", "FA"]);
  });

  it("reads DES instead of FA for a fundamental block that names DES", () => {
    const next = ids();
    let doc = createDocument("t");
    doc = insertBlock(doc, { ...makeBlock("fundamental", next), source: "DES" } as Block);
    doc = insertBlock(doc, { ...makeBlock("fundamental", next), source: "DES" } as Block);
    expect(boundCodes(doc)).toEqual(["DES"]);
  });

  it("is empty for a report with no data blocks", () => {
    expect(boundCodes(createDocument("t"))).toEqual([]);
  });
});

describe("contents block", () => {
  it("is a catalogued layout block whose title defaults to Contents", () => {
    expect(BLOCK_CATALOG.find((b) => b.type === "toc")).toMatchObject({
      group: "Layout",
      label: "Contents",
    });
    expect(makeBlock("toc", sequentialIds("c"))).toMatchObject({
      type: "toc",
      title: "Contents",
    });
    expect(sanitizeBlock({ type: "toc", title: "" })).toMatchObject({
      type: "toc",
      title: "Contents",
    });
  });

  it("lists the document's headings in order and skips empty ones", () => {
    const next = sequentialIds("h");
    let doc = createDocument("t");
    doc = insertBlock(doc, {
      ...makeBlock("heading", next),
      level: 1,
      text: "Summary",
    } as Block);
    doc = insertBlock(doc, {
      ...makeBlock("heading", next),
      level: 2,
      text: "  ",
    } as Block);
    doc = insertBlock(doc, {
      ...makeBlock("heading", next),
      level: 3,
      text: "Detail",
    } as Block);
    doc = insertBlock(doc, makeBlock("text", next));
    expect(headingsOf(doc)).toEqual([
      { level: 1, text: "Summary" },
      { level: 3, text: "Detail" },
    ]);
  });
});

describe("a fundamental block names its source", () => {
  const nextId = sequentialIds("f");

  it("keeps DES when the file says DES, and falls back to FA for anything else", () => {
    const des = sanitizeBlock(
      { type: "fundamental", symbol: "AAPL", field: "priceToBook", label: "P/B", source: "DES" },
      nextId,
    );
    expect(des).toMatchObject({ type: "fundamental", source: "DES", field: "priceToBook" });
    const other = sanitizeBlock(
      { type: "fundamental", symbol: "AAPL", field: "current_ratio", source: "XYZ" },
      nextId,
    );
    expect(other).toMatchObject({ type: "fundamental", source: "FA" });
    const old = sanitizeBlock({ type: "fundamental", symbol: "AAPL", field: "pb" }, nextId);
    expect(old).toMatchObject({ type: "fundamental", source: "FA" });
  });

  it("defaults a new fundamental block to FA", () => {
    expect(makeBlock("fundamental", nextId)).toMatchObject({ source: "FA" });
  });
});
