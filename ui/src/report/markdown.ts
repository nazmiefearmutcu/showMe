/**
 * A small, safe Markdown subset for report text blocks.
 *
 * Supported: paragraphs, `#`/`##`/`###` headings, `-`/`*` bullets, `1.` numbered
 * items, and inline **bold**, *italic*, `code` and [label](https://...) links.
 * Nothing else is interpreted. Raw HTML is shown as text, and only http(s) links
 * become anchors, so a pasted `javascript:` link stays plain text.
 *
 * The same parse feeds on-screen rendering (React nodes, no innerHTML) and the
 * self-contained HTML export (escaped strings), so both show identical content.
 */

export type Span =
  | { kind: "text"; text: string }
  | { kind: "strong"; text: string }
  | { kind: "em"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; text: string; href: string };

export type MdBlock =
  | { kind: "p"; spans: Span[] }
  | { kind: "h"; level: 1 | 2 | 3; spans: Span[] }
  | { kind: "ul"; items: Span[][] }
  | { kind: "ol"; items: Span[][] };

const INLINE =
  /\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;

export function parseInline(text: string): Span[] {
  const spans: Span[] = [];
  let last = 0;
  INLINE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE.exec(text)) !== null) {
    if (match.index > last)
      spans.push({ kind: "text", text: text.slice(last, match.index) });
    if (match[1] !== undefined) spans.push({ kind: "strong", text: match[1] });
    else if (match[2] !== undefined) spans.push({ kind: "em", text: match[2] });
    else if (match[3] !== undefined) spans.push({ kind: "code", text: match[3] });
    else if (match[4] !== undefined && match[5] !== undefined) {
      spans.push({ kind: "link", text: match[4], href: safeHref(match[5]) });
    }
    last = match.index + match[0].length;
  }
  if (last < text.length) spans.push({ kind: "text", text: text.slice(last) });
  return spans.length ? spans : [{ kind: "text", text: "" }];
}

/** Accepts only absolute http(s) URLs without whitespace or quotes. Returns "" otherwise. */
export function safeHref(value: string): string {
  return /^https?:\/\/[^\s"'<>]+$/i.test(value) ? value : "";
}

export function parseMarkdown(source: string): MdBlock[] {
  const blocks: MdBlock[] = [];
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  let paragraph: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;

  const flushParagraph = () => {
    if (paragraph.length) {
      blocks.push({ kind: "p", spans: parseInline(paragraph.join(" ")) });
      paragraph = [];
    }
  };
  const flushList = () => {
    if (list) {
      const items = list.items.map((item) => parseInline(item));
      blocks.push(list.ordered ? { kind: "ol", items } : { kind: "ul", items });
      list = null;
    }
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line.trim() === "") {
      flushParagraph();
      flushList();
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      blocks.push({
        kind: "h",
        level: heading[1].length as 1 | 2 | 3,
        spans: parseInline(heading[2]),
      });
      continue;
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      flushParagraph();
      const ordered = Boolean(numbered);
      const text = (bullet ?? numbered)?.[1] ?? "";
      if (list && list.ordered !== ordered) flushList();
      if (!list) list = { ordered, items: [] };
      list.items.push(text);
      continue;
    }
    flushList();
    paragraph.push(line.trim());
  }
  flushParagraph();
  flushList();
  return blocks;
}

export function spansToPlain(spans: Span[]): string {
  return spans.map((s) => s.text).join("");
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}

function spanToHtml(span: Span): string {
  const text = escapeHtml(span.text);
  switch (span.kind) {
    case "text":
      return text;
    case "strong":
      return `<strong>${text}</strong>`;
    case "em":
      return `<em>${text}</em>`;
    case "code":
      return `<code>${text}</code>`;
    case "link":
      return span.href
        ? `<a href="${escapeHtml(span.href)}" rel="noopener noreferrer">${text}</a>`
        : text;
  }
}

/** Escaped HTML for the export. Every character of user text passes through escapeHtml. */
export function markdownToHtml(source: string): string {
  return parseMarkdown(source)
    .map((block) => {
      switch (block.kind) {
        case "p":
          return `<p>${block.spans.map(spanToHtml).join("")}</p>`;
        case "h":
          return `<h${block.level}>${block.spans.map(spanToHtml).join("")}</h${block.level}>`;
        case "ul":
          return `<ul>${block.items.map((it) => `<li>${it.map(spanToHtml).join("")}</li>`).join("")}</ul>`;
        case "ol":
          return `<ol>${block.items.map((it) => `<li>${it.map(spanToHtml).join("")}</li>`).join("")}</ol>`;
      }
    })
    .join("\n");
}
