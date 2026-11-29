/**
 * Safe Markdown subset for NOTE previews and DOCS topics.
 *
 * Renders to React elements only, never to HTML strings, so note text can never
 * inject markup. Supported: ATX headings (# to ###), paragraphs, unordered and
 * ordered lists, blockquotes, fenced code, horizontal rules, `code`, **bold**,
 * *italic*, and [text](http or https link). `$TICKER` tokens become chips that
 * call `onTicker`. Anything else stays plain text.
 */
import { Fragment, type ReactNode } from "react";

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "paragraph"; text: string }
  | { type: "ul"; items: string[] }
  | { type: "ol"; items: string[] }
  | { type: "quote"; text: string }
  | { type: "code"; text: string }
  | { type: "hr" };

const UL_RE = /^\s*[-*+]\s+(.*)$/;
const OL_RE = /^\s*\d+[.)]\s+(.*)$/;
const HEADING_RE = /^(#{1,3})\s+(.*)$/;
const HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;

export function parseMarkdownBlocks(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      i += 1;
      continue;
    }
    if (line.trimStart().startsWith("```")) {
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trimStart().startsWith("```")) {
        code.push(lines[i] ?? "");
        i += 1;
      }
      i += 1;
      blocks.push({ type: "code", text: code.join("\n") });
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1]!.length as 1 | 2 | 3;
      blocks.push({ type: "heading", level, text: heading[2]!.trim() });
      i += 1;
      continue;
    }
    if (HR_RE.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }
    if (UL_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length && UL_RE.test(lines[i] ?? "")) {
        items.push(UL_RE.exec(lines[i] ?? "")![1]!);
        i += 1;
      }
      blocks.push({ type: "ul", items });
      continue;
    }
    if (OL_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length && OL_RE.test(lines[i] ?? "")) {
        items.push(OL_RE.exec(lines[i] ?? "")![1]!);
        i += 1;
      }
      blocks.push({ type: "ol", items });
      continue;
    }
    if (QUOTE_RE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && QUOTE_RE.test(lines[i] ?? "")) {
        quoted.push(QUOTE_RE.exec(lines[i] ?? "")![1]!);
        i += 1;
      }
      blocks.push({ type: "quote", text: quoted.join(" ") });
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() !== "" &&
      !(lines[i] ?? "").trimStart().startsWith("```") &&
      !HEADING_RE.test(lines[i] ?? "") &&
      !HR_RE.test(lines[i] ?? "") &&
      !UL_RE.test(lines[i] ?? "") &&
      !OL_RE.test(lines[i] ?? "") &&
      !QUOTE_RE.test(lines[i] ?? "")
    ) {
      para.push(lines[i] ?? "");
      i += 1;
    }
    blocks.push({ type: "paragraph", text: para.join(" ") });
  }
  return blocks;
}

const INLINE_RE =
  /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(?<![A-Za-z0-9_])\$([A-Za-z][A-Za-z0-9]{0,9}(?:[.-][A-Za-z0-9]{1,4})?)(?![A-Za-z0-9])/g;

export interface MarkdownInlineOptions {
  onTicker?: (symbol: string) => void;
}

/** Inline spans for one line of text. Exported for tests. */
export function renderInline(
  text: string,
  options: MarkdownInlineOptions = {},
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(INLINE_RE)) {
    const start = match.index ?? 0;
    if (start > last) nodes.push(text.slice(last, start));
    const k = `m${key++}`;
    if (match[1] !== undefined) {
      nodes.push(
        <code key={k} className="nf-md__code">
          {match[1]}
        </code>,
      );
    } else if (match[2] !== undefined) {
      nodes.push(<strong key={k}>{match[2]}</strong>);
    } else if (match[3] !== undefined) {
      nodes.push(<em key={k}>{match[3]}</em>);
    } else if (match[4] !== undefined && match[5] !== undefined) {
      nodes.push(
        <a
          key={k}
          href={match[5]}
          target="_blank"
          rel="noopener noreferrer"
          className="nf-md__link"
        >
          {match[4]}
        </a>,
      );
    } else if (match[6] !== undefined) {
      const symbol = match[6].toUpperCase();
      const onTicker = options.onTicker;
      nodes.push(
        onTicker ? (
          <button
            key={k}
            type="button"
            className="nf-md__ticker"
            onClick={() => onTicker(symbol)}
            aria-label={`Open ${symbol}`}
          >
            ${symbol}
          </button>
        ) : (
          <span key={k} className="nf-md__ticker nf-md__ticker--static">
            ${symbol}
          </span>
        ),
      );
    }
    last = start + match[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

export interface MarkdownProps extends MarkdownInlineOptions {
  source: string;
  className?: string;
}

export function Markdown({ source, onTicker, className }: MarkdownProps) {
  const blocks = parseMarkdownBlocks(source);
  const opts = { onTicker };
  return (
    <div className={`nf-md${className ? ` ${className}` : ""}`}>
      {blocks.map((block, index) => {
        const key = `b${index}`;
        switch (block.type) {
          case "heading": {
            const Tag = block.level === 1 ? "h3" : block.level === 2 ? "h4" : "h5";
            return (
              <Tag key={key} className="nf-md__h">
                {renderInline(block.text, opts)}
              </Tag>
            );
          }
          case "paragraph":
            return <p key={key}>{renderInline(block.text, opts)}</p>;
          case "ul":
            return (
              <ul key={key}>
                {block.items.map((item, n) => (
                  <li key={n}>{renderInline(item, opts)}</li>
                ))}
              </ul>
            );
          case "ol":
            return (
              <ol key={key}>
                {block.items.map((item, n) => (
                  <li key={n}>{renderInline(item, opts)}</li>
                ))}
              </ol>
            );
          case "quote":
            return <blockquote key={key}>{renderInline(block.text, opts)}</blockquote>;
          case "code":
            return (
              <pre key={key} className="nf-md__pre">
                <code>{block.text}</code>
              </pre>
            );
          case "hr":
            return <hr key={key} />;
          default:
            return <Fragment key={key} />;
        }
      })}
    </div>
  );
}
