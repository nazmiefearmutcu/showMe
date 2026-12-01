import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  captureChartCapture,
  captureChartImages,
  chartSkipNote,
  countTooLarge,
  isPngDataUrl,
} from "./chartImages";

const PNG = "data:image/png;base64,iVBORw0KGgo=";

function host(id: string, withCanvas: boolean): HTMLElement {
  const el = document.createElement("div");
  el.setAttribute("data-testid", `rpt-chart-${id}`);
  if (withCanvas) el.appendChild(document.createElement("canvas"));
  document.body.appendChild(el);
  return el;
}

describe("isPngDataUrl", () => {
  it("accepts base64 PNG data URLs only", () => {
    expect(isPngDataUrl(PNG)).toBe(true);
    expect(isPngDataUrl("data:image/svg+xml;base64,AAAA")).toBe(false);
    expect(isPngDataUrl("data:image/png;base64,<script>")).toBe(false);
    expect(isPngDataUrl("https://example.com/a.png")).toBe(false);
    expect(isPngDataUrl("data:,")).toBe(false);
    expect(isPngDataUrl(null)).toBe(false);
  });
});

describe("captureChartImages", () => {
  it("reads each chart canvas as a PNG keyed by block id", () => {
    const root = document.createElement("main");
    const el = document.createElement("div");
    el.setAttribute("data-testid", "rpt-chart-c1");
    const canvas = document.createElement("canvas");
    canvas.toDataURL = vi.fn(() => PNG);
    el.appendChild(canvas);
    root.appendChild(el);
    expect(captureChartImages(root)).toEqual({ c1: PNG });
    expect(canvas.toDataURL).toHaveBeenCalledWith("image/png");
  });

  it("leaves out a chart with no canvas, an unreadable canvas or a non-PNG result", () => {
    const root = document.createElement("main");
    const none = document.createElement("div");
    none.setAttribute("data-testid", "rpt-chart-a");
    root.appendChild(none);
    const throws = document.createElement("div");
    throws.setAttribute("data-testid", "rpt-chart-b");
    const bad = document.createElement("canvas");
    bad.toDataURL = vi.fn(() => {
      throw new Error("tainted");
    });
    throws.appendChild(bad);
    root.appendChild(throws);
    const blank = document.createElement("div");
    blank.setAttribute("data-testid", "rpt-chart-c");
    const empty = document.createElement("canvas");
    empty.toDataURL = vi.fn(() => "data:,");
    blank.appendChild(empty);
    root.appendChild(blank);
    expect(captureChartImages(root)).toEqual({});
  });

  it("ignores elements that are not chart blocks", () => {
    const root = document.createElement("main");
    const other = document.createElement("div");
    other.setAttribute("data-testid", "something-else");
    other.appendChild(document.createElement("canvas"));
    root.appendChild(other);
    expect(captureChartImages(root)).toEqual({});
  });

  it("reads the document by default and tolerates a canvas without 2D support", () => {
    const el = host("d1", true);
    const canvas = el.querySelector("canvas") as HTMLCanvasElement;
    canvas.toDataURL = vi.fn(() => PNG);
    expect(captureChartImages()).toEqual({ d1: PNG });
    el.remove();
  });
});

describe("captureChartCapture", () => {
  const SMALL = `data:image/png;base64,${"QUJD".repeat(4)}`;
  const BIG = `data:image/png;base64,${"A".repeat(8_000_001)}`;

  beforeEach(() => {
    document.body.innerHTML = "";
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  function chartHost(id: string, width: number, height = 100): HTMLCanvasElement {
    document.body.innerHTML = `<div data-testid="rpt-chart-${id}"><canvas></canvas></div>`;
    const canvas = document.querySelector("canvas") as HTMLCanvasElement;
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }

  it("keeps a picture that is already within the limit without redrawing it", () => {
    const canvas = chartHost("a", 300);
    canvas.toDataURL = vi.fn(() => SMALL);
    expect(captureChartCapture(document)).toEqual({ images: { a: SMALL }, skipped: {} });
  });

  it("redraws an oversized picture at a smaller scale and embeds the first one that fits", () => {
    const canvas = chartHost("a", 1000);
    canvas.toDataURL = vi.fn(() => BIG);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(function (
      this: HTMLCanvasElement,
    ) {
      return this.width > 400 ? BIG : SMALL;
    });
    expect(captureChartCapture(document)).toEqual({ images: { a: SMALL }, skipped: {} });
  });

  it("names a chart too large when every smaller copy is still over the limit", () => {
    const canvas = chartHost("a", 2000);
    canvas.toDataURL = vi.fn(() => BIG);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(() => BIG);
    const capture = captureChartCapture(document);
    expect(capture.images).toEqual({});
    expect(capture.skipped).toEqual({ a: "too-large" });
    expect(countTooLarge(capture.skipped)).toBe(1);
  });

  it("marks a chart with no canvas as not drawn", () => {
    document.body.innerHTML = `<div data-testid="rpt-chart-b"></div>`;
    expect(captureChartCapture(document).skipped).toEqual({ b: "not-drawn" });
  });

  it("marks a canvas the browser refuses to read as unreadable", () => {
    const canvas = chartHost("c", 300);
    canvas.toDataURL = vi.fn(() => {
      throw new Error("tainted");
    });
    expect(captureChartCapture(document).skipped).toEqual({ c: "unreadable" });
  });

  it("gives a plain note for each skip reason", () => {
    expect(chartSkipNote("too-large")).toMatch(/larger than the export limit/);
    expect(chartSkipNote("unreadable")).toMatch(/could not be read/);
    expect(chartSkipNote("not-drawn")).toMatch(/has not been drawn/);
    expect(chartSkipNote(undefined)).toMatch(/has not been drawn/);
  });
});
