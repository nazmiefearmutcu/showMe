/**
 * showMe viz kit — shared canvas painting for plot areas, grids and axes.
 *
 * Every chart lays out the same way (`plotRect`) and paints its axes with
 * these helpers, so tick fonts, gutters and grid weights match everywhere.
 */
import { decimalsForStep, formatScaled, formatTimeTick, unitFor, type UnitScale } from "./format";
import { timeTicks, type BandScale, type ValueScale } from "./ticks";
import { withAlpha, type VizTheme } from "./theme";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Gutters {
  left?: number;
  right?: number;
  top?: number;
  bottom?: number;
}

/** Default gutters: value axis on the right (terminal convention), time axis below. */
export const DEFAULT_GUTTERS: Required<Gutters> = { left: 8, right: 56, top: 8, bottom: 22 };

export function plotRect(size: { width: number; height: number }, gutters: Gutters = {}): Rect {
  const g = { ...DEFAULT_GUTTERS, ...gutters };
  return {
    x: g.left,
    y: g.top,
    w: Math.max(10, size.width - g.left - g.right),
    h: Math.max(10, size.height - g.top - g.bottom),
  };
}

export function setFont(ctx: CanvasRenderingContext2D, theme: VizTheme, px = 10, mono = true): void {
  ctx.font = `${px}px ${mono ? theme.fontMono : theme.fontSans}`;
}

export interface ValueAxisOptions {
  side?: "left" | "right";
  /** Fixed unit; derived from the largest tick when omitted. */
  unit?: UnitScale;
  /** Append to labels ("%", "bp"). */
  suffix?: string;
  /** Multiply before printing (100 for ratios shown as %). */
  multiplier?: number;
  /** Fixed decimals for every label; derived from the tick step when omitted. */
  decimals?: number;
  grid?: boolean;
  tickCount?: number;
}

/** Horizontal grid + value labels for a y scale. Returns the unit used. */
export function drawValueAxis(
  ctx: CanvasRenderingContext2D,
  scale: ValueScale,
  rect: Rect,
  theme: VizTheme,
  opts: ValueAxisOptions = {},
): UnitScale {
  const { side = "right", suffix = "", multiplier = 1, grid = true, tickCount = 5 } = opts;
  const ticks = scale.ticks(tickCount);
  const maxAbs = Math.max(...ticks.values.map((v) => Math.abs(v * multiplier)), 0);
  const unit = opts.unit ?? (suffix ? { divisor: 1, suffix: "" } : unitFor(maxAbs));
  const decimals =
    opts.decimals != null && Number.isFinite(opts.decimals)
      ? Math.max(0, Math.min(8, Math.round(opts.decimals)))
      : scale.log
        ? 2
        : decimalsForStep((ticks.step * multiplier) / unit.divisor);
  setFont(ctx, theme, 10);
  ctx.textBaseline = "middle";
  for (const v of ticks.values) {
    const y = Math.round(scale.toPx(v)) + 0.5;
    if (y < rect.y - 0.5 || y > rect.y + rect.h + 0.5) continue;
    if (grid) {
      ctx.strokeStyle = theme.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(rect.x, y);
      ctx.lineTo(rect.x + rect.w, y);
      ctx.stroke();
    }
    ctx.fillStyle = theme.textMute;
    const label = `${formatScaled(v * multiplier, unit, Math.min(decimals, 6))}${suffix}`;
    if (side === "right") {
      ctx.textAlign = "left";
      ctx.fillText(label, rect.x + rect.w + 6, y);
    } else {
      ctx.textAlign = "right";
      ctx.fillText(label, rect.x - 6, y);
    }
  }
  return unit;
}

/** Vertical grid + calendar-aligned time labels for an x scale over epoch ms. */
export function drawTimeAxis(
  ctx: CanvasRenderingContext2D,
  scale: ValueScale,
  rect: Rect,
  theme: VizTheme,
  opts: { grid?: boolean; tickCount?: number } = {},
): void {
  const { grid = true } = opts;
  const count = opts.tickCount ?? Math.max(2, Math.floor(rect.w / 90));
  const ticks = timeTicks(scale.domain.min, scale.domain.max, count);
  setFont(ctx, theme, 10);
  ctx.textBaseline = "top";
  ctx.textAlign = "center";
  let lastRight = Number.NEGATIVE_INFINITY;
  for (const t of ticks.values) {
    const x = Math.round(scale.toPx(t)) + 0.5;
    if (x < rect.x || x > rect.x + rect.w) continue;
    if (grid) {
      ctx.strokeStyle = theme.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, rect.y);
      ctx.lineTo(x, rect.y + rect.h);
      ctx.stroke();
    }
    const label = formatTimeTick(t, ticks.step);
    const w = ctx.measureText(label).width;
    /* keep edge labels whole: slide them inside the plot instead of clipping */
    const tx = Math.max(rect.x + w / 2, Math.min(rect.x + rect.w - w / 2, x));
    if (tx - w / 2 < lastRight + 8) continue;
    lastRight = tx + w / 2;
    ctx.fillStyle = theme.textMute;
    ctx.fillText(label, tx, rect.y + rect.h + 6);
  }
}

/** Category labels under bands; thins labels that would collide. */
export function drawBandAxis(
  ctx: CanvasRenderingContext2D,
  band: BandScale,
  labels: readonly string[],
  rect: Rect,
  theme: VizTheme,
  opts: { highlight?: number | null } = {},
): void {
  setFont(ctx, theme, 10);
  ctx.textBaseline = "top";
  ctx.textAlign = "center";
  const widest = labels.reduce((m, l) => Math.max(m, ctx.measureText(l).width), 0);
  const every = Math.max(1, Math.ceil((widest + 8) / Math.max(1, band.step)));
  labels.forEach((label, i) => {
    const isHighlight = opts.highlight === i;
    if (i % every !== 0 && !isHighlight) return;
    ctx.fillStyle = isHighlight ? theme.text : theme.textMute;
    ctx.fillText(label, band.center(i), rect.y + rect.h + 6);
  });
}

/** Dashed horizontal reference line with a right-gutter tag (zero line, VaR, target). */
export function drawRefLine(
  ctx: CanvasRenderingContext2D,
  y: number,
  rect: Rect,
  color: string,
  label?: string,
  theme?: VizTheme,
): void {
  if (!Number.isFinite(y) || y < rect.y || y > rect.y + rect.h) return;
  const yy = Math.round(y) + 0.5;
  ctx.save();
  ctx.setLineDash([4, 3]);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(rect.x, yy);
  ctx.lineTo(rect.x + rect.w, yy);
  ctx.stroke();
  ctx.restore();
  if (label && theme) {
    setFont(ctx, theme, 10);
    const w = ctx.measureText(label).width + 8;
    ctx.fillStyle = color;
    ctx.fillRect(rect.x + rect.w + 2, yy - 8, w, 16);
    ctx.fillStyle = theme.bg;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(label, rect.x + rect.w + 6, yy);
  }
}

/** Dashed vertical crosshair across the plot. */
export function drawCrosshairX(ctx: CanvasRenderingContext2D, x: number, rect: Rect, theme: VizTheme): void {
  if (x < rect.x || x > rect.x + rect.w) return;
  ctx.save();
  ctx.setLineDash([3, 3]);
  ctx.strokeStyle = withAlpha(theme.text, 0.45);
  ctx.beginPath();
  ctx.moveTo(Math.round(x) + 0.5, rect.y);
  ctx.lineTo(Math.round(x) + 0.5, rect.y + rect.h);
  ctx.stroke();
  ctx.restore();
}

/** Clip subsequent painting to the plot rect (call ctx.restore() after). */
export function clipTo(ctx: CanvasRenderingContext2D, rect: Rect): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.clip();
}
