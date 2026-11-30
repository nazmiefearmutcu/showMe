/**
 * Chart snapshots for the paged PDF and the self-contained HTML export.
 *
 * A chart block is drawn on a canvas in the Report Builder canvas. This module reads
 * that canvas as a PNG data URL, so the exported file carries the same picture the
 * author sees, with no network request. Only a PNG data URL is accepted. A chart that
 * is not drawn yet, or that the browser will not read back, gives no image, and the
 * export keeps the chart's data table instead.
 */

/** Block id to PNG data URL. */
export type ChartImageMap = Record<string, string>;

export const CHART_TESTID_PREFIX = "rpt-chart-";

const PNG_DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/;

/** True for a PNG data URL with base64 content, the only image form the export embeds. */
export function isPngDataUrl(value: unknown): value is string {
  return typeof value === "string" && value.length < 8_000_000 && PNG_DATA_URL.test(value);
}

/**
 * PNG data URLs of every chart block under `root`, keyed by block id. A canvas that
 * cannot be read (no canvas support, a tainted canvas, or an empty canvas) is left out.
 */
export function captureChartImages(root: Document | Element = document): ChartImageMap {
  const out: ChartImageMap = {};
  root
    .querySelectorAll<HTMLElement>(`[data-testid^="${CHART_TESTID_PREFIX}"]`)
    .forEach((host) => {
      const id = (host.dataset.testid ?? "").slice(CHART_TESTID_PREFIX.length);
      const canvas = host.querySelector("canvas");
      if (!id || !canvas) return;
      try {
        const url: unknown = canvas.toDataURL("image/png");
        if (isPngDataUrl(url)) out[id] = url;
      } catch {
        // The browser refused to read the canvas: the table stays in the export.
      }
    });
  return out;
}
