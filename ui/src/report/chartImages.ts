/**
 * Chart snapshots for the paged PDF and the self-contained HTML export.
 *
 * A chart block is drawn on a canvas in the Report Builder canvas. This module reads
 * that canvas as a PNG data URL, so the exported file carries the same picture the
 * author sees, with no network request. Only a PNG data URL is accepted. A picture
 * over the size limit is redrawn at a smaller scale; a chart that still does not fit,
 * is not drawn yet, or that the browser will not read back, gets no picture, and the
 * export keeps the chart's data table and says why.
 */

/** Block id to PNG data URL. */
export type ChartImageMap = Record<string, string>;

/** Why a chart block has no picture in the export. */
export type ChartImageSkip = "too-large" | "unreadable" | "not-drawn";

/** The pictures for a capture, plus the reason each chart without one has none. */
export interface ChartCapture {
  images: ChartImageMap;
  skipped: Record<string, ChartImageSkip>;
}

export const CHART_TESTID_PREFIX = "rpt-chart-";

/** Largest embedded picture, in characters of its data URL (about 8 MB of PNG). */
export const MAX_CHART_IMAGE_CHARS = 8_000_000;

/**
 * Scales tried, in order, when a picture is over the limit. A chart at 75 % still reads
 * well on a page; the last step is the smallest picture the export keeps.
 */
const DOWNSCALE_STEPS = [0.75, 0.5, 0.35] as const;

const PNG_DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/;

/** True for a PNG data URL with base64 content, the only image form the export embeds. */
export function isPngDataUrl(value: unknown): value is string {
  return (
    typeof value === "string" && value.length < MAX_CHART_IMAGE_CHARS && PNG_DATA_URL.test(value)
  );
}

/** A PNG data URL of the canvas drawn at `scale`, or null when the browser cannot draw it. */
function scaledPngDataUrl(source: HTMLCanvasElement, scale: number): string | null {
  try {
    const target = document.createElement("canvas");
    target.width = Math.max(1, Math.round(source.width * scale));
    target.height = Math.max(1, Math.round(source.height * scale));
    const ctx = target.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(source, 0, 0, target.width, target.height);
    const url: unknown = target.toDataURL("image/png");
    return typeof url === "string" && isPngDataUrl(url) ? url : null;
  } catch {
    return null;
  }
}

/**
 * Pictures and skip reasons for every chart block under `root`. A chart whose picture is
 * over the limit is redrawn smaller before it is given up.
 */
export function captureChartCapture(root: Document | Element = document): ChartCapture {
  const images: ChartImageMap = {};
  const skipped: Record<string, ChartImageSkip> = {};
  root
    .querySelectorAll<HTMLElement>(`[data-testid^="${CHART_TESTID_PREFIX}"]`)
    .forEach((host) => {
      const id = (host.dataset.testid ?? "").slice(CHART_TESTID_PREFIX.length);
      if (!id) return;
      const canvas = host.querySelector("canvas");
      if (!canvas) {
        skipped[id] = "not-drawn";
        return;
      }
      let url: unknown;
      try {
        url = canvas.toDataURL("image/png");
      } catch {
        // The browser refused to read the canvas: the table stays in the export.
        skipped[id] = "unreadable";
        return;
      }
      if (isPngDataUrl(url)) {
        images[id] = url;
        return;
      }
      if (typeof url === "string" && PNG_DATA_URL.test(url)) {
        // A real picture that is too big: try smaller copies before giving up.
        for (const step of DOWNSCALE_STEPS) {
          const smaller = scaledPngDataUrl(canvas, step);
          if (smaller) {
            images[id] = smaller;
            return;
          }
        }
        skipped[id] = "too-large";
        return;
      }
      skipped[id] = "not-drawn";
    });
  return { images, skipped };
}

/**
 * PNG data URLs of every chart block under `root`, keyed by block id. A canvas that
 * cannot be read (no canvas support, a tainted canvas, or an empty canvas) is left out.
 */
export function captureChartImages(root: Document | Element = document): ChartImageMap {
  return captureChartCapture(root).images;
}

/** Plain-language note for a chart block whose export has no picture. */
export function chartSkipNote(reason: ChartImageSkip | undefined): string {
  switch (reason) {
    case "too-large":
      return "The chart picture is larger than the export limit even when reduced, so its data table is shown instead.";
    case "unreadable":
      return "The chart picture could not be read from the page, so its data table is shown instead.";
    default:
      return "The chart has not been drawn, so its data table is shown instead.";
  }
}

/** How many charts in the capture fell back to their table because the picture was too large. */
export function countTooLarge(skipped: Record<string, ChartImageSkip>): number {
  return Object.values(skipped).filter((reason) => reason === "too-large").length;
}
