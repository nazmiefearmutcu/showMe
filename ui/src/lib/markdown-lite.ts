/**
 * CommonMark subset for AI and briefing output. Parsing is pure: it yields a
 * block/inline tree that the Markdown component renders as React elements,
 * so no raw HTML from the source ever reaches the DOM (no
 * dangerouslySetInnerHTML). Supported:
 *   blocks  - ATX headings (# to ###), paragraphs, "-" or "*" bullets,
 *             "1." / "1)" ordered items, ">" quotes, fenced code, rules;
 *   inline  - **bold**, *italic*, `code`, [label](https://...) links.
 * Anything else stays literal text. Link targets must be http(s); other
 * schemes (javascript:, data:) are dropped to their plain label text.
 */

export type MdInline =
  | { kind: "text"; text: string }
  | { kind: "strong"; children: MdInline[] }
  | { kind: "em"; children: MdInline[] }
  | { kind: "code"; text: string }
  | { kind: "link"; href: string; children: MdInline[] };

export type MdBlock =
  | { kind: "heading"; level: 1 | 2 | 3; children: MdInline[] }
  | { kind: "paragraph"; children: MdInline[] }
  | { kind: "list"; ordered: boolean; items: MdInline[][] }
  | { kind: "quote"; children: MdInline[] }
  | { kind: "code"; text: string }
  | { kind: "rule" };

const SAFE_URL = /^https?:\/\/[^\s<>"]+$/i;

/** Index of the ")" closing the "(" at `open`, honouring nested parentheses; -1 if none. */
function matchingParen(source: string, open: number): number {
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "(") depth += 1;
    else if (source[i] === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Inline tokens: code spans first (they hide markers), then links, bold, italic. */
export function parseInline(source: string): MdInline[] {
  const out: MdInline[] = [];
  let i = 0;
  let buf = "";
  const flush = () => {
    if (buf) {
      out.push({ kind: "text", text: buf });
      buf = "";
    }
  };
  while (i < source.length) {
    const ch = source[i];
    if (ch === "`") {
      const end = source.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        out.push({ kind: "code", text: source.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    if (ch === "[") {
      const close = source.indexOf("]", i + 1);
      if (close > i && source[close + 1] === "(") {
        const paren = matchingParen(source, close + 1);
        if (paren > close) {
          const label = source.slice(i + 1, close);
          const href = source.slice(close + 2, paren).trim();
          flush();
          const children = parseInline(label);
          if (SAFE_URL.test(href)) out.push({ kind: "link", href, children });
          else out.push(...children);
          i = paren + 1;
          continue;
        }
      }
    }
    if (ch === "*" && source[i + 1] === "*") {
      const end = source.indexOf("**", i + 2);
      if (end > i + 2) {
        flush();
        out.push({ kind: "strong", children: parseInline(source.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }
    if (ch === "*" && i + 1 < source.length && source[i + 1] !== " ") {
      const end = source.indexOf("*", i + 1);
      if (end > i + 1 && source[end - 1] !== " ") {
        flush();
        out.push({ kind: "em", children: parseInline(source.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }
    buf += ch;
    i += 1;
  }
  flush();
  return out;
}

const BULLET = /^\s*[-*]\s+(.*)$/;
const ORDERED = /^\s*\d+[.)]\s+(.*)$/;
const HEADING = /^(#{1,3})\s+(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;

/** Block-level parse. Blank lines separate blocks. */
export function parseMarkdown(source: string): MdBlock[] {
  const lines = String(source ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  const blocks: MdBlock[] = [];
  let para: string[] = [];
  let i = 0;

  const flushPara = () => {
    if (para.length) {
      blocks.push({ kind: "paragraph", children: parseInline(para.join(" ")) });
      para = [];
    }
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith("```")) {
      flushPara();
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        code.push(lines[i]);
        i += 1;
      }
      i += 1; // closing fence, or end of input
      blocks.push({ kind: "code", text: code.join("\n") });
      continue;
    }

    if (!trimmed) {
      flushPara();
      i += 1;
      continue;
    }

    if (RULE.test(trimmed)) {
      flushPara();
      blocks.push({ kind: "rule" });
      i += 1;
      continue;
    }

    const heading = HEADING.exec(trimmed);
    if (heading) {
      flushPara();
      blocks.push({
        kind: "heading",
        level: heading[1].length as 1 | 2 | 3,
        children: parseInline(heading[2]),
      });
      i += 1;
      continue;
    }

    if (trimmed.startsWith(">")) {
      flushPara();
      const quoted: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoted.push(lines[i].trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ kind: "quote", children: parseInline(quoted.join(" ")) });
      continue;
    }

    const bullet = BULLET.exec(line);
    const ordered = ORDERED.exec(line);
    if (bullet || ordered) {
      flushPara();
      const isOrdered = !bullet;
      const matcher = isOrdered ? ORDERED : BULLET;
      const items: MdInline[][] = [];
      while (i < lines.length) {
        const m = matcher.exec(lines[i]);
        if (!m) break;
        items.push(parseInline(m[1]));
        i += 1;
      }
      blocks.push({ kind: "list", ordered: isOrdered, items });
      continue;
    }

    para.push(trimmed);
    i += 1;
  }
  flushPara();
  return blocks;
}
