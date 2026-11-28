/**
 * showMe viz kit — export the data behind a chart (CSV) or its picture (PNG).
 *
 * Every exported CSV starts with provenance comment lines (source, as-of,
 * export time) so a number pasted elsewhere still says where it came from.
 */
import { csvEscape, downloadGridCsv } from "@/design-system/grid-csv";

export interface Provenance {
  source?: string | null;
  asOf?: string | null;
  note?: string | null;
}

/** CSV text: optional "# key: value" provenance lines, a header row, then rows. */
export function buildCsv(
  header: readonly string[],
  rows: readonly (readonly unknown[])[],
  provenance?: Provenance,
  exportedAt: Date = new Date(),
): string {
  const lines: string[] = [];
  if (provenance) {
    if (provenance.source) lines.push(`# source: ${provenance.source}`);
    if (provenance.asOf) lines.push(`# as_of: ${provenance.asOf}`);
    if (provenance.note) lines.push(`# note: ${provenance.note}`);
    lines.push(`# exported: ${exportedAt.toISOString()}`);
  }
  lines.push(header.map(csvEscape).join(","));
  for (const row of rows) lines.push(row.map((v) => (v == null || (typeof v === "number" && !Number.isFinite(v)) ? "" : csvEscape(v))).join(","));
  return `${lines.join("\n")}\n`;
}

export function downloadCsv(
  filename: string,
  header: readonly string[],
  rows: readonly (readonly unknown[])[],
  provenance?: Provenance,
): boolean {
  return downloadGridCsv(filename.endsWith(".csv") ? filename : `${filename}.csv`, buildCsv(header, rows, provenance));
}

/** Save a canvas as PNG. Returns false where the environment cannot download. */
export function downloadCanvasPng(canvas: HTMLCanvasElement | null, filename: string): boolean {
  if (!canvas || typeof document === "undefined") return false;
  try {
    const url = canvas.toDataURL("image/png");
    const a = document.createElement("a");
    a.href = url;
    a.download = filename.endsWith(".png") ? filename : `${filename}.png`;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    return true;
  } catch {
    return false;
  }
}

/** File-name safe slug: "BTC/USDT 1h" → "btc-usdt-1h". */
export function fileSlug(...parts: (string | number | null | undefined)[]): string {
  return parts
    .filter((p) => p != null && String(p).trim() !== "")
    .map((p) =>
      String(p)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, ""),
    )
    .filter(Boolean)
    .join("-");
}
