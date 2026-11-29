/**
 * Article actions for the story drawer: copy the headline and save the story as Markdown.
 *
 * Markdown contains only what the row carries: headline, publisher, time, the source link
 * and the excerpt when one exists. Missing fields are left out rather than filled in.
 */
import { hhmmUtc } from "./format";
import { safeArticleUrl } from "./StoryRow";
import type { NewsRow } from "./news-types";

/** Filename-safe slug of a headline, at most 60 characters. */
export function markdownFilename(row: NewsRow): string {
  const base = (row.title || "story")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  return `${base || "story"}.md`;
}

export function articleMarkdown(row: NewsRow): string {
  const url = safeArticleUrl(row.url) ?? safeArticleUrl(row.link);
  const lines: string[] = [`# ${row.title}`, ""];
  const meta: string[] = [];
  if (row.publisher) meta.push(`Publisher: ${row.publisher}`);
  if (Number.isFinite(Date.parse(row.published_at))) {
    meta.push(`Published: ${row.published_at} (${hhmmUtc(row.published_at)} UTC)`);
  }
  if (url) meta.push(`Source: ${url}`);
  for (const m of meta) lines.push(`- ${m}`);
  const body = (row.excerpt ?? row.summary ?? "").trim();
  if (body) {
    lines.push("", body);
  }
  return `${lines.join("\n")}\n`;
}

/** Save text through a browser download. The file goes where the user's browser sends downloads. */
export function saveTextFile(filename: string, text: string): boolean {
  if (typeof document === "undefined" || typeof URL === "undefined") return false;
  try {
    const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
    const href = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = href;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(href), 0);
    return true;
  } catch {
    return false;
  }
}
