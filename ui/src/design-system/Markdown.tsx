import { Fragment, type CSSProperties, type ReactNode } from "react";
import { parseMarkdown, type MdBlock, type MdInline } from "@/lib/markdown-lite";

interface MarkdownProps {
  /** Markdown source from an AI answer or briefing. Raw HTML stays literal text. */
  source: string;
  /** Extra class on the wrapper (layout only; colours come from tokens here). */
  className?: string;
  "data-testid"?: string;
}

const wrap: CSSProperties = {
  color: "var(--text-primary)",
  fontSize: "var(--font-size-md, 14px)",
  lineHeight: 1.55,
  overflowWrap: "anywhere",
  minWidth: 0,
};

const headingStyle: Record<1 | 2 | 3, CSSProperties> = {
  1: { fontSize: "1.25em", fontWeight: 600, margin: "0.9em 0 0.4em" },
  2: { fontSize: "1.1em", fontWeight: 600, margin: "0.8em 0 0.35em" },
  3: {
    fontSize: "1em",
    fontWeight: 600,
    margin: "0.7em 0 0.3em",
    color: "var(--text-mute)",
  },
};

const paragraph: CSSProperties = { margin: "0 0 0.7em" };
const listStyle: CSSProperties = { margin: "0 0 0.7em", paddingLeft: "1.4em" };
const quoteStyle: CSSProperties = {
  margin: "0 0 0.7em",
  padding: "0.1em 0 0.1em 0.8em",
  borderLeft: "2px solid var(--border-strong)",
  color: "var(--text-mute)",
};
const codeBlock: CSSProperties = {
  margin: "0 0 0.7em",
  padding: "0.6em 0.8em",
  background: "var(--surface-2)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 6,
  fontFamily: "var(--font-mono, ui-monospace, monospace)",
  fontSize: "0.9em",
  whiteSpace: "pre-wrap",
  overflowX: "auto",
};
const inlineCode: CSSProperties = {
  padding: "0 0.3em",
  background: "var(--surface-2)",
  borderRadius: 4,
  fontFamily: "var(--font-mono, ui-monospace, monospace)",
  fontSize: "0.92em",
};
const ruleStyle: CSSProperties = {
  border: 0,
  borderTop: "1px solid var(--border-subtle)",
  margin: "0.9em 0",
};
const linkStyle: CSSProperties = { color: "var(--accent)", textDecoration: "underline" };

function renderInline(nodes: MdInline[], keyPrefix: string): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (node.kind) {
      case "text":
        return <Fragment key={key}>{node.text}</Fragment>;
      case "strong":
        return <strong key={key}>{renderInline(node.children, key)}</strong>;
      case "em":
        return <em key={key}>{renderInline(node.children, key)}</em>;
      case "code":
        return (
          <code key={key} style={inlineCode}>
            {node.text}
          </code>
        );
      case "link":
        return (
          <a
            key={key}
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
            style={linkStyle}
          >
            {renderInline(node.children, key)}
          </a>
        );
    }
  });
}

function renderBlock(block: MdBlock, key: string): ReactNode {
  switch (block.kind) {
    case "heading": {
      const Tag = `h${block.level + 2}` as "h3" | "h4" | "h5";
      return (
        <Tag key={key} style={headingStyle[block.level]}>
          {renderInline(block.children, key)}
        </Tag>
      );
    }
    case "paragraph":
      return (
        <p key={key} style={paragraph}>
          {renderInline(block.children, key)}
        </p>
      );
    case "list": {
      const Tag = block.ordered ? "ol" : "ul";
      return (
        <Tag key={key} style={listStyle}>
          {block.items.map((item, index) => (
            <li key={`${key}-${index}`}>{renderInline(item, `${key}-${index}`)}</li>
          ))}
        </Tag>
      );
    }
    case "quote":
      return (
        <blockquote key={key} style={quoteStyle}>
          {renderInline(block.children, key)}
        </blockquote>
      );
    case "code":
      return (
        <pre key={key} style={codeBlock}>
          {block.text}
        </pre>
      );
    case "rule":
      return <hr key={key} style={ruleStyle} />;
  }
}

/**
 * Shared markdown renderer for AI and briefing output. Rendering is built
 * from parsed nodes only (no innerHTML), so the source cannot inject markup
 * or scripts; links open in a new tab with noopener.
 */
export function Markdown({ source, className, "data-testid": testId }: MarkdownProps) {
  const blocks = parseMarkdown(source);
  return (
    <div className={className} style={wrap} data-testid={testId ?? "markdown"}>
      {blocks.map((block, index) => renderBlock(block, `b${index}`))}
    </div>
  );
}
