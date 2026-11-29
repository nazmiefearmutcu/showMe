import { describe, expect, it } from "vitest";
import { parseInline, parseMarkdown } from "./markdown-lite";

describe("parseMarkdown blocks", () => {
  it("parses headings, paragraphs and rules", () => {
    const blocks = parseMarkdown("# Title\n\nFirst line\ncontinued.\n\n---");
    expect(blocks[0]).toEqual({
      kind: "heading",
      level: 1,
      children: [{ kind: "text", text: "Title" }],
    });
    expect(blocks[1]).toEqual({
      kind: "paragraph",
      children: [{ kind: "text", text: "First line continued." }],
    });
    expect(blocks[2]).toEqual({ kind: "rule" });
  });

  it("groups bullet and ordered list items", () => {
    const blocks = parseMarkdown("- one\n- two\n\n1. first\n2) second");
    expect(blocks[0]).toMatchObject({ kind: "list", ordered: false });
    expect((blocks[0] as { items: unknown[] }).items).toHaveLength(2);
    expect(blocks[1]).toMatchObject({ kind: "list", ordered: true });
    expect((blocks[1] as { items: unknown[] }).items).toHaveLength(2);
  });

  it("keeps fenced code verbatim, markers unparsed", () => {
    const blocks = parseMarkdown("```\n**not bold** <script>\n```");
    expect(blocks).toEqual([{ kind: "code", text: "**not bold** <script>" }]);
  });

  it("collects a blockquote", () => {
    const blocks = parseMarkdown("> quoted\n> more");
    expect(blocks[0]).toEqual({
      kind: "quote",
      children: [{ kind: "text", text: "quoted more" }],
    });
  });

  it("treats raw HTML as literal text", () => {
    const blocks = parseMarkdown("<img src=x onerror=alert(1)>");
    expect(blocks[0]).toEqual({
      kind: "paragraph",
      children: [{ kind: "text", text: "<img src=x onerror=alert(1)>" }],
    });
  });
});

describe("parseInline", () => {
  it("parses bold, italic and code", () => {
    expect(parseInline("a **b** *c* `d`")).toEqual([
      { kind: "text", text: "a " },
      { kind: "strong", children: [{ kind: "text", text: "b" }] },
      { kind: "text", text: " " },
      { kind: "em", children: [{ kind: "text", text: "c" }] },
      { kind: "text", text: " " },
      { kind: "code", text: "d" },
    ]);
  });

  it("links only http(s) targets", () => {
    expect(parseInline("[ok](https://example.com/a)")[0]).toEqual({
      kind: "link",
      href: "https://example.com/a",
      children: [{ kind: "text", text: "ok" }],
    });
    expect(parseInline("[bad](javascript:alert(1))")).toEqual([
      { kind: "text", text: "bad" },
    ]);
  });
});
