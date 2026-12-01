/**
 * Self-contained HTML export and the print stylesheet.
 *
 * The export is one file with inline CSS and no external request, so it opens
 * offline. Every data block carries the source and as-of stamp the pane captured
 * when the report was exported; a block without a captured value says why, and a value
 * older than the freshness window is marked stale. A chart block embeds the PNG the
 * pane read from its canvas (chartImages) beside the chart's data table; a chart with
 * no captured image keeps the table alone. Nothing in the file makes a network request.
 */
import type { TsPoint } from "@/viz";
import { markdownToHtml, escapeHtml } from "./markdown";
import { cellText, tableColumns, type Row } from "./series";
import { blockHealth } from "./blockHealth";
import { type ChartImageMap, type ChartImageSkip, chartSkipNote, isPngDataUrl } from "./chartImages";
import { printTheme, themeFor, type ReportTheme } from "./themes";
import { isEmbeddableImageDataUrl } from "./remoteImages";
import { headingsOf, type Block, type OutlineEntry, type ReportDocument } from "./model";

export type SnapshotStatus = "ok" | "empty" | "error" | "unbound" | "loading";

/** What a data block showed when the report was exported. */
export interface BlockSnapshot {
  source: string;
  asOf: string | null;
  status: SnapshotStatus;
  reason?: string;
  rows?: Row[];
  points?: TsPoint[];
  values?: Array<number | null>;
  /** Headline value for market and fundamental blocks. */
  value?: string | null;
  /** Extra label and value pairs, for example change or day range. */
  pairs?: Array<[string, string]>;
}

export type SnapshotMap = Record<string, BlockSnapshot>;

export interface ExportOptions {
  generatedAt: string;
  snapshots?: SnapshotMap;
  /** PNG data URL of each chart block, keyed by block id. Only PNG data URLs are embedded. */
  chartImages?: ChartImageMap;
  /** Why a chart has no picture, keyed by block id; its table and a plain note are shown instead. */
  chartSkipped?: Record<string, ChartImageSkip>;
  /**
   * Data URL of each remote https image the report uses, keyed by its https source (see
   * remoteImages). The export never writes a remote address into an image source; an image
   * with no data URL here is left out with a note.
   */
  embeddedImages?: Record<string, string>;
  theme?: ReportTheme;
  /** Print layout: paper theme forced, @page running header, footer and page numbers. */
  print?: boolean;
}

const MAX_TABLE_ROWS = 200;
const IMAGE_LEFT_OUT_NOTE =
  "This image is not in the file. Remote images are embedded only when they can be fetched at export time, so the file opens with no network access.";
const MAX_CHART_POINTS = 500;

/** Per-export facts a block needs: the moment of export and its chart image, if any. */
interface BlockContext {
  now: number;
  image?: string;
  /** Shown in place of a missing picture. */
  imageNote?: string;
  /** Image block: the raster data URL to write, or undefined when the picture is left out. */
  blockSrc?: string;
}

/** The export moment as epoch ms; falls back to the wall clock when the stamp is unreadable. */
function parseGeneratedAt(generatedAt: string): number {
  const parsed = Date.parse(generatedAt);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function sourceLine(snap: BlockSnapshot | undefined, now: number): string {
  if (!snap) return `<p class="meta">No data captured for this block.</p>`;
  const asOf = snap.asOf ? escapeHtml(snap.asOf) : "not reported";
  const stale = blockHealth(snap.asOf, snap.status === "ok", now).stale;
  const note = stale ? " · STALE: older than the freshness window when exported" : "";
  return `<p class="meta">Source: ${escapeHtml(snap.source)} · As of ${asOf}${note}</p>`;
}

function stateLine(snap: BlockSnapshot | undefined): string {
  if (!snap) return `<p class="empty">No data captured for this block.</p>`;
  if (snap.status === "ok") return "";
  const label = {
    empty: "The source returned no rows.",
    error: "The source did not answer.",
    unbound: "No symbol or function is set for this block.",
    loading: "The source had not answered when this report was exported.",
  }[snap.status];
  return `<p class="empty">${escapeHtml(label)}${snap.reason ? ` ${escapeHtml(snap.reason)}` : ""}</p>`;
}

function tableHtml(rows: Row[], maxRows: number): string {
  const columns = tableColumns(rows);
  if (columns.length === 0) return "";
  const shown = rows.slice(0, Math.min(maxRows, MAX_TABLE_ROWS));
  const head = columns.map((c) => `<th>${escapeHtml(c)}</th>`).join("");
  const body = shown
    .map(
      (row) =>
        `<tr>${columns
          .map((c) => {
            const value = row[c];
            const numeric = typeof value === "number";
            return `<td${numeric ? ' class="num"' : ""}>${escapeHtml(cellText(value))}</td>`;
          })
          .join("")}</tr>`,
    )
    .join("");
  const more =
    rows.length > shown.length
      ? `<p class="meta">Showing ${shown.length} of ${rows.length} rows.</p>`
      : "";
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>${more}`;
}

function pointsHtml(points: TsPoint[]): string {
  const shown = points.slice(-MAX_CHART_POINTS);
  const body = shown
    .map(
      (p) =>
        `<tr><td>${escapeHtml(new Date(p.t).toISOString().slice(0, 10))}</td><td class="num">${p.v === null ? "—" : escapeHtml(String(p.v))}</td></tr>`,
    )
    .join("");
  const more =
    points.length > shown.length
      ? `<p class="meta">Last ${shown.length} of ${points.length} points.</p>`
      : "";
  return `<table><thead><tr><th>Date</th><th>Value</th></tr></thead><tbody>${body}</tbody></table>${more}`;
}

function blockHtml(
  block: Block,
  snap: BlockSnapshot | undefined,
  outline: OutlineEntry[],
  ctx: BlockContext,
): string {
  switch (block.type) {
    case "toc": {
      const items = outline.length
        ? `<ol>${outline.map((e) => `<li class="lvl-${e.level}">${escapeHtml(e.text)}</li>`).join("")}</ol>`
        : `<p class="empty">No headings in this report.</p>`;
      return `<nav class="toc"><h3>${escapeHtml(block.title || "Contents")}</h3>${items}</nav>`;
    }
    case "heading":
      return `<h${block.level}>${escapeHtml(block.text)}</h${block.level}>`;
    case "text":
      return `<div class="prose">${markdownToHtml(block.markdown)}</div>`;
    case "table":
      return `<section class="block"><h3>${escapeHtml(block.title || "Table")}</h3>${stateLine(snap)}${
        snap?.rows && snap.status === "ok" ? tableHtml(snap.rows, block.maxRows) : ""
      }${sourceLine(snap, ctx.now)}</section>`;
    case "chart": {
      const title = escapeHtml(block.title || "Chart");
      // The picture is the canvas as the author saw it; the table beneath is the same data as text.
      const picture =
        ctx.image && isPngDataUrl(ctx.image)
          ? `<figure class="chart-image"><img src="${ctx.image}" alt="${title}"></figure>`
          : `<p class="chart-note">${escapeHtml(ctx.imageNote ?? chartSkipNote(undefined))}</p>`;
      return `<section class="block"><h3>${title}</h3>${stateLine(snap)}${picture}${
        snap?.points && snap.status === "ok" ? pointsHtml(snap.points) : ""
      }${sourceLine(snap, ctx.now)}</section>`;
    }
    case "sparkline": {
      const values = (snap?.values ?? []).filter((v): v is number => v !== null);
      const summary =
        values.length >= 2
          ? `first ${escapeHtml(String(values[0]))}, last ${escapeHtml(String(values[values.length - 1]))}, min ${escapeHtml(String(Math.min(...values)))}, max ${escapeHtml(String(Math.max(...values)))}`
          : "not enough points";
      return `<section class="block"><h3>${escapeHtml(block.label || "Trend")}</h3>${stateLine(snap)}<p>${summary}</p>${sourceLine(snap, ctx.now)}</section>`;
    }
    case "stat":
      return `<section class="block stat"><div class="label">${escapeHtml(block.label)}</div><div class="value">${escapeHtml(block.value)}${block.unit ? ` <span class="unit">${escapeHtml(block.unit)}</span>` : ""}</div><p class="meta">Entered by the author, not from a data source.</p></section>`;
    case "market":
    case "fundamental": {
      const title = block.label || (block.type === "market" ? "Price" : "Fundamental");
      const pairs = (snap?.pairs ?? [])
        .map(
          ([k, v]) =>
            `<div class="pair"><span>${escapeHtml(k)}</span><b>${escapeHtml(v)}</b></div>`,
        )
        .join("");
      const value = snap?.value ? `<div class="value">${escapeHtml(snap.value)}</div>` : "";
      return `<section class="block stat"><div class="label">${escapeHtml(title)}</div>${stateLine(snap)}${value}${pairs}${sourceLine(snap, ctx.now)}</section>`;
    }
    case "callout":
      return `<aside class="callout tone-${block.tone}">${markdownToHtml(block.text)}</aside>`;
    case "code":
      return `<pre><code>${escapeHtml(block.text)}</code></pre>`;
    case "quote":
      return `<blockquote><p>${escapeHtml(block.text)}</p>${block.attribution ? `<footer>${escapeHtml(block.attribution)}</footer>` : ""}</blockquote>`;
    case "list": {
      const tag = block.ordered ? "ol" : "ul";
      return `<${tag}>${block.items.map((i) => `<li>${escapeHtml(i)}</li>`).join("")}</${tag}>`;
    }
    case "image": {
      if (!block.src) return "";
      const alt = escapeHtml(block.alt);
      const caption = block.alt ? `<figcaption>${alt}</figcaption>` : "";
      if (!ctx.blockSrc) {
        return `<figure><p class="chart-note">${escapeHtml(IMAGE_LEFT_OUT_NOTE)}</p>${caption}</figure>`;
      }
      return `<figure><img src="${ctx.blockSrc}" alt="${alt}">${caption}</figure>`;
    }
    case "divider":
      return "<hr>";
    case "pagebreak":
      return `<div class="pagebreak"></div>`;
  }
}

/** Shared CSS for the exported file and the print view. Colours come from the theme. */
export function reportCss(theme: ReportTheme): string {
  return `
:root { --page:${theme.page}; --ink:${theme.ink}; --muted:${theme.muted}; --rule:${theme.rule}; --accent:${theme.accent}; --positive:${theme.positive}; --negative:${theme.negative}; --warn:${theme.warn}; --surface:${theme.surface}; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--ink); font: 14px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
.report { max-width: 860px; margin: 0 auto; padding: 32px 24px 56px; }
.report > header { border-bottom: 2px solid var(--accent); margin-bottom: 20px; padding-bottom: 8px; }
.report > header h1 { margin: 0 0 4px; font-size: 26px; }
.meta { color: var(--muted); font-size: 12px; margin: 6px 0 0; }
.empty { color: var(--warn); font-size: 12px; margin: 6px 0; }
h1, h2, h3 { line-height: 1.25; }
h2 { border-bottom: 1px solid var(--rule); padding-bottom: 4px; margin-top: 28px; }
.block { margin: 16px 0; padding: 12px 14px; border: 1px solid var(--rule); border-radius: 6px; background: var(--surface); }
.block h3 { margin: 0 0 6px; font-size: 15px; }
table { width: 100%; border-collapse: collapse; font-size: 12.5px; margin-top: 4px; }
th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--rule); vertical-align: top; }
th { color: var(--muted); font-weight: 600; }
td.num { text-align: right; font-variant-numeric: tabular-nums; }
.stat .label { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: .04em; }
.stat .value { font-size: 24px; font-weight: 600; font-variant-numeric: tabular-nums; }
.stat .unit { font-size: 13px; color: var(--muted); }
.pair { display: flex; justify-content: space-between; border-bottom: 1px solid var(--rule); padding: 3px 0; font-variant-numeric: tabular-nums; }
.callout { border-left: 4px solid var(--accent); background: var(--surface); padding: 10px 14px; margin: 14px 0; border-radius: 4px; }
.callout.tone-positive { border-color: var(--positive); }
.callout.tone-negative { border-color: var(--negative); }
.callout.tone-warning { border-color: var(--warn); }
pre { background: var(--surface); padding: 10px 12px; border-radius: 4px; overflow-x: auto; font: 12.5px/1.5 ui-monospace, Consolas, monospace; }
blockquote { margin: 16px 0; padding-left: 14px; border-left: 3px solid var(--accent); font-style: italic; }
blockquote footer { font-style: normal; color: var(--muted); font-size: 12px; margin-top: 4px; }
figure { margin: 16px 0; } figure img { max-width: 100%; height: auto; } figcaption { color: var(--muted); font-size: 12px; }
.chart-image { margin: 6px 0 10px; } .chart-image img { display: block; width: 100%; } .chart-note { color: var(--muted); font-size: 0.9em; margin: 6px 0 10px; }
hr { border: 0; border-top: 1px solid var(--rule); margin: 20px 0; }
.report > footer { margin-top: 36px; border-top: 1px solid var(--rule); padding-top: 10px; color: var(--muted); font-size: 12px; }
.pagebreak { break-after: page; page-break-after: always; height: 0; }
.toc ol { list-style: none; padding: 0; margin: 0; }
.toc li { padding: 2px 0; }
.toc li.lvl-2 { padding-left: 16px; }
.toc li.lvl-3 { padding-left: 32px; color: var(--muted); }
@media print {
  body { background: #ffffff; }
  .report { max-width: none; padding: 0; }
  .report > header, .report > footer { break-inside: avoid; }
  .block, .callout, blockquote, pre, figure { break-inside: avoid; }
  h1, h2, h3 { break-after: avoid; }
}
`;
}

/** Self-contained HTML document for a report. Safe to open offline. */
export function buildReportHtml(doc: ReportDocument, options: ExportOptions): string {
  const theme = options.print ? printTheme() : (options.theme ?? themeFor(doc.theme));
  const pageRules = options.print
    ? `
<style>${printPageCss(doc.title, options.generatedAt)}</style>`
    : "";
  const snapshots = options.snapshots ?? {};
  const outline = headingsOf(doc);
  const now = parseGeneratedAt(options.generatedAt);
  const images = options.chartImages ?? {};
  const skipped = options.chartSkipped ?? {};
  const embedded = options.embeddedImages ?? {};
  // An image source is written only as a raster data URL: one the block already holds, or the
  // embedded copy of a remote https image. Anything else is left out with a note.
  const resolveImage = (src: string): string | undefined => {
    if (isEmbeddableImageDataUrl(src)) return src;
    const mapped = embedded[src];
    return isEmbeddableImageDataUrl(mapped) ? mapped : undefined;
  };
  const body = doc.blocks
    .map((b) =>
      blockHtml(b, snapshots[b.id], outline, {
        now,
        image: images[b.id],
        imageNote: skipped[b.id] ? chartSkipNote(skipped[b.id]) : undefined,
        blockSrc: b.type === "image" ? resolveImage(b.src) : undefined,
      }),
    )
    .join("\n");
  // Only blocks still in the report contribute to the sources footer, so a deleted
  // block's stale snapshot never lists a source the report no longer shows.
  const liveIds = new Set(doc.blocks.map((b) => b.id));
  const sources = Array.from(
    new Set(
      Object.entries(snapshots)
        .filter(([id]) => liveIds.has(id))
        .map(([, s]) => `${s.source}${s.asOf ? ` (as of ${s.asOf})` : ""}`),
    ),
  );
  const sourceList = sources.length
    ? `<footer>Sources: ${sources.map(escapeHtml).join("; ")}. Generated ${escapeHtml(options.generatedAt)}.</footer>`
    : `<footer>Generated ${escapeHtml(options.generatedAt)}. No live data was captured for this report.</footer>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="showMe Report Builder">
<title>${escapeHtml(doc.title)}</title>
<style>${reportCss(theme)}</style>${pageRules}
</head>
<body>
<main class="report">
<header><h1>${escapeHtml(doc.title)}</h1><p class="meta">Generated ${escapeHtml(options.generatedAt)}</p></header>
${body}
${sourceList}
</main>
</body>
</html>
`;
}

/**
 * Escapes a string for a CSS double-quoted string placed inside a <style> element.
 * Quotes and backslashes take a backslash; line breaks become spaces; angle
 * brackets and ampersands become hex escapes, so a title such as "</style>" cannot
 * close the element and inject markup into the exported or printed document.
 */
export function cssString(value: string): string {
  const body = value.replace(/[\\"\n\r<>&]/g, (ch) => {
    if (ch === "\n" || ch === "\r") return " ";
    if (ch === "\\" || ch === '"') return `\\${ch}`;
    return `\\${ch.charCodeAt(0).toString(16)} `;
  });
  return `"${body}"`;
}

/**
 * @page rules for printing: running title in the top left, a generated-at stamp
 * at the bottom left and "page N of M" at the bottom right. Built per report so
 * the title is the report's own title, not a static string.
 */
export function printPageCss(title: string, generatedAt: string): string {
  return `@page { size: A4; margin: 22mm 16mm 20mm 16mm;
  @top-left { content: ${cssString(title)}; font: 9pt system-ui, sans-serif; color: #5c6670; }
  @top-right { content: ${cssString("showMe Report Builder")}; font: 9pt system-ui, sans-serif; color: #5c6670; }
  @bottom-left { content: ${cssString(`Generated ${generatedAt}`)}; font: 8pt system-ui, sans-serif; color: #5c6670; }
  @bottom-right { content: "Page " counter(page) " of " counter(pages); font: 8pt system-ui, sans-serif; color: #5c6670; }
}`;
}
