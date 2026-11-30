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

/** Largest PNG data URL (in characters) the export embeds: 8 MB of text. */
export const MAX_CHART_PICTURE_CHARS = 8_000_000;

/**
 * Scales tried, in order, when a picture is over the limit. A chart at 75 % still
 * reads well on a page; the last step is the smallest picture the export keeps.
 */
const REDUCED_SCALES = [0.75, 0.5, 0.35] as const;

const PNG_PREFIX = "data:image/png;base64,";

/** Why a chart has no picture in the export. The text is shown to the author and in the file. */
export const CHART_OMITTED = {
  notDrawn: "the chart is not drawn in this view",
  unreadable: "the browser would not read the chart picture",
  tooLarge: "the picture is larger than 8 MB even at a reduced size",
} as const;

/** True for a PNG data URL with base64 content, the only image form the export embeds. */
export function isPngDataUrl(value: unknown): value is string {
  return (
    typeof value === "string" && value.length < MAX_CHART_PICTURE_CHARS && PNG_DATA_URL.test(value)
  );
}

/** A chart capture: the pictures that fit, and for each chart left out, the reason. */
export interface ChartCapture {
  images: ChartImageMap;
  /** Block id to a reason from CHART_OMITTED. A chart with a picture never appears here. */
  omitted: Record<string, string>;
}

/** Draws a canvas again at a smaller size and reads it back. Null when the browser cannot. */
function reducedPicture(canvas: HTMLCanvasElement, scale: number): string | null {
  try {
    const w = Math.max(1, Math.round(canvas.width * scale));
    const h = Math.max(1, Math.round(canvas.height * scale));
    const target = document.createElement("canvas");
    target.width = w;
    target.height = h;
    const ctx = target.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(canvas, 0, 0, w, h);
    const url: unknown = target.toDataURL("image/png");
    return isPngDataUrl(url) ? url : null;
  } catch {
    return null;
  }
}

/**
 * Reads every chart block under `root` as a PNG. A picture over the 8 MB limit is drawn
 * again at 75 %, 50 % and then 35 % before it is given up, so a large chart keeps its
 * picture instead of silently falling back to the table. Each chart that still has no
 * picture is listed in `omitted` with the reason, so the export and the pane can say so.
 */
export function captureChartCapture(root: Document | Element = document): ChartCapture {
  const images: ChartImageMap = {};
  const omitted: Record<string, string> = {};
  root
    .querySelectorAll<HTMLElement>(`[data-testid^="${CHART_TESTID_PREFIX}"]`)
    .forEach((host) => {
      const id = (host.dataset.testid ?? "").slice(CHART_TESTID_PREFIX.length);
      if (!id) return;
      const canvas = host.querySelector("canvas");
      if (!canvas) {
        omitted[id] = CHART_OMITTED.notDrawn;
        return;
      }
      let url: unknown = null;
      try {
        url = canvas.toDataURL("image/png");
      } catch {
        // The browser refused to read the canvas: the table stays in the export.
        omitted[id] = CHART_OMITTED.unreadable;
        return;
      }
      if (isPngDataUrl(url)) {
        images[id] = url;
        return;
      }
      if (typeof url === "string" && url.startsWith(PNG_PREFIX) && url.length >= MAX_CHART_PICTURE_CHARS) {
        for (const scale of REDUCED_SCALES) {
          const smaller = reducedPicture(canvas, scale);
          if (smaller) {
            images[id] = smaller;
            return;
          }
        }
        omitted[id] = CHART_OMITTED.tooLarge;
        return;
      }
      // An empty canvas reads back as "data:," and a non-PNG result is not embeddable.
      omitted[id] = CHART_OMITTED.unreadable;
    });
  return { images, omitted };
}

/**
 * PNG data URLs of every chart block under `root`, keyed by block id. A chart with no
 * usable picture is left out; `captureChartCapture` also says why.
 */
export function captureChartImages(root: Document | Element = document): ChartImageMap {
  return captureChartCapture(root).images;
}
