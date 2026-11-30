/**
 * showMe viz kit — WorldMap: choropleth + point markers on Natural Earth I.
 *
 * Countries are shaded by a value keyed by ISO alpha-3 (default), alpha-2,
 * numeric code or name; markers are placed by latitude / longitude, sized by
 * value and coloured by category, and dense marker sets cluster into count
 * bubbles at low zoom. Wheel zooms at the cursor, drag pans, double-click
 * resets. Countries without a value stay neutral — never shaded as zero.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode, type WheelEvent } from "react";
import {
  countryKey,
  fitWorld,
  normalizeCountryKey,
  unwrapRing,
  worldCountries,
  type Country,
  type CountryKeyKind,
  type ProjectionKind,
} from "./geo";
import { divergingColor, sequentialColor, seriesColor, useVizTheme, withAlpha, type VizTheme } from "./theme";
import { useCanvas, localPoint } from "./useCanvas";
import { VizEmpty, VizFrame, VizTooltip, type LegendItem, type TooltipRow } from "./VizFrame";
import { downloadCanvasPng, downloadCsv } from "./export";
import { formatCompact } from "./format";
import { setFont } from "./axes";
import {
  drawableAreaRing,
  haversineKm,
  rectFromCorners,
  unwrapTrail,
  type MapArea,
  type TrailPoint,
} from "./map-shapes";

export interface MapMarker {
  id: string;
  lat: number;
  lon: number;
  label: string;
  /** Sizes the dot (square-root scale) when given. */
  value?: number | null;
  category?: string;
  color?: string;
  /** Extra tooltip lines. */
  detail?: string[];
  /**
   * Reported heading in degrees clockwise from true north. A single pin with a usable heading gets a
   * direction arrow; null or missing draws no arrow (never a guessed north).
   */
  heading?: number | null;
}

export type { MapArea, TrailPoint } from "./map-shapes";

export interface WorldMapProps {
  /** Country values keyed per `keyBy`. Missing / null → neutral, never zero. */
  values?: Record<string, number | null | undefined>;
  keyBy?: CountryKeyKind;
  scale?: "sequential" | "diverging";
  domain?: { min: number; max: number };
  valueFormat?: { suffix?: string; multiplier?: number; decimals?: number };
  valueLabel?: string;
  markers?: MapMarker[];
  categoryColors?: Record<string, string>;
  projection?: ProjectionKind;
  antarctica?: boolean;
  highlight?: string | null;
  onSelectCountry?: (key: string, country: Country) => void;
  onSelectMarker?: (id: string) => void;
  /** Ordered positions drawn as one polyline (for example a vessel track). Null or empty draws none. */
  trail?: TrailPoint[] | null;
  trailColor?: string;
  /**
   * When set, a drag draws a rectangle or a circle (centre at the press, radius to the pointer)
   * instead of panning. Keyboard users enter the same shape through numeric inputs beside the map.
   */
  drawMode?: "rect" | "circle" | null;
  /** Called with the finished shape when a drawing drag is released. */
  onAreaDrawn?: (area: MapArea) => void;
  /** A shape already chosen (for example from numeric inputs), drawn as an overlay. */
  areaShape?: MapArea | null;
  title?: ReactNode;
  subtitle?: ReactNode;
  controls?: ReactNode;
  height?: number;
  fill?: boolean;
  source?: string | null;
  asOf?: string | null;
  note?: ReactNode;
  exportName?: string;
  emptyText?: string;
  testId?: string;
}

interface View {
  zoom: number;
  panX: number;
  panY: number;
}

const RESET: View = { zoom: 1, panX: 0, panY: 0 };

function fmtValue(v: number, f: WorldMapProps["valueFormat"]): string {
  const x = v * (f?.multiplier ?? 1);
  const s =
    f?.decimals != null
      ? x.toLocaleString("en-US", { minimumFractionDigits: f.decimals, maximumFractionDigits: f.decimals })
      : formatCompact(x);
  return `${s}${f?.suffix ?? ""}`;
}

/** Value → fill colour for the chosen scale (exported for tests). */
export function choroplethColor(
  v: number,
  scale: "sequential" | "diverging",
  domain: { min: number; max: number },
  theme: Pick<VizTheme, "positive" | "negative">,
): string {
  if (scale === "diverging") {
    const m = Math.max(Math.abs(domain.min), Math.abs(domain.max)) || 1;
    return divergingColor(v / m, theme);
  }
  const span = domain.max - domain.min || 1;
  return sequentialColor((v - domain.min) / span);
}

/** A heading in degrees when it is a usable angle (0 to 360 inclusive), else null. */
export function headingDegrees(heading: number | null | undefined): number | null {
  return typeof heading === "number" && Number.isFinite(heading) && heading >= 0 && heading <= 360 ? heading : null;
}

/**
 * Unit screen vector along a heading from a point (exported for tests). It projects a short step
 * along the heading, so the arrow follows the projection; null when the step has no screen length.
 */
export function headingVector(
  lat: number,
  lon: number,
  heading: number,
  project: (lon: number, lat: number) => [number, number],
): [number, number] | null {
  const rad = (heading * Math.PI) / 180;
  const step = 0.5;
  /* Clamp the origin too: a pin past 89.9 degrees would otherwise step "north" toward the pole and point south. */
  const fromLat = Math.max(-89.9, Math.min(89.9, lat));
  const toLat = Math.max(-89.9, Math.min(89.9, fromLat + Math.cos(rad) * step));
  const toLon = lon + (Math.sin(rad) * step) / Math.max(Math.cos((fromLat * Math.PI) / 180), 0.05);
  const [x0, y0] = project(lon, fromLat);
  const [x1, y1] = project(toLon, toLat);
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  return len < 1e-9 ? null : [dx / len, dy / len];
}

/** Arrow outside a pin of radius r, pointing along the unit vector dir (a shaft and two barbs). */
function drawHeadingArrow(ctx: CanvasRenderingContext2D, x: number, y: number, dir: [number, number], r: number, color: string): void {
  const [ux, uy] = dir;
  const bx = x + ux * (r + 2);
  const by = y + uy * (r + 2);
  const tx = x + ux * (r + 9);
  const ty = y + uy * (r + 9);
  const back = Math.atan2(uy, ux) + Math.PI;
  ctx.beginPath();
  ctx.moveTo(bx, by);
  ctx.lineTo(tx, ty);
  for (const side of [-0.5, 0.5]) {
    ctx.moveTo(tx, ty);
    ctx.lineTo(tx + Math.cos(back + side) * 4, ty + Math.sin(back + side) * 4);
  }
  ctx.lineCap = "round";
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = color;
  ctx.stroke();
}

/** Grid clustering of projected markers (exported for tests). */
export function clusterPoints<T extends { x: number; y: number }>(points: T[], cell: number): { x: number; y: number; items: T[] }[] {
  const buckets = new Map<string, T[]>();
  for (const p of points) {
    const key = `${Math.floor(p.x / cell)}:${Math.floor(p.y / cell)}`;
    const list = buckets.get(key);
    if (list) list.push(p);
    else buckets.set(key, [p]);
  }
  return Array.from(buckets.values()).map((items) => ({
    x: items.reduce((s, p) => s + p.x, 0) / items.length,
    y: items.reduce((s, p) => s + p.y, 0) / items.length,
    items,
  }));
}

export function WorldMap({
  values,
  keyBy = "iso3",
  scale = "sequential",
  domain,
  valueFormat,
  valueLabel = "Value",
  markers = [],
  categoryColors,
  projection = "naturalEarth",
  antarctica = false,
  highlight = null,
  onSelectCountry,
  onSelectMarker,
  trail,
  trailColor,
  drawMode = null,
  onAreaDrawn,
  areaShape,
  title,
  subtitle,
  controls,
  height = 360,
  fill = false,
  source,
  asOf,
  note,
  exportName,
  emptyText,
  testId,
}: WorldMapProps) {
  const theme = useVizTheme();
  const [view, setView] = useState<View>(RESET);
  const [hover, setHover] = useState<{ x: number; y: number; rows: TooltipRow[]; title: string } | null>(null);
  const [hoverKey, setHoverKey] = useState<string | null>(null);
  const dragRef = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const [sketch, setSketch] = useState<MapArea | null>(null);
  const drawStartRef = useRef<{ x: number; y: number; lat: number; lon: number } | null>(null);
  useEffect(() => {
    if (!drawMode) {
      drawStartRef.current = null;
      setSketch(null);
    }
  }, [drawMode]);
  const pathsRef = useRef<{ key: string | null; country: Country; path: Path2D | null }[]>([]);
  const markerHitsRef = useRef<{ x: number; y: number; r: number; items: MapMarker[] }[]>([]);

  const countries = useMemo(() => worldCountries().filter((c) => antarctica || c.iso3 !== "ATA"), [antarctica]);

  const normValues = useMemo(() => {
    const out = new Map<string, number>();
    if (!values) return out;
    for (const [k, v] of Object.entries(values)) {
      if (typeof v === "number" && Number.isFinite(v)) out.set(normalizeCountryKey(k, keyBy), v);
    }
    return out;
  }, [values, keyBy]);

  const valueDomain = useMemo(() => {
    if (domain) return domain;
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (const v of normValues.values()) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return Number.isFinite(min) ? { min, max } : { min: 0, max: 1 };
  }, [domain, normValues]);

  const validMarkers = useMemo(
    () => markers.filter((m) => Number.isFinite(m.lat) && Number.isFinite(m.lon) && Math.abs(m.lat) <= 90),
    [markers],
  );
  const categories = useMemo(() => {
    const seen: string[] = [];
    for (const m of validMarkers) if (m.category && !seen.includes(m.category)) seen.push(m.category);
    return seen;
  }, [validMarkers]);
  const colorFor = useCallback(
    (m: MapMarker) =>
      m.color ??
      (m.category ? (categoryColors?.[m.category] ?? seriesColor(theme, categories.indexOf(m.category))) : theme.accent),
    [categoryColors, categories, theme],
  );
  const maxMarkerValue = useMemo(
    () => validMarkers.reduce((mx, m) => (typeof m.value === "number" && Number.isFinite(m.value) ? Math.max(mx, Math.abs(m.value)) : mx), 0),
    [validMarkers],
  );

  const paint = useCallback(
    (ctx: CanvasRenderingContext2D, size: { width: number; height: number }) => {
      const proj = fitWorld(size.width, size.height, projection, { antarctica, ...view });
      const canPath = typeof Path2D !== "undefined";
      const paths: typeof pathsRef.current = [];
      /* ocean-less, calm: countries on the surface, thin separators */
      for (const c of countries) {
        const key = countryKey(c, keyBy);
        const path = canPath ? new Path2D() : null;
        for (const poly of c.polygons) {
          for (const raw of poly) {
            const { ring, offsets } = unwrapRing(raw);
            for (const off of offsets) {
              ring.forEach(([lon, lat], i) => {
                const [x, y] = proj.project(lon + off, lat);
                if (path) {
                  if (i === 0) path.moveTo(x, y);
                  else path.lineTo(x, y);
                }
              });
              path?.closePath();
            }
          }
        }
        const v = key != null ? normValues.get(key) : undefined;
        const isHi = key != null && (key === hoverKey || key === highlight);
        if (path) {
          ctx.fillStyle = v != null ? choroplethColor(v, scale, valueDomain, theme) : withAlpha(theme.text, 0.07);
          ctx.fill(path, "evenodd");
          ctx.strokeStyle = isHi ? theme.text : withAlpha(theme.bg, 0.9);
          ctx.lineWidth = isHi ? 1.4 : 0.6;
          ctx.stroke(path);
        }
        paths.push({ key, country: c, path });
      }
      pathsRef.current = paths;

      /* drawn areas: a chosen shape, and the sketch while a drag is in progress */
      for (const area of [areaShape, sketch]) {
        if (!area) continue;
        const ring = drawableAreaRing(area);
        if (ring.length < 3) continue;
        const dashed = area === sketch;
        ctx.save();
        ctx.setLineDash(dashed ? [4, 3] : []);
        for (const off of [-360, 0, 360]) {
          ctx.beginPath();
          ring.forEach(([lon, lat], i) => {
            const [x, y] = proj.project(lon + off, lat);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          });
          ctx.closePath();
          ctx.fillStyle = withAlpha(theme.accent, 0.14);
          ctx.fill();
          ctx.strokeStyle = theme.accent;
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
        ctx.restore();
      }

      /* trail: one polyline, unwrapped across the antimeridian and drawn at the three wraps */
      const trailPts = unwrapTrail(trail ?? []);
      if (trailPts.length >= 2) {
        ctx.save();
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        ctx.strokeStyle = withAlpha(trailColor ?? theme.accent, 0.85);
        ctx.lineWidth = 1.6;
        for (const off of [-360, 0, 360]) {
          ctx.beginPath();
          trailPts.forEach(([lon, lat], i) => {
            const [x, y] = proj.project(lon + off, lat);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          });
          ctx.stroke();
        }
        const [lastLon, lastLat] = trailPts[trailPts.length - 1];
        const [lx, ly] = proj.project(lastLon, lastLat);
        ctx.fillStyle = trailColor ?? theme.accent;
        ctx.beginPath();
        ctx.arc(lx, ly, 3, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      /* markers, clustered when dense at the current zoom */
      const projected = validMarkers.map((m) => {
        const [x, y] = proj.project(m.lon, m.lat);
        return { x, y, m };
      });
      const cell = validMarkers.length > 250 && view.zoom < 4 ? 22 : 0;
      const groups = cell ? clusterPoints(projected, cell) : projected.map((p) => ({ x: p.x, y: p.y, items: [p] }));
      const hits: typeof markerHitsRef.current = [];
      setFont(ctx, theme, 10);
      for (const g of groups) {
        const items = g.items.map((p) => p.m);
        let r: number;
        if (items.length > 1) r = Math.min(18, 5 + Math.sqrt(items.length) * 1.6);
        else {
          const v = items[0].value;
          r = typeof v === "number" && Number.isFinite(v) && maxMarkerValue > 0 ? 2.5 + 9 * Math.sqrt(Math.abs(v) / maxMarkerValue) : 3.5;
        }
        const color = items.length > 1 ? theme.accent : colorFor(items[0]);
        ctx.beginPath();
        ctx.arc(g.x, g.y, r, 0, Math.PI * 2);
        ctx.fillStyle = withAlpha(color, items.length > 1 ? 0.55 : 0.75);
        ctx.fill();
        ctx.strokeStyle = withAlpha(theme.bg, 0.9);
        ctx.lineWidth = 1;
        ctx.stroke();
        if (items.length === 1) {
          const heading = headingDegrees(items[0].heading);
          const dir = heading == null ? null : headingVector(items[0].lat, items[0].lon, heading, (lo, la) => proj.project(lo, la));
          if (dir) drawHeadingArrow(ctx, g.x, g.y, dir, r, withAlpha(theme.text, 0.9));
        }
        if (items.length > 1) {
          ctx.fillStyle = theme.text;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(String(items.length), g.x, g.y);
        }
        hits.push({ x: g.x, y: g.y, r: Math.max(r, 5), items });
      }
      markerHitsRef.current = hits;
    },
    [antarctica, areaShape, colorFor, countries, highlight, hoverKey, keyBy, maxMarkerValue, normValues, projection, scale, sketch, theme, trail, trailColor, validMarkers, valueDomain, view],
  );

  const { hostRef, canvasRef, size } = useCanvas(paint, [paint]);

  const pick = useCallback(
    (x: number, y: number): { marker?: (typeof markerHitsRef.current)[number]; country?: (typeof pathsRef.current)[number] } => {
      for (let i = markerHitsRef.current.length - 1; i >= 0; i--) {
        const h = markerHitsRef.current[i];
        if ((h.x - x) ** 2 + (h.y - y) ** 2 <= h.r * h.r) return { marker: h };
      }
      const ctx = canvasRef.current?.getContext?.("2d");
      if (!ctx) return {};
      for (const p of pathsRef.current) {
        if (p.path && ctx.isPointInPath(p.path, x * (window.devicePixelRatio || 1), y * (window.devicePixelRatio || 1), "evenodd")) {
          return { country: p };
        }
      }
      return {};
    },
    [canvasRef],
  );

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const host = hostRef.current;
    if (!host) return;
    const { x, y } = localPoint(e, host);
    const start = drawStartRef.current;
    if (drawMode && start) {
      if (Math.abs(x - start.x) + Math.abs(y - start.y) > 2) {
        const [lon, lat] = projectionNow().unproject(x, y);
        setSketch(shapeFromDrag(drawMode, start, lat, lon));
      }
      setHover(null);
      return;
    }
    const drag = dragRef.current;
    if (drag) {
      const dx = x - drag.x;
      const dy = y - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true;
      dragRef.current = { x, y, moved: drag.moved };
      setView((v) => ({ ...v, panX: v.panX + dx, panY: v.panY + dy }));
      setHover(null);
      return;
    }
    const hit = pick(x, y);
    if (hit.marker) {
      const items = hit.marker.items;
      setHoverKey(null);
      setHover({
        x,
        y,
        title: items.length > 1 ? `${items.length} events` : items[0].label,
        rows:
          items.length > 1
            ? items.slice(0, 6).map((m) => ({ label: m.label, value: m.category ?? "", color: colorFor(m) }))
            : [
                ...(items[0].category ? [{ label: "Type", value: items[0].category, color: colorFor(items[0]) }] : []),
                ...(typeof items[0].value === "number" && Number.isFinite(items[0].value)
                  ? [{ label: "Value", value: formatCompact(items[0].value) }]
                  : []),
                ...(items[0].detail ?? []).map((d) => ({ label: d, value: "" })),
              ],
      });
      return;
    }
    if (hit.country) {
      const key = hit.country.key;
      const v = key != null ? normValues.get(key) : undefined;
      setHoverKey(key);
      setHover({
        x,
        y,
        title: hit.country.country.name,
        rows: [{ label: valueLabel, value: v != null ? fmtValue(v, valueFormat) : "no data" }],
      });
      return;
    }
    setHoverKey(null);
    setHover(null);
  };

  const projectionNow = () => fitWorld(size.width, size.height, projection, { antarctica, ...view });

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    const host = hostRef.current;
    if (!host) return;
    const { x, y } = localPoint(e, host);
    if (drawMode) {
      const [lon, lat] = projectionNow().unproject(x, y);
      drawStartRef.current = { x, y, lat, lon };
      setHover(null);
      host.setPointerCapture?.(e.pointerId);
      return;
    }
    dragRef.current = { x, y, moved: false };
    host.setPointerCapture?.(e.pointerId);
  };

  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const host = hostRef.current;
    const start = drawStartRef.current;
    if (start) {
      drawStartRef.current = null;
      setSketch(null);
      if (!host) return;
      const { x, y } = localPoint(e, host);
      if (Math.abs(x - start.x) + Math.abs(y - start.y) <= 2) return;
      const [lon, lat] = projectionNow().unproject(x, y);
      onAreaDrawn?.(shapeFromDrag(drawMode ?? "rect", start, lat, lon));
      return;
    }
    const drag = dragRef.current;
    dragRef.current = null;
    if (!host || !drag || drag.moved) return;
    const { x, y } = localPoint(e, host);
    const hit = pick(x, y);
    if (hit.marker && onSelectMarker && hit.marker.items.length === 1) onSelectMarker(hit.marker.items[0].id);
    else if (hit.marker && hit.marker.items.length > 1) {
      /* zoom into a cluster */
      setView((v) => zoomAt(v, x, y, size.width, size.height, 2));
    } else if (hit.country?.key && onSelectCountry) onSelectCountry(hit.country.key, hit.country.country);
  };

  const onWheel = (e: WheelEvent<HTMLDivElement>) => {
    const host = hostRef.current;
    if (!host) return;
    const { x, y } = localPoint(e, host);
    setView((v) => zoomAt(v, x, y, size.width, size.height, e.deltaY < 0 ? 1.25 : 0.8));
  };

  const hasData = normValues.size > 0 || validMarkers.length > 0;
  const legend: LegendItem[] = categories.map((c, i) => ({
    id: c,
    label: c,
    color: categoryColors?.[c] ?? seriesColor(theme, i),
  }));

  const exportCsv = exportName
    ? () => {
        const rows: unknown[][] = [];
        for (const c of countries) {
          const key = countryKey(c, keyBy);
          const v = key != null ? normValues.get(key) : undefined;
          if (v != null) rows.push(["country", c.name, c.iso3 ?? "", "", "", v]);
        }
        for (const m of validMarkers) rows.push(["marker", m.label, m.category ?? "", m.lat, m.lon, m.value ?? ""]);
        downloadCsv(exportName, ["kind", "name", "code_or_category", "lat", "lon", "value"], rows, { source, asOf });
      }
    : undefined;

  return (
    <VizFrame
      title={title}
      subtitle={subtitle}
      controls={
        <>
          {controls}
          {(view.zoom !== 1 || view.panX !== 0 || view.panY !== 0) && (
            <button type="button" className="viz-btn" onClick={() => setView(RESET)} title="Reset zoom">
              Reset
            </button>
          )}
        </>
      }
      legend={legend.length > 0 ? legend : undefined}
      onExportCsv={exportCsv}
      onExportPng={exportName ? () => downloadCanvasPng(canvasRef.current, exportName) : undefined}
      source={source}
      asOf={asOf}
      note={note}
      height={height}
      fill={fill}
      testId={testId}
    >
      <div
        ref={hostRef}
        className="viz-host"
        role="img"
        aria-label={typeof title === "string" ? `${title} — world map` : "World map"}
        onPointerMove={onPointerMove}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerLeave={() => {
          dragRef.current = null;
          if (!drawStartRef.current) setSketch(null);
          setHover(null);
          setHoverKey(null);
        }}
        onWheel={onWheel}
        onDoubleClick={() => setView(RESET)}
        style={drawMode ? { cursor: "crosshair" } : undefined}
      >
        <canvas ref={canvasRef} className="viz-canvas" />
        {!hasData && <VizEmpty>{emptyText ?? "No country values or locations to plot."}</VizEmpty>}
        {hover && (
          <VizTooltip x={hover.x} y={hover.y} hostWidth={size.width} hostHeight={size.height} title={hover.title} rows={hover.rows} />
        )}
      </div>
      {normValues.size > 0 && (
        <MapColorBar scale={scale} domain={valueDomain} theme={theme} format={valueFormat} label={valueLabel} />
      )}
    </VizFrame>
  );
}

/**
 * The shape a drag from `start` to (lat, lon) describes: a rectangle between the two corners, or a
 * circle centred on the press with its radius to the release point (exported for tests).
 */
export function shapeFromDrag(
  mode: "rect" | "circle",
  start: { lat: number; lon: number },
  lat: number,
  lon: number,
): MapArea {
  if (mode === "circle") {
    return { kind: "circle", lat: start.lat, lon: start.lon, radiusKm: haversineKm(start.lat, start.lon, lat, lon) };
  }
  return rectFromCorners(start.lat, start.lon, lat, lon);
}

/** Zoom by `factor` keeping the point (x, y) fixed (exported for tests). */
export function zoomAt(v: View, x: number, y: number, width: number, height: number, factor: number): View {
  const zoom = Math.max(1, Math.min(24, v.zoom * factor));
  const k = zoom / v.zoom;
  if (k === 1) return v;
  const cx = width / 2 + v.panX;
  const cy = height / 2 + v.panY;
  const panX = v.panX + (x - cx) * (1 - k);
  const panY = v.panY + (y - cy) * (1 - k);
  return zoom === 1 ? RESET : { zoom, panX, panY };
}

function MapColorBar({
  scale,
  domain,
  theme,
  format,
  label,
}: {
  scale: "sequential" | "diverging";
  domain: { min: number; max: number };
  theme: VizTheme;
  format: WorldMapProps["valueFormat"];
  label: string;
}) {
  const stops = [0, 0.25, 0.5, 0.75, 1].map((t) => {
    const v = scale === "diverging" ? -1 + 2 * t : t;
    return scale === "diverging" ? divergingColor(v, theme) : sequentialColor(t);
  });
  const m = Math.max(Math.abs(domain.min), Math.abs(domain.max));
  const lo = scale === "diverging" ? -m : domain.min;
  const hi = scale === "diverging" ? m : domain.max;
  return (
    <div className="viz-colorbar" aria-label={`${label} colour scale`}>
      <span>{fmtValue(lo, format)}</span>
      <span className="viz-colorbar__ramp" style={{ background: `linear-gradient(90deg, ${stops.join(", ")})` }} />
      <span>{fmtValue(hi, format)}</span>
    </div>
  );
}
