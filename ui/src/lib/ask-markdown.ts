/**
 * ASK export helpers: a saved conversation as Markdown, one message as
 * Markdown, and clipboard / download with honest failure results.
 *
 * Every exported answer carries its tool trace (code, status, rows, elapsed,
 * as-of, sources) so a pasted number still says where it came from. Missing
 * values are written as an em dash, never as zero.
 */
import type { AskSessionDetail, AskStoredMessage } from "./ask";
import type { AskTraceCall } from "./ask-stream";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Escapes a value for one Markdown table cell. */
export function mdCell(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  return String(value).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function callsOf(message: AskStoredMessage): AskTraceCall[] {
  const trace = isRecord(message.trace) ? message.trace : {};
  const calls = Array.isArray(trace.calls) ? trace.calls : [];
  return calls.filter(
    (c): c is AskTraceCall => isRecord(c) && typeof c.code !== "undefined",
  );
}

/** Markdown table of the function calls behind one answer. */
export function traceTableMarkdown(calls: AskTraceCall[]): string {
  if (calls.length === 0) return "_No function calls were recorded for this answer._";
  const header = "| # | Function | Status | Rows | Elapsed (ms) | Sources | As of |";
  const rule = "| --- | --- | --- | ---: | ---: | --- | --- |";
  const rows = calls.map((c, i) =>
    [
      mdCell(c.n ?? i + 1),
      mdCell(c.code),
      mdCell(c.status),
      mdCell(typeof c.rows === "number" ? c.rows : null),
      mdCell(typeof c.elapsed_ms === "number" ? Math.round(c.elapsed_ms) : null),
      mdCell(Array.isArray(c.sources) && c.sources.length ? c.sources.join(", ") : null),
      mdCell(c.as_of ?? null),
    ].join(" | "),
  );
  return [header, rule, ...rows.map((r) => `| ${r} |`)].join("\n");
}

function methodLine(meta: Record<string, unknown> | null): string {
  if (!meta) return "";
  const label = typeof meta.method_label === "string" ? meta.method_label : "";
  const method = typeof meta.method === "string" ? meta.method : "";
  const text = label || method;
  if (!text) return "";
  // A missing cost is a gap, not $0: say it was not reported rather than invent a figure.
  const cost =
    typeof meta.cost_usd === "number"
      ? ` · cost $${meta.cost_usd.toFixed(4)}`
      : " · cost not reported";
  return `_Method: ${text}${cost}_`;
}

/** Markdown for one stored message (user question or showMe answer). */
export function messageMarkdown(message: AskStoredMessage): string {
  if (message.role === "user") return `### You\n\n${message.content}`;
  const parts = [`### showMe`, "", message.content];
  const method = methodLine(message.meta);
  if (method) parts.push("", method);
  parts.push("", traceTableMarkdown(callsOf(message)));
  return parts.join("\n");
}

/** A whole conversation as Markdown, with a provenance footer. */
export function sessionMarkdown(session: AskSessionDetail, exportedAt: Date): string {
  const title = session.title.trim() || "Conversation";
  const out: string[] = [
    `# ${title}`,
    "",
    `_Exported ${exportedAt.toISOString()} · ${session.messages.length} messages · saved locally in showMe, no account._`,
    "",
  ];
  for (const message of session.messages) {
    out.push(messageMarkdown(message), "", "---", "");
  }
  out.push(
    "_Figures in each answer come from the function calls listed under it, at the as-of shown. A dash means the value was not reported._",
    "",
  );
  return out.join("\n");
}

/** Copy text to the clipboard. Resolves false (never throws) when blocked. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || !navigator.clipboard) return false;
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Trigger a browser download of text. Returns false when the environment cannot save. */
export function downloadText(
  filename: string,
  text: string,
  mime = "text/markdown",
): boolean {
  try {
    if (
      typeof document === "undefined" ||
      typeof URL === "undefined" ||
      !URL.createObjectURL
    )
      return false;
    const blob = new Blob([text], { type: `${mime};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    return true;
  } catch {
    return false;
  }
}

/** File-safe name from a conversation title. */
export function exportFileName(title: string, date: Date = new Date()): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  const stamp = date.toISOString().slice(0, 10);
  return `showme-ask-${slug || "conversation"}-${stamp}.md`;
}
