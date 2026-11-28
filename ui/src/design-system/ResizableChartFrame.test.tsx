/**
 * ResizableChartFrame — the size contract every chart-bearing function
 * relies on: the default fits the window (and follows it until the user
 * drags), a height-only drag keeps the frame spanning its column, and the
 * user's size is remembered per storage id.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import {
  ResizableChartFrame,
  readChartSize,
  resolveDefaultHeight,
  sizeAfterDrag,
} from "./ResizableChartFrame";

const KEY = (id: string) => `showme.chart-size.${id}`;

function setViewportHeight(h: number) {
  Object.defineProperty(window, "innerHeight", { configurable: true, value: h });
}

beforeEach(() => {
  cleanup();
  localStorage.clear();
  setViewportHeight(1000);
});
afterEach(() => {
  cleanup();
});

/** The element re-resizable sizes (it carries the inline width / height). */
function frameEl(container: HTMLElement): HTMLElement {
  return container.firstElementChild as HTMLElement;
}

describe("resolveDefaultHeight", () => {
  it("takes a share of the window, bounded by min and max", () => {
    const fit = { vh: 0.5, max: 1000, min: 360 };
    expect(resolveDefaultHeight(fit, 1100)).toBe(550);
    expect(resolveDefaultHeight(fit, 500)).toBe(360);
    expect(resolveDefaultHeight(fit, 4000)).toBe(1000);
    expect(resolveDefaultHeight(420, 4000)).toBe(420);
  });
});

describe("sizeAfterDrag", () => {
  const rect = { width: 900.4, height: 480.6 };

  it("keeps an untouched frame at full width after a height-only drag", () => {
    expect(sizeAfterDrag("bottom", rect, null, 900)).toEqual({
      width: 900,
      height: 481,
      fullWidth: true,
    });
  });

  it("keeps a fixed width fixed, and a full width full, on a height-only drag", () => {
    const fixed = { width: 600, height: 300, fullWidth: false };
    expect(sizeAfterDrag("bottom", rect, fixed, 1200).fullWidth).toBe(false);
    const full = { width: 600, height: 300, fullWidth: true };
    expect(sizeAfterDrag("bottom", rect, full, 1200).fullWidth).toBe(true);
    // a size saved before the flag existed counts as fixed
    expect(sizeAfterDrag("bottom", rect, { width: 600, height: 300 }, 1200).fullWidth).toBe(
      false,
    );
  });

  it("a width drag fixes the width, unless it reaches the column edge", () => {
    expect(sizeAfterDrag("right", rect, null, 1400).fullWidth).toBe(false);
    expect(sizeAfterDrag("bottomRight", rect, null, 1400).fullWidth).toBe(false);
    expect(sizeAfterDrag("right", rect, null, 903).fullWidth).toBe(true);
    // no known column (a frame that is not clamped to its parent): always fixed
    expect(sizeAfterDrag("right", rect, null, null).fullWidth).toBe(false);
  });
});

describe("readChartSize", () => {
  it("round-trips the full-width flag and rejects junk", () => {
    localStorage.setItem(
      KEY("A"),
      JSON.stringify({ width: 800, height: 500, fullWidth: true }),
    );
    expect(readChartSize("A")).toEqual({ width: 800, height: 500, fullWidth: true });
    localStorage.setItem(KEY("B"), JSON.stringify({ width: 800, height: 500 }));
    expect(readChartSize("B")).toEqual({ width: 800, height: 500 });
    localStorage.setItem(KEY("C"), "null");
    expect(readChartSize("C")).toBeNull();
    localStorage.setItem(KEY("D"), JSON.stringify({ width: 0, height: 500 }));
    expect(readChartSize("D")).toBeNull();
    expect(readChartSize("missing")).toBeNull();
  });
});

describe("ResizableChartFrame", () => {
  it("sizes an untouched frame from the window and follows a window resize", () => {
    const { container } = render(
      <ResizableChartFrame storageId="T1" defaultHeight={{ vh: 0.5, max: 1000, min: 200 }}>
        <div />
      </ResizableChartFrame>,
    );
    const el = frameEl(container);
    expect(el.style.height).toBe("500px");
    expect(el.style.width).toBe("100%");

    act(() => {
      setViewportHeight(1400);
      window.dispatchEvent(new Event("resize"));
    });
    expect(el.style.height).toBe("700px");
    // nothing is stored until the user actually drags
    expect(localStorage.getItem(KEY("T1"))).toBeNull();
  });

  it("restores the remembered size per storage id and stops following the window", () => {
    localStorage.setItem(
      KEY("GP.price"),
      JSON.stringify({ width: 900, height: 640, fullWidth: true }),
    );
    localStorage.setItem(
      KEY("DES.price"),
      JSON.stringify({ width: 700, height: 330, fullWidth: false }),
    );
    const gp = render(
      <ResizableChartFrame storageId="GP.price">
        <div />
      </ResizableChartFrame>,
    );
    const gpEl = frameEl(gp.container);
    expect(gpEl.style.height).toBe("640px");
    expect(gpEl.style.width).toBe("100%"); // remembered as spanning its column

    const des = render(
      <ResizableChartFrame storageId="DES.price">
        <div />
      </ResizableChartFrame>,
    );
    const desEl = frameEl(des.container);
    expect(desEl.style.height).toBe("330px");
    expect(desEl.style.width).toBe("700px");

    act(() => {
      setViewportHeight(2000);
      window.dispatchEvent(new Event("resize"));
    });
    expect(gpEl.style.height).toBe("640px");
  });

  it("uses a pixel default width when the parent shrink-wraps the frame", () => {
    const { container } = render(
      <ResizableChartFrame storageId="WEI.price" defaultWidth={960} clampToParent={false}>
        <div />
      </ResizableChartFrame>,
    );
    expect(frameEl(container).style.width).toBe("960px");
  });
});
