/**
 * showMe viz kit — cumulative order-book depth.
 *
 * Bids fill left of mid in the theme's positive colour, asks fill right in
 * the negative colour, both as stepped areas. The spread gap is shaded, the
 * mid is a dashed line with its price, and the footer carries the spread,
 * the ±1% imbalance and the 10 / 25 / 50 / 100 bp depth table. Hover reads
 * the level under the pointer: price, cumulative size and notional, and
 * distance from mid in basis points.
 */
import { useCallback, useMemo, useState, type PointerEvent as ReactPointerEvent } from "react";
import { decimalsForStep } from "./format";
import { drawCrosshairX, drawValueAxis, plotRect, setFont, type Rect } from "./axes";
import { niceDomain, valueScale, type ValueScale } from "./ticks";
import {
  autoRangePct,
  bestAsk,
  bestBid,
  buildDepthScene,
  depthAtBps,
  distanceBps,
  formatPrice,
  formatQty,
  imbalance,
  midPrice,
  sanitizeBook,
  spread,
  spreadBps,
  stepLevelAt,
  type CumLevel,
  type DepthScene,
  type Book,
  type LevelInput,
} from "./depth";
import { downloadCanvasPng, downloadCsv, fileSlug } from "./export";
import { localPoint, useCanvas, type CanvasSize } from "./useCanvas";
import { useVizTheme, withAlpha, type VizTheme } from "./theme";
import { Segmented, VizEmpty, VizFrame, VizTooltip, type LegendItem } from "./VizFrame";
import "./DepthChart.css";

type PresetChoice = "0.5" | "1" | "2" | "5" | "all";
/** "custom" is a numeric rangePct prop that is not one of the presets. */
type RangeChoice = "auto" | "custom" | PresetChoice;
type SizeMode = "base" | "quote";

const RANGE_OPTIONS: { id: PresetChoice | "auto"; label: string; title: string }[] = [
  { id: "auto", label: "Auto", title: "Smallest range that shows enough levels" },
  { id: "0.5", label: "0.5%", title: "Levels within ±0.5% of mid" },
  { id: "1", label: "1%", title: "Levels within ±1% of mid" },
  { id: "2", label: "2%", title: "Levels within ±2% of mid" },
  { id: "5", label: "5%", title: "Levels within ±5% of mid" },
  { id: "all", label: "All", title: "Every level in the book" },
];

const MODE_OPTIONS: { id: SizeMode; label: string; title: string }[] = [
  { id: "base", label: "Base", title: "Cumulative size in base units" },
  { id: "quote", label: "Quote", title: "Cumulative notional in quote units" },
];

const GUTTERS = { left: 8, right: 56, top: 16, bottom: 22 };

export interface DepthChartProps {
  /** [price, size] bid levels (any order; cleaned internally). */
  bids: readonly LevelInput[];
  /** [price, size] ask levels (any order; cleaned internally). */
  asks: readonly LevelInput[];
  title?: string;
  subtitle?: string;
  /** Initial range; "auto" picks the tightest range with enough levels. */
  rangePct?: number | "auto";
  /** Initial size mode: cumulative base size or cumulative notional. */
  sizeMode?: SizeMode;
  /** Fixed price decimals for labels; derived from the tick step when omitted. */
  priceDecimals?: number;
  height?: number;
  fill?: boolean;
  source?: string | null;
  asOf?: string | null;
  /** Shows CSV / PNG export under this file-name stem. */
  exportName?: string;
  /** Replaces the computed reason shown when nothing can be drawn. */
  emptyText?: string;
  testId?: string;
}

interface Hover {
  side: "bid" | "ask";
  /** Index into the scene's levels for `side` (the step under the pointer). */
  index: number;
  /** Price under the pointer (not the level's own price). */
  price: number;
  x: number;
  y: number;
}

const PRESET_PCT: readonly number[] = [0.5, 1, 2, 5];

/** A finite positive numeric range that is not one of the presets, else null. */
function customPctOf(pct: number | "auto" | undefined): number | null {
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct <= 0) return null;
  return PRESET_PCT.includes(pct) ? null : pct;
}

function choiceFromPct(pct: number | "auto" | undefined): RangeChoice {
  if (pct === Number.POSITIVE_INFINITY) return "all";
  if (typeof pct === "number" && PRESET_PCT.includes(pct)) return String(pct) as PresetChoice;
  if (customPctOf(pct) != null) return "custom";
  return "auto";
}

const RANGE_PCT: Record<PresetChoice, number> = {
  "0.5": 0.5,
  "1": 1,
  "2": 2,
  "5": 5,
  all: Number.POSITIVE_INFINITY,
};

interface Layout {
  rect: Rect;
  /** Price axis (x). */
  xs: ValueScale;
  /** Cumulative size or notional axis (y, zero at the bottom). */
  ys: ValueScale;
}

/** Plot geometry shared by painting and pointer hit-testing. */
function layoutFor(scene: DepthScene, size: CanvasSize, mode: SizeMode): Layout {
  const rect = plotRect(size, GUTTERS);
  const xs = valueScale({ min: scene.lo, max: scene.hi }, [rect.x, rect.x + rect.w]);
  const rawMax = mode === "quote" ? scene.maxCumNotional : scene.maxCumSize;
  const yDomain = niceDomain({ min: 0, max: rawMax > 0 ? rawMax : 1 });
  const ys = valueScale(yDomain, [rect.y + rect.h, rect.y]);
  return { rect, xs, ys };
}

function stepPolyline(
  levels: readonly CumLevel[],
  xOf: (price: number) => number,
  yOf: (v: number) => number,
  valueOf: (l: CumLevel) => number,
  edgeX: number,
  baseY: number,
): [number, number][] {
  const pts: [number, number][] = [];
  if (levels.length === 0) return pts;
  pts.push([xOf(levels[0].price), baseY]);
  let prev = 0;
  for (const lv of levels) {
    const x = xOf(lv.price);
    const v = valueOf(lv);
    pts.push([x, yOf(prev)], [x, yOf(v)]);
    prev = v;
  }
  pts.push([edgeX, yOf(prev)]);
  return pts;
}

function fillSide(
  ctx: CanvasRenderingContext2D,
  pts: [number, number][],
  baseY: number,
  edgeX: number,
  color: string,
  fill: string,
): void {
  if (pts.length === 0) return;
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.lineTo(edgeX, baseY);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.stroke();
}

function drawPriceAxis(
  ctx: CanvasRenderingContext2D,
  xs: ValueScale,
  rect: Rect,
  theme: VizTheme,
  decimals: number,
): void {
  const ticks = xs.ticks(5);
  setFont(ctx, theme, 10);
  ctx.textBaseline = "top";
  ctx.textAlign = "center";
  ctx.fillStyle = theme.textMute;
  let lastRight = Number.NEGATIVE_INFINITY;
  for (const v of ticks.values) {
    const x = Math.round(xs.toPx(v)) + 0.5;
    if (x < rect.x || x > rect.x + rect.w) continue;
    const label = v.toLocaleString("en-US", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    });
    const w = ctx.measureText(label).width;
    if (x - w / 2 < lastRight + 8) continue;
    lastRight = x + w / 2;
    ctx.fillText(label, x, rect.y + rect.h + 6);
  }
}

function paintDepth(
  ctx: CanvasRenderingContext2D,
  size: CanvasSize,
  scene: DepthScene,
  book: Book,
  mid: number,
  mode: SizeMode,
  theme: VizTheme,
  hover: Hover | null,
  priceDecimals: number | undefined,
): void {
  const { rect, xs, ys } = layoutFor(scene, size, mode);
  const valueOf = (l: CumLevel) => (mode === "quote" ? l.cumNotional : l.cumSize);
  const decimals = priceDecimals ?? decimalsForStep(xs.ticks(5).step);

  drawValueAxis(ctx, ys, rect, theme, { side: "right" });

  const bb = bestBid(book);
  const ba = bestAsk(book);
  if (bb != null && ba != null) {
    const xb = xs.toPx(bb);
    const xa = xs.toPx(ba);
    ctx.fillStyle = withAlpha(theme.text, 0.06);
    ctx.fillRect(xb, rect.y, Math.max(0, xa - xb), rect.h);
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(rect.x, rect.y, rect.w, rect.h);
  ctx.clip();
  const baseY = rect.y + rect.h;
  const yOf = (v: number) => ys.toPx(v);
  const bidPts = stepPolyline(scene.bids, xs.toPx, yOf, valueOf, rect.x, baseY);
  fillSide(ctx, bidPts, baseY, rect.x, theme.positive, withAlpha(theme.positive, 0.16));
  const askPts = stepPolyline(scene.asks, xs.toPx, yOf, valueOf, rect.x + rect.w, baseY);
  fillSide(ctx, askPts, baseY, rect.x + rect.w, theme.negative, withAlpha(theme.negative, 0.16));

  if (mid > 0) {
    const xm = Math.round(xs.toPx(mid)) + 0.5;
    ctx.save();
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = withAlpha(theme.text, 0.55);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(xm, rect.y);
    ctx.lineTo(xm, rect.y + rect.h);
    ctx.stroke();
    ctx.restore();
    setFont(ctx, theme, 10);
    ctx.textBaseline = "top";
    ctx.textAlign = "left";
    ctx.fillStyle = theme.text;
    const label = `mid ${formatPrice(mid)}`;
    const w = ctx.measureText(label).width;
    const lx = xm + 4 + w > rect.x + rect.w ? xm - 4 - w : xm + 4;
    ctx.fillText(label, lx, rect.y + 2);
  }
  ctx.restore();

  if (hover) {
    const levels = hover.side === "bid" ? scene.bids : scene.asks;
    const lv = levels[hover.index];
    if (lv) {
      // The dot sits on the step under the pointer, at the pointer's price.
      const color = hover.side === "bid" ? theme.positive : theme.negative;
      const hx = xs.toPx(hover.price);
      const hy = yOf(valueOf(lv));
      drawCrosshairX(ctx, hx, rect, theme);
      ctx.beginPath();
      ctx.arc(hx, hy, 3, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    }
  }

  drawPriceAxis(ctx, xs, rect, theme, decimals);
}

export function DepthChart({
  bids,
  asks,
  title,
  subtitle,
  rangePct,
  sizeMode,
  priceDecimals,
  height,
  fill,
  source,
  asOf,
  exportName,
  emptyText,
  testId,
}: DepthChartProps) {
  const theme = useVizTheme();
  const [userChoice, setUserChoice] = useState<RangeChoice | null>(null);
  const [userMode, setUserMode] = useState<SizeMode | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [hover, setHover] = useState<Hover | null>(null);

  const choice: RangeChoice = userChoice ?? choiceFromPct(rangePct);
  const mode: SizeMode = userMode ?? sizeMode ?? "base";
  const customPct = customPctOf(rangePct);

  const book = useMemo(() => sanitizeBook(bids, asks), [bids, asks]);
  const mid = useMemo(() => midPrice(book), [book]);
  const pct = useMemo(() => {
    if (choice === "auto") return mid == null ? RANGE_PCT["2"] : autoRangePct(book, mid);
    if (choice === "custom") return customPct ?? RANGE_PCT["2"];
    return RANGE_PCT[choice];
  }, [choice, book, mid, customPct]);

  const visibleBook: Book = useMemo(
    () => ({
      bids: hidden.has("bid") ? [] : book.bids,
      asks: hidden.has("ask") ? [] : book.asks,
    }),
    [book, hidden],
  );
  const scene = useMemo(
    () => (mid == null ? null : buildDepthScene(visibleBook, mid, pct)),
    [visibleBook, mid, pct],
  );

  // A crossed book (best bid above best ask) has no meaningful depth axis.
  const topBid = bestBid(book);
  const topAsk = bestAsk(book);
  const crossed = topBid != null && topAsk != null && topBid > topAsk;
  const drawable = !crossed && scene != null && scene.bids.length + scene.asks.length > 0;
  let reason: string | null = null;
  if (!drawable) {
    if (book.bids.length === 0 && book.asks.length === 0) reason = "No order-book levels to draw yet.";
    else if (crossed) reason = "Best bid is above best ask (crossed book), so depth is not drawn.";
    else if (mid == null) reason = "Needs both bids and asks to find the mid price.";
    else if (hidden.has("bid") && hidden.has("ask")) reason = "Both series are hidden.";
    else reason = `No levels within ±${Number.isFinite(pct) ? pct : 0}% of mid. Widen the range.`;
  }
  const emptyMessage = drawable ? null : (emptyText ?? reason);

  const paint = useCallback(
    (ctx: CanvasRenderingContext2D, s: CanvasSize) => {
      if (!scene || mid == null) return;
      paintDepth(ctx, s, scene, book, mid, mode, theme, hover, priceDecimals);
    },
    [scene, book, mid, mode, theme, hover, priceDecimals],
  );
  const { hostRef, canvasRef, size } = useCanvas(paint, [paint]);

  // Changing a control or the series set invalidates the hovered step index.
  const pickRange = (c: RangeChoice) => {
    setHover(null);
    setUserChoice(c);
  };
  const pickMode = (m: SizeMode) => {
    setHover(null);
    setUserMode(m);
  };
  const toggle = (id: string) => {
    setHover(null);
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!scene || mid == null || !drawable) return;
    const p = localPoint(e, e.currentTarget);
    const { rect, xs } = layoutFor(scene, size, mode);
    if (p.x < rect.x || p.x > rect.x + rect.w || p.y < rect.y || p.y > rect.y + rect.h) {
      setHover(null);
      return;
    }
    const price = xs.fromPx(p.x);
    const side: Hover["side"] = price <= mid ? "bid" : "ask";
    // The readout is the step under the cursor, so it matches the filled area.
    const index = stepLevelAt(side === "bid" ? scene.bids : scene.asks, price, side);
    if (index < 0) {
      setHover(null);
      return;
    }
    setHover({ side, index, price, x: p.x, y: p.y });
  };

  const bb = bestBid(book);
  const ba = bestAsk(book);
  const hoverSide = hover && scene ? (hover.side === "bid" ? scene.bids : scene.asks) : [];
  const hoverLevel = hover ? hoverSide[hover.index] : undefined;
  const hoverRows =
    hoverLevel && hover && mid != null
      ? [
          { label: "Price", value: formatPrice(hover.price) },
          { label: "Cum size", value: formatQty(hoverLevel.cumSize) },
          { label: "Cum notional", value: formatQty(hoverLevel.cumNotional) },
          { label: "Level size", value: formatQty(hoverLevel.size) },
          { label: "From mid", value: formatBpSigned(distanceBps(hover.price, mid)) },
        ]
      : null;

  const legend: LegendItem[] = [
    {
      id: "bid",
      label: "Bids",
      color: theme.positive,
      hidden: hidden.has("bid"),
      value: bb != null ? formatPrice(bb) : undefined,
    },
    {
      id: "ask",
      label: "Asks",
      color: theme.negative,
      hidden: hidden.has("ask"),
      value: ba != null ? formatPrice(ba) : undefined,
    },
  ];

  const exportCsv = () => {
    if (!scene || !exportName) return;
    const header = ["side", "price", "level_size", "cum_size", "cum_notional", "distance_bps"];
    const rows: (string | number)[][] = [];
    const mapSide = (side: "bid" | "ask", levels: CumLevel[]) => {
      for (const lv of levels) {
        rows.push([
          side,
          lv.price,
          lv.size,
          lv.cumSize,
          lv.cumNotional,
          mid != null ? Number(distanceBps(lv.price, mid).toFixed(4)) : "",
        ]);
      }
    };
    mapSide("bid", scene.bids);
    mapSide("ask", scene.asks);
    downloadCsv(fileSlug("depth", exportName, choice), header, rows, {
      source,
      asOf,
      note: `range ${Number.isFinite(pct) ? `±${pct}%` : "all"}; size ${mode}`,
    });
  };

  const exportPng = () => {
    if (!exportName) return;
    downloadCanvasPng(canvasRef.current, fileSlug("depth", exportName, choice));
  };

  const ariaLabel =
    mid != null && bb != null && ba != null
      ? `Order book depth. Best bid ${formatPrice(bb)}, best ask ${formatPrice(ba)}, mid ${formatPrice(mid)}.`
      : "Order book depth. No two-sided book.";

  const footer = mid != null ? <DepthFooter book={book} mid={mid} mode={mode} /> : undefined;

  return (
    <VizFrame
      title={title}
      subtitle={subtitle}
      controls={
        <>
          <Segmented<RangeChoice>
            options={[
              ...RANGE_OPTIONS.map((o) => ({ id: o.id, label: o.label, title: o.title })),
              ...(customPct != null
                ? [{ id: "custom" as const, label: `±${customPct}%`, title: `Within ±${customPct}% of mid` }]
                : []),
            ]}
            value={choice}
            onChange={pickRange}
            ariaLabel="Depth range"
          />
          <Segmented<SizeMode>
            options={MODE_OPTIONS.map((o) => ({ id: o.id, label: o.label, title: o.title }))}
            value={mode}
            onChange={pickMode}
            ariaLabel="Size mode"
          />
        </>
      }
      legend={legend}
      onToggleLegend={toggle}
      onExportCsv={exportName ? exportCsv : undefined}
      onExportPng={exportName ? exportPng : undefined}
      source={source}
      asOf={asOf}
      note={footer}
      height={height}
      fill={fill}
      testId={testId}
    >
      <div
        ref={hostRef}
        className="viz-host depth-host"
        role="img"
        aria-label={ariaLabel}
        onPointerMove={onPointerMove}
        onPointerLeave={() => setHover(null)}
      >
        {emptyMessage != null ? (
          <VizEmpty>{emptyMessage}</VizEmpty>
        ) : (
          <canvas ref={canvasRef} className="viz-canvas" />
        )}
        {hoverRows && hover && drawable && (
          <VizTooltip
            x={hover.x}
            y={hover.y}
            hostWidth={size.width}
            hostHeight={size.height}
            title={hover.side === "bid" ? "Bid" : "Ask"}
            rows={hoverRows}
          />
        )}
      </div>
    </VizFrame>
  );
}

function DepthFooter({ book, mid, mode }: { book: Book; mid: number; mode: SizeMode }) {
  const s = spread(book);
  const sb = spreadBps(book);
  const imb = imbalance(book, mid, 1);
  const bands = depthAtBps(book, mid);
  // No size inside ±1% means no bar: a half-filled bar would read as balanced.
  const bidWidth = imb == null ? 0 : ((1 + imb) / 2) * 100;
  const u = (n: number) => formatQty(n);
  const crossed = s != null && s < 0;
  return (
    <span className="depth-foot">
      <span className="depth-foot__spread">
        {crossed
          ? "Crossed book (best bid above best ask)"
          : `Spread ${s == null ? "—" : formatPrice(s)}${sb == null ? "" : ` (${sb.toFixed(2)} bp)`}`}
      </span>
      <span className="depth-foot__imb" title="Bid vs ask size within ±1% of mid">
        <span className="depth-foot__imb-label">Imb ±1%</span>
        <span className="depth-foot__bar" aria-hidden="true">
          <span className="depth-foot__bar-bid" style={{ width: `${bidWidth.toFixed(1)}%` }} />
        </span>
        <span>{imb == null ? "—" : `${imb >= 0 ? "+" : ""}${(imb * 100).toFixed(1)}%`}</span>
      </span>
      <span className="depth-foot__table" aria-label={`Depth within basis points, ${mode}`}>
        {bands.map((b) => (
          <span key={b.bps} className="depth-foot__cell">
            <span className="depth-foot__band">±{b.bps}bp</span>
            <span className="depth-foot__bid">{u(mode === "quote" ? b.bidNotional : b.bidSize)}</span>
            <span className="depth-foot__ask">{u(mode === "quote" ? b.askNotional : b.askSize)}</span>
          </span>
        ))}
      </span>
    </span>
  );
}

function formatBpSigned(bps: number): string {
  return `${bps >= 0 ? "+" : ""}${bps.toFixed(1)} bp`;
}
