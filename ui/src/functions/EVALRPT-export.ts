/**
 * Export of the evaluation report bundle: a standalone HTML page and a CSV of every metric.
 *
 * Both carry the cover (data source, date range, costs, sample size), the as-of stamp and
 * the skipped sections with their reasons. Metric values are written unformatted so the
 * file can be re-read; the HTML shows the same numbers with their method and n.
 */
import { buildCsv, downloadCsv } from "@/viz";
import { downloadText } from "./backtest/report-export";
import {
  computedSections,
  fmtCosts,
  sectionMetricRows,
  fmtInterval95,
  fmtMetricValue,
  fmtRange,
  fmtSampleSize,
  skippedSections,
  type EvalPayload,
} from "./EVALRPT-model";

export const EVAL_CSV_HEADER = [
  "section",
  "metric",
  "value",
  "n",
  "method",
  "ci95_low",
  "ci95_high",
] as const;

function stampOf(payload: EvalPayload): {
  source: string | null;
  asOf: string | null;
  note: string | null;
} {
  const parts: string[] = [];
  const cover = payload.cover;
  if (cover) {
    parts.push(fmtRange(cover));
    parts.push(fmtCosts(cover));
    parts.push(fmtSampleSize(cover));
  }
  return {
    source: payload.source ?? cover?.data_source ?? null,
    asOf: payload.as_of ?? null,
    note: parts.length ? parts.join(" · ") : null,
  };
}

/** Rows of the CSV: one per metric, then one per skipped section with its reason in the method column. */
export function evalCsvRows(payload: EvalPayload): (string | number | null)[][] {
  const rows: (string | number | null)[][] = [];
  for (const section of computedSections(payload)) {
    for (const metric of sectionMetricRows(section)) {
      rows.push([
        section.title,
        metric.label,
        typeof metric.value === "number" && Number.isFinite(metric.value)
          ? metric.value
          : null,
        metric.n,
        metric.method,
        metric.ci95 ? metric.ci95[0] : null,
        metric.ci95 ? metric.ci95[1] : null,
      ]);
    }
    if (section.note) {
      rows.push([section.title, "note", null, null, section.note, null, null]);
    }
  }
  for (const skipped of skippedSections(payload)) {
    rows.push([skipped.title, "skipped", null, null, skipped.reason, null, null]);
  }
  return rows;
}

export function evalCsv(payload: EvalPayload): string {
  return buildCsv([...EVAL_CSV_HEADER], evalCsvRows(payload), stampOf(payload));
}

export function downloadEvalCsv(payload: EvalPayload, stem: string): boolean {
  const day = (payload.as_of ?? new Date().toISOString()).slice(0, 10);
  return downloadCsv(
    `${stem}-${day}`,
    [...EVAL_CSV_HEADER],
    evalCsvRows(payload),
    stampOf(payload),
  );
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function cell(text: string): string {
  return `<td>${escapeHtml(text)}</td>`;
}

/** A standalone HTML page: cover, one table per computed section, then the skipped list. */
export function evalHtml(payload: EvalPayload): string {
  const cover = payload.cover;
  const coverRows: [string, string][] = cover
    ? [
        ["Data source", cover.data_source],
        ["Date range", fmtRange(cover)],
        ["Costs", fmtCosts(cover)],
        ["Sample size", fmtSampleSize(cover)],
        ["Expression", cover.parameters.expression],
        ["Forward horizon", `${cover.parameters.forward_bars} bars`],
        ["Quantile buckets", String(cover.parameters.quantiles)],
        ["Holdout fraction", String(cover.parameters.oos_fraction)],
      ]
    : [];
  const sectionsHtml = computedSections(payload)
    .map((section) => {
      const rows = sectionMetricRows(section)
        .map(
          (m) =>
            `<tr>${cell(m.label)}<td class="num">${escapeHtml(fmtMetricValue(m))}</td><td class="num">${m.n}</td><td class="num">${escapeHtml(fmtInterval95(m.ci95))}</td>${cell(m.method)}</tr>`,
        )
        .join("");
      const split = section.split_date
        ? `<p>Holdout starts ${escapeHtml(section.split_date)}.</p>`
        : "";
      const measure = section.measure
        ? `<p>Measure: ${escapeHtml(section.measure)}</p>`
        : "";
      const note = section.note ? `<p class="meta">${escapeHtml(section.note)}</p>` : "";
      return `<section><h2>${escapeHtml(section.title)}</h2>${measure}${split}${note}<table><thead><tr><th>Metric</th><th class="num">Value</th><th class="num">n</th><th class="num">95% interval</th><th>Method</th></tr></thead><tbody>${rows}</tbody></table></section>`;
    })
    .join("");
  const skippedHtml = skippedSections(payload).length
    ? `<section><h2>Skipped sections</h2><ul>${skippedSections(payload)
        .map(
          (s) =>
            `<li><strong>${escapeHtml(s.title)}:</strong> ${escapeHtml(s.reason)}</li>`,
        )
        .join("")}</ul></section>`
    : "";
  const coverHtml = cover
    ? `<section><h2>Cover</h2><table><tbody>${coverRows
        .map(([k, v]) => `<tr>${cell(k)}${cell(v)}</tr>`)
        .join("")}</tbody></table></section>`
    : "";
  const asOf = payload.as_of ?? "unknown";
  const source = payload.source ?? cover?.data_source ?? "unknown";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Evaluation report</title>
<style>
body{font-family:system-ui,sans-serif;margin:24px;color:#1b1f24;background:#fff;line-height:1.4}
h1{font-size:20px;margin:0 0 4px}
h2{font-size:15px;margin:24px 0 8px}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{text-align:left;padding:4px 8px;border-bottom:1px solid #d8dde3;vertical-align:top}
th{font-weight:600}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.meta{color:#5b6670;font-size:12px}
</style>
</head>
<body>
<h1>Evaluation report</h1>
<p class="meta">Source: ${escapeHtml(source)} · As of ${escapeHtml(asOf)} · Status: ${escapeHtml(String(payload.status ?? "unknown"))}</p>
${coverHtml}
${sectionsHtml}
${skippedHtml}
</body>
</html>
`;
}

/** Download the HTML report. Returns false where the environment cannot download. */
export function downloadEvalHtml(payload: EvalPayload, stem: string): boolean {
  const day = (payload.as_of ?? new Date().toISOString()).slice(0, 10);
  return downloadText(`${stem}-report-${day}.html`, evalHtml(payload), "text/html");
}
