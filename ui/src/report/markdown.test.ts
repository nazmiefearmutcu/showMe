import { describe, expect, it } from "vitest";
import {
  escapeHtml,
  markdownToHtml,
  parseInline,
  parseMarkdown,
  safeHref,
  spansToPlain,
} from "./markdown";

describe("inline markdown", () => {
  it("parses bold, italic, code and https links", () => {
    expect(parseInline("a **b** *c* `d` [e](https://example.com)")).toEqual([
      { kind: "text", text: "a " },
      { kind: "strong", text: "b" },
      { kind: "text", text: " " },
      { kind: "em", text: "c" },
      { kind: "text", text: " " },
      { kind: "code", text: "d" },
      { kind: "text", text: " " },
      { kind: "link", text: "e", href: "https://example.com" },
    ]);
  });

  it("keeps a javascript link as plain text with no href", () => {
    const spans = parseInline("[click](javascript:alert(1))");
    expect(spans.some((s) => s.kind === "link")).toBe(false);
    expect(spansToPlain(spans)).toContain("javascript:alert(1)");
  });

  it("accepts only absolute http and https addresses", () => {
    expect(safeHref("https://a.example/x?y=1")).toBe("https://a.example/x?y=1");
    expect(safeHref("http://a.example")).toBe("http://a.example");
    expect(safeHref("data:text/html,hi")).toBe("");
    expect(safeHref('https://a.example/" onmouseover="x')).toBe("");
  });

  it("returns one empty text span for an empty string", () => {
    expect(parseInline("")).toEqual([{ kind: "text", text: "" }]);
  });
});

describe("block markdown", () => {
  it("separates paragraphs on blank lines and joins wrapped lines", () => {
    const blocks = parseMarkdown("first line\nsecond line\n\nnext paragraph");
    expect(blocks.map((b) => b.kind)).toEqual(["p", "p"]);
    expect(spansToPlain(blocks[0].kind === "p" ? blocks[0].spans : [])).toBe(
      "first line second line",
    );
  });

  it("reads headings at levels one to three", () => {
    const blocks = parseMarkdown("# One\n## Two\n### Three");
    expect(blocks).toEqual([
      { kind: "h", level: 1, spans: [{ kind: "text", text: "One" }] },
      { kind: "h", level: 2, spans: [{ kind: "text", text: "Two" }] },
      { kind: "h", level: 3, spans: [{ kind: "text", text: "Three" }] },
    ]);
  });

  it("reads bullet and numbered lists and switches kind between them", () => {
    const blocks = parseMarkdown("- a\n- b\n1. c\n2. d");
    expect(blocks.map((b) => b.kind)).toEqual(["ul", "ol"]);
    const ul = blocks[0];
    expect(ul.kind === "ul" ? ul.items.length : 0).toBe(2);
  });

  it("treats raw HTML as text, not markup", () => {
    const html = markdownToHtml("<script>alert(1)</script>");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });
});

describe("markdown to HTML export", () => {
  it("escapes every user character in text, link labels and hrefs", () => {
    const html = markdownToHtml(
      '**<img src=x onerror="1">** & [x"y](https://a.example/?q=1&r=2)',
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=&quot;1&quot;&gt;");
    expect(html).toContain("&amp;");
    expect(html).toContain('href="https://a.example/?q=1&amp;r=2"');
  });

  it("renders a safe link with noopener and an unsafe one as text", () => {
    expect(markdownToHtml("[ok](https://a.example)")).toContain(
      'rel="noopener noreferrer"',
    );
    expect(markdownToHtml("[bad](javascript:alert(1))")).not.toContain("<a ");
  });

  it("produces lists and headings as HTML elements", () => {
    const html = markdownToHtml("## Head\n\n- one\n- two");
    expect(html).toContain("<h2>Head</h2>");
    expect(html).toContain("<ul><li>one</li><li>two</li></ul>");
  });

  it("escapes HTML special characters in the escaper itself", () => {
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
  });
});
