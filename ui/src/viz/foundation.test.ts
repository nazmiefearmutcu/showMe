import { describe, expect, it } from "vitest";
import {
  bandScale,
  buildCsv,
  buildVizTheme,
  decimalsForStep,
  divergingColor,
  extent,
  fileSlug,
  formatCompact,
  formatPct,
  formatScaled,
  formatTimeTick,
  linearTicks,
  logTicks,
  luminance,
  niceDomain,
  sequentialColor,
  timeTicks,
  toEpochMs,
  unitFor,
  valueScale,
  withAlpha,
} from "./index";

describe("format", () => {
  it("chooses one unit per axis and never prints a fake zero", () => {
    expect(unitFor(950_000)).toEqual({ divisor: 1e3, suffix: "K" });
    expect(unitFor(1_200_000)).toEqual({ divisor: 1e6, suffix: "M" });
    expect(unitFor(3.2e12)).toEqual({ divisor: 1e12, suffix: "T" });
    expect(formatScaled(1_234_567, unitFor(1_234_567), 2)).toBe("1.23M");
    expect(formatScaled(null, unitFor(1), 2)).toBe("—");
    expect(formatScaled(Number.NaN, unitFor(1), 2)).toBe("—");
    expect(formatCompact(0.000123)).toBe("0.000123");
    expect(formatCompact(1_050_000_000)).toBe("1.05B");
    expect(formatPct(0.0123)).toBe("+1.23%");
    expect(formatPct(-0.5, 1)).toBe("-50.0%");
    expect(decimalsForStep(0.25)).toBe(2);
    expect(decimalsForStep(2.5)).toBe(1);
    expect(decimalsForStep(0.5)).toBe(1);
    expect(decimalsForStep(50)).toBe(0);
    expect(decimalsForStep(0.0001)).toBe(4);
  });

  it("parses dates, epochs and ISO strings", () => {
    expect(toEpochMs("2026-11-29")).toBe(Date.UTC(2026, 10, 29));
    expect(toEpochMs(1_764_374_400)).toBe(1_764_374_400_000);
    expect(toEpochMs(1_764_374_400_000)).toBe(1_764_374_400_000);
    expect(toEpochMs("nope")).toBeNull();
    expect(formatTimeTick(Date.UTC(2026, 10, 29), 30 * 86_400_000)).toBe("Nov 26");
  });
});

describe("ticks", () => {
  it("makes nice linear, log and time ticks", () => {
    expect(linearTicks({ min: 0, max: 10 }, 5).values).toEqual([0, 2, 4, 6, 8, 10]);
    expect(niceDomain({ min: 0.3, max: 9.2 })).toEqual({ min: 0, max: 10 });
    expect(niceDomain({ min: 5, max: 5 }).max).toBeGreaterThan(5);
    expect(logTicks({ min: 1, max: 1000 }).values).toEqual([1, 10, 100, 1000]);
    const t = timeTicks(Date.UTC(2026, 0, 1), Date.UTC(2026, 11, 31), 6);
    expect(t.values.every((v) => new Date(v).getUTCDate() === 1)).toBe(true);
  });

  it("maps values to pixels both ways, linear and log", () => {
    const s = valueScale({ min: 0, max: 100 }, [200, 0]);
    expect(s.toPx(50)).toBe(100);
    expect(s.fromPx(0)).toBe(100);
    const l = valueScale({ min: 1, max: 100 }, [0, 100], true);
    expect(l.toPx(10)).toBeCloseTo(50);
    const b = bandScale(4, [0, 400], 0.2);
    expect(b.center(0)).toBe(50);
    expect(b.indexAt(399)).toBe(3);
    expect(b.indexAt(401)).toBe(-1);
    expect(extent([3, null, Number.NaN, -2, 8])).toEqual({ min: -2, max: 8 });
    expect(extent([null])).toBeNull();
  });
});

describe("theme", () => {
  it("detects dark backgrounds and builds ramps", () => {
    expect(luminance("#000000")).toBe(0);
    expect(luminance("#ffffff")).toBeCloseTo(1);
    const dark = buildVizTheme({
      positive: "#2fd480",
      negative: "#ff5874",
      accent: "#7c7aff",
      warn: "#f0b445",
      text: "#eceef2",
      grid: "rgba(255,255,255,0.06)",
      border: "rgba(255,255,255,0.1)",
      volNeutral: "#888",
      volPos: "#0a0",
      volNeg: "#a00",
      surface: "#0f1115",
      bg: "#07080a",
    });
    expect(dark.isDark).toBe(true);
    expect(dark.series.length).toBeGreaterThanOrEqual(8);
    expect(withAlpha("#ff0000", 0.5)).toBe("rgba(255, 0, 0, 0.5)");
    expect(sequentialColor(0)).toContain("rgba(68, 1, 84");
    expect(divergingColor(1, dark)).toContain("47, 212, 128");
    expect(divergingColor(-1, dark)).toContain("255, 88, 116");
  });
});

describe("export", () => {
  it("writes provenance, escapes cells and blanks non-finite numbers", () => {
    const csv = buildCsv(
      ["date", "value"],
      [
        ["2026-11-28", 1.5],
        ["2026-11-29", Number.NaN],
        ["a,b", null],
      ],
      { source: "FRED", asOf: "2026-11-29" },
      new Date(Date.UTC(2026, 10, 29, 12)),
    );
    expect(csv.split("\n")).toEqual([
      "# source: FRED",
      "# as_of: 2026-11-29",
      "# exported: 2026-11-29T12:00:00.000Z",
      "date,value",
      "2026-11-28,1.5",
      "2026-11-29,",
      '"a,b",',
      "",
    ]);
    expect(fileSlug("BTC/USDT", "1h", null)).toBe("btc-usdt-1h");
  });
});

describe("CSS-variable colours on canvas", () => {
  it("resolves var(--token) and its fallback, and the paint proxy applies it", async () => {
    const { resolveCssColor } = await import("./theme");
    const { withCssColors } = await import("./useCanvas");
    document.documentElement.style.setProperty("--viz-test-pos", "#2fd480");
    expect(resolveCssColor("var(--viz-test-pos)")).toBe("#2fd480");
    expect(resolveCssColor("var(--viz-test-missing, #123456)")).toBe("#123456");
    expect(resolveCssColor("#abcdef")).toBe("#abcdef");
    const fake = { fillStyle: "", strokeStyle: "", fillRect(this: { fillStyle: string }) { return this.fillStyle; } };
    const ctx = withCssColors(fake as unknown as CanvasRenderingContext2D);
    ctx.fillStyle = "var(--viz-test-pos)";
    expect(fake.fillStyle).toBe("#2fd480");
    expect((ctx as unknown as { fillRect: () => string }).fillRect()).toBe("#2fd480");
    expect(withCssColors(fake as unknown as CanvasRenderingContext2D)).toBe(ctx);
  });
});
