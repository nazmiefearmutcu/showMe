import { describe, expect, it, vi } from "vitest";
import { captureChartImages, isPngDataUrl } from "./chartImages";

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
