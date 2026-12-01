/**
 * showMe viz kit — theme bridge and colour ramps.
 *
 * Canvas paints need real colour strings, not `var(--token)`. `useVizTheme`
 * reads the live theme tokens (and re-reads on every preset / theme switch)
 * and adds what the tokens do not define: a categorical series palette that
 * stays distinguishable on dark and light presets, plus sequential and
 * diverging ramps for heatmaps and surfaces.
 */
import { useMemo } from "react";
import { useChartPalette, type ChartPalette } from "@/lib/chart-palette";

export interface VizTheme extends ChartPalette {
  /** Muted text for axes and secondary labels. */
  textMute: string;
  /** Categorical colours for series 0..n (cycled). */
  series: string[];
  isDark: boolean;
  fontMono: string;
  fontSans: string;
}

/* Categorical palettes tuned for contrast against the background and for
   colour-vision deficiency (blue / orange / teal / magenta lead). */
const SERIES_DARK = ["#5aa9ff", "#ffa94d", "#3dd6c6", "#e879f9", "#a3e635", "#f87171", "#c4b5fd", "#facc15", "#94a3b8", "#67e8f9"];
const SERIES_LIGHT = ["#1f6fd1", "#d9730d", "#0f8f84", "#b42fc0", "#4d7c0f", "#be123c", "#6d28d9", "#a16207", "#475569", "#0e7490"];

const cssVarCache = new Map<string, string>();
const UNKNOWN_TOKEN_COLOR = "#8a8f98";
let cssVarCacheKey = "";

/**
 * Resolve `var(--token)` / `var(--token, fallback)` to the computed colour on
 * <html>. Canvas fillStyle / strokeStyle cannot use CSS variables, but panes
 * pass theme tokens by convention, so every kit paint resolves them. The
 * cache is dropped whenever the preset / theme attributes change.
 */
export function resolveCssColor(color: string): string {
  const c = color.trim();
  if (!c.startsWith("var(") || typeof document === "undefined") return color;
  const root = document.documentElement;
  const key = `${root.getAttribute("data-preset") ?? ""}|${root.getAttribute("data-theme") ?? ""}|${root.getAttribute("style") ?? ""}`;
  if (key !== cssVarCacheKey) {
    cssVarCache.clear();
    cssVarCacheKey = key;
  }
  const hit = cssVarCache.get(c);
  if (hit !== undefined) return hit;
  const m = c.match(/^var\(\s*(--[\w-]+)\s*(?:,\s*(.+))?\)$/);
  let out = color;
  if (m) {
    const v = getComputedStyle(root).getPropertyValue(m[1]).trim();
    /* an unknown token with no fallback would be ignored by the canvas (the
       previous colour would leak into this series) — use a visible neutral */
    out = v || (m[2] ? resolveCssColor(m[2].trim()) : UNKNOWN_TOKEN_COLOR);
  }
  cssVarCache.set(c, out);
  return out;
}

function parseColor(c: string): [number, number, number, number] | null {
  const s = resolveCssColor(c).trim();
  if (s.startsWith("#")) {
    let h = s.slice(1);
    if (h.length === 3 || h.length === 4) h = h.split("").map((x) => x + x).join("");
    if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(h)) return null;
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), a];
  }
  const m = s.match(/^rgba?\(([^)]+)\)$/i);
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) {
      return [parts[0], parts[1], parts[2], Number.isFinite(parts[3]) ? parts[3] : 1];
    }
  }
  return null;
}

/** Relative luminance (0 dark .. 1 light); unknown colours read as dark. */
export function luminance(color: string): number {
  const rgb = parseColor(color);
  if (!rgb) return 0;
  const lin = rgb.slice(0, 3).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

/** Colour with alpha (hex or rgb[a] input; other notations pass through). */
export function withAlpha(color: string, a: number): string {
  const rgb = parseColor(color);
  if (!rgb) return color;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${Math.max(0, Math.min(1, a))})`;
}

/** Linear interpolation between two colours, t in [0, 1]. */
export function mixColor(from: string, to: string, t: number): string {
  const a = parseColor(from);
  const b = parseColor(to);
  if (!a || !b) return t < 0.5 ? from : to;
  const k = Math.max(0, Math.min(1, t));
  const ch = (i: number) => Math.round(a[i] + (b[i] - a[i]) * k);
  const alpha = a[3] + (b[3] - a[3]) * k;
  return `rgba(${ch(0)}, ${ch(1)}, ${ch(2)}, ${alpha.toFixed(3)})`;
}

/* Perceptually uniform sequential ramp (viridis stops) for magnitudes. */
const SEQUENTIAL = ["#440154", "#482878", "#3e4989", "#31688e", "#26828e", "#1f9e89", "#35b779", "#6ece58", "#b5de2b", "#fde725"];

/** Sequential colour for t in [0, 1] (low → high). */
export function sequentialColor(t: number): string {
  if (!Number.isFinite(t)) return "rgba(0,0,0,0)";
  const k = Math.max(0, Math.min(1, t)) * (SEQUENTIAL.length - 1);
  const i = Math.min(SEQUENTIAL.length - 2, Math.floor(k));
  return mixColor(SEQUENTIAL[i], SEQUENTIAL[i + 1], k - i);
}

/**
 * Diverging colour for v in [-1, 1]: negative → theme negative, 0 → neutral
 * (transparent over the surface), positive → theme positive.
 */
export function divergingColor(v: number, theme: Pick<VizTheme, "positive" | "negative">, maxAlpha = 0.85): string {
  if (!Number.isFinite(v)) return "rgba(0,0,0,0)";
  const k = Math.max(-1, Math.min(1, v));
  const base = k >= 0 ? theme.positive : theme.negative;
  return withAlpha(base, 0.08 + Math.abs(k) * (maxAlpha - 0.08));
}

export function seriesColor(theme: Pick<VizTheme, "series">, i: number): string {
  return theme.series[((i % theme.series.length) + theme.series.length) % theme.series.length];
}

export function buildVizTheme(palette: ChartPalette): VizTheme {
  const isDark = luminance(palette.bg) < 0.35;
  return {
    ...palette,
    textMute: withAlpha(palette.text, 0.62),
    series: isDark ? SERIES_DARK : SERIES_LIGHT,
    isDark,
    fontMono: "'JetBrains Mono', ui-monospace, monospace",
    fontSans: "Inter, system-ui, sans-serif",
  };
}

/** Live theme for canvas painting; recomputed on every theme / preset change. */
export function useVizTheme(): VizTheme {
  const palette = useChartPalette();
  return useMemo(() => buildVizTheme(palette), [palette]);
}
