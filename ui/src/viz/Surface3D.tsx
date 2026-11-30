/**
 * showMe viz kit — 3D volatility / yield / Greeks surface.
 *
 * Drag to rotate, wheel to zoom, double-click to reset, arrow keys when focused,
 * Iso / Top / Front / Side presets, a wireframe toggle, a colour bar with the real
 * z range, a box with ticks and axis titles, and a hover readout that names the
 * grid cell under the pointer. Gaps (null z) are never drawn as zeros.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { setFont } from "./axes";
import { downloadCanvasPng, downloadCsv, fileSlug } from "./export";
import { colorBarLabels, formatAxisValue, formatSurfaceValue, rampCss, rampGradient, zRampIndex } from "./surface-math";
import {
  BOX_EDGES,
  VIEW_PRESETS,
  axisCube,
  axisTicks,
  backCorner,
  buildQuads,
  clampCamera,
  layoutFor,
  nearestCorner,
  pickQuad,
  prepareSurface,
  projectGrid,
  projectPoint,
  surfaceCsv,
  surfaceProblem,
  type CubePoint,
  type Layout,
  type Projected,
  type SurfaceCamera,
  type SurfaceData,
  type SurfaceModel,
  type SurfaceQuads,
  type ViewPreset,
} from "./surface-math";
import { Segmented, VizEmpty, VizFrame, VizTooltip, type SegmentedOption, type TooltipRow } from "./VizFrame";
import { localPoint, useCanvas, type CanvasSize } from "./useCanvas";
import { withAlpha, type VizTheme, useVizTheme } from "./theme";
import type { SurfaceSelection } from "./SurfaceView";
import "./Surface3D.css";

export interface Surface3DProps {
  data: SurfaceData;
  /** Plot body height in px. */
  height?: number;
  title?: ReactNode;
  subtitle?: ReactNode;
  /** Extra controls placed before the view presets (e.g. a 3D / Heat / Lines switch). */
  controls?: ReactNode;
  source?: string | null;
  asOf?: string | null;
  note?: ReactNode;
  /** When set, the frame offers CSV (full grid) and PNG downloads named from this. */
  exportName?: string;
  /** Overrides the reason shown when nothing can be drawn. */
  emptyText?: string;
  testId?: string;
  initialView?: ViewPreset;
  /** Grid cell picked in another view; its vertex is ringed here so the pick survives the switch. */
  selected?: SurfaceSelection | null;
  /** Called with the grid cell under a click (a drag does not select). Picking it again clears it in the parent. */
  onSelect?: (cell: SurfaceSelection) => void;
}

/**
 * Vertex id (iy * cols + ix) of a picked grid cell, or -1 when there is none,
 * it is out of range, or it is a gap (no value to ring).
 */
export function selectedVertex(
  data: SurfaceData,
  model: SurfaceModel | null,
  sel: SurfaceSelection | null | undefined,
): number {
  if (!model || !sel) return -1;
  const { iy, ix } = sel;
  if (!Number.isInteger(iy) || !Number.isInteger(ix)) return -1;
  if (iy < 0 || ix < 0 || iy >= data.y.length || ix >= data.x.length) return -1;
  const v = iy * model.cols + ix;
  return model.valid[v] === 1 ? v : -1;
}

/** Grid cell of a vertex id, the inverse of the vertex numbering used by the model. */
export function cellOfVertex(vertex: number, cols: number): SurfaceSelection {
  return { iy: Math.floor(vertex / cols), ix: vertex % cols };
}

const PRESET_OPTIONS: SegmentedOption<ViewPreset | "">[] = [
  { id: "iso", label: "Iso", title: "Isometric view" },
  { id: "top", label: "Top", title: "Looking down on the grid" },
  { id: "front", label: "Front", title: "Level view along the y axis" },
  { id: "side", label: "Side", title: "Level view along the x axis" },
];

const GRADIENT_CSS = rampGradient();

const DRAG_YAW = 0.012;
const DRAG_PITCH = 0.01;
const KEY_STEP = 0.08;
/** Pointer travel in px (Manhattan) above which a press is a drag, not a click. */
const DRAG_SLOP_PX = 4;
const WHEEL_RATE = 0.0015;

/** Colour bar with the surface's real z extremes. */
export function ColorBar({ min, max }: { min: string; max: string }) {
  return (
    <div className="surface-cbar" aria-hidden="true">
      <div className="surface-cbar__ramp" style={{ background: GRADIENT_CSS }} />
      <div className="surface-cbar__labels">
        <span>{max}</span>
        <span>{min}</span>
      </div>
    </div>
  );
}

interface HoverState {
  /** First vertex id of the hovered quad: a stable identity across repaints. */
  quad: number;
  /** Vertex id of the corner nearest the pointer. */
  vertex: number;
  px: number;
  py: number;
}

interface FrameCache {
  quads: SurfaceQuads;
  proj: Projected;
}

interface Scene {
  model: SurfaceModel;
  data: SurfaceData;
  cam: SurfaceCamera;
  layout: Layout;
  proj: Projected;
  quads: SurfaceQuads;
  wire: boolean;
  hoverQuad: number;
  /** Vertex id of the picked grid cell, or -1. */
  selVertex: number;
  theme: VizTheme;
}

function drawScene(ctx: CanvasRenderingContext2D, s: Scene): void {
  const { model, data, cam, layout, proj, quads, theme, selVertex } = s;
  const { bounds } = model;
  const back = backCorner(cam);
  const at = (c: CubePoint) => projectPoint(c[0], c[1], c[2], cam, layout);
  const seg = (a: CubePoint, b: CubePoint) => {
    const pa = at(a);
    const pb = at(b);
    ctx.beginPath();
    ctx.moveTo(pa.sx, pa.sy);
    ctx.lineTo(pb.sx, pb.sy);
    ctx.stroke();
  };

  /* Floor grid at the ticks of both horizontal axes, then the full box. */
  ctx.lineWidth = 1;
  ctx.strokeStyle = theme.grid;
  for (const t of axisTicks(data, bounds, "x")) {
    const cx = axisCube(t.value, bounds, "x");
    seg([cx, -1, -1], [cx, -1, 1]);
  }
  for (const t of axisTicks(data, bounds, "y")) {
    const cz = axisCube(t.value, bounds, "y");
    seg([-1, -1, cz], [1, -1, cz]);
  }
  ctx.strokeStyle = withAlpha(theme.text, 0.18);
  for (const [a, b] of BOX_EDGES) seg(a, b);

  /* Surface, painted farthest first. Wireframe strokes the mesh only. */
  const edge = withAlpha(theme.bg, 0.35);
  for (let k = 0; k < quads.count; k++) {
    const q = quads.order[k];
    const base = q * 4;
    ctx.beginPath();
    for (let e = 0; e < 4; e++) {
      const v = quads.verts[base + e];
      if (e === 0) ctx.moveTo(proj.data[v * 6], proj.data[v * 6 + 1]);
      else ctx.lineTo(proj.data[v * 6], proj.data[v * 6 + 1]);
    }
    ctx.closePath();
    const idx = zRampIndex(quads.value[q], model.colorZ);
    if (s.wire) {
      ctx.strokeStyle = rampCss(idx);
      ctx.lineWidth = 1;
      ctx.stroke();
    } else {
      ctx.fillStyle = rampCss(idx, quads.shade[q]);
      ctx.fill();
      ctx.strokeStyle = edge;
      ctx.lineWidth = 0.5;
      ctx.stroke();
    }
  }

  /* Highlight the hovered cell. */
  if (s.hoverQuad >= 0) {
    for (let k = 0; k < quads.count; k++) {
      if (quads.verts[k * 4] !== s.hoverQuad) continue;
      ctx.beginPath();
      for (let e = 0; e < 4; e++) {
        const v = quads.verts[k * 4 + e];
        if (e === 0) ctx.moveTo(proj.data[v * 6], proj.data[v * 6 + 1]);
        else ctx.lineTo(proj.data[v * 6], proj.data[v * 6 + 1]);
      }
      ctx.closePath();
      ctx.strokeStyle = theme.text;
      ctx.lineWidth = 2;
      ctx.stroke();
      break;
    }
  }

  /* The cell picked in another view: an accent ring on its projected vertex. */
  if (selVertex >= 0) {
    const sx = proj.data[selVertex * 6];
    const sy = proj.data[selVertex * 6 + 1];
    if (Number.isFinite(sx) && Number.isFinite(sy)) {
      ctx.beginPath();
      ctx.arc(sx, sy, 6, 0, Math.PI * 2);
      ctx.strokeStyle = theme.accent;
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }

  /* The three axis edges meet at the floor corner farthest from the viewer. */
  const cxC = back.x;
  const czC = back.z;
  const xa: CubePoint = [cxC, -1, czC];
  const xb: CubePoint = [-cxC, -1, czC];
  const za: CubePoint = [cxC, -1, -czC];
  const va: CubePoint = [cxC, 1, czC];
  ctx.strokeStyle = withAlpha(theme.text, 0.5);
  ctx.lineWidth = 1;
  seg(xa, xb);
  seg(xa, za);
  seg(xa, va);

  setFont(ctx, theme, 10);
  ctx.fillStyle = theme.textMute;
  ctx.textBaseline = "top";
  ctx.textAlign = "center";
  /* Thin x labels that would touch their neighbour (categorical labels can be wide). */
  let lastRight = Number.NEGATIVE_INFINITY;
  for (const t of axisTicks(data, bounds, "x")) {
    const p = at([axisCube(t.value, bounds, "x"), -1, czC]);
    const w = ctx.measureText(t.label).width;
    if (p.sx - w / 2 < lastRight + 6) continue;
    lastRight = p.sx + w / 2;
    ctx.fillText(t.label, p.sx, p.sy + 6);
  }
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  for (const t of axisTicks(data, bounds, "y")) {
    const p = at([cxC, -1, axisCube(t.value, bounds, "y")]);
    ctx.fillText(t.label, p.sx + 6, p.sy);
  }
  ctx.textAlign = "right";
  for (const t of axisTicks(data, bounds, "z")) {
    const p = at([cxC, axisCube(t.value, bounds, "z"), czC]);
    ctx.fillText(t.label, p.sx - 6, p.sy);
  }

  const pxa = at(xa);
  const mid = (a: { sx: number; sy: number }, b: { sx: number; sy: number }) => ({
    x: (a.sx + b.sx) / 2,
    y: (a.sy + b.sy) / 2,
  });
  setFont(ctx, theme, 10, false);
  ctx.fillStyle = theme.text;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const xm = mid(pxa, at(xb));
  ctx.fillText(data.xLabel, xm.x, xm.y + 22);
  const zm = mid(pxa, at(za));
  ctx.fillText(data.yLabel, zm.x, zm.y + 22);
  const vm = mid(pxa, at(va));
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  ctx.fillText(data.zLabel, vm.x - 46, vm.y);
}

function tooltipRows(data: SurfaceData, vertex: number): TooltipRow[] {
  const cols = data.x.length;
  const iy = Math.floor(vertex / cols);
  const ix = vertex % cols;
  const xText = data.xTickLabels?.[ix] ?? formatAxisValue(data.x[ix]);
  const yText = data.yTickLabels?.[iy] ?? formatAxisValue(data.y[iy]);
  const row = data.z[iy];
  const zValue = row ? row[ix] : null;
  return [
    { label: data.xLabel, value: xText },
    { label: data.yLabel, value: yText },
    { label: data.zLabel, value: formatSurfaceValue(zValue, data.zFormat) },
  ];
}

export function Surface3D({
  data,
  height = 320,
  title,
  subtitle,
  controls,
  source,
  asOf,
  note,
  exportName,
  emptyText,
  testId,
  initialView = "iso",
  selected,
  onSelect,
}: Surface3DProps) {
  const theme = useVizTheme();
  const problem = useMemo(() => surfaceProblem(data), [data]);
  const model = useMemo(() => (problem ? null : prepareSurface(data)), [data, problem]);
  const emptyReason = problem ?? (model ? null : "No finite values to draw.");
  const showEmpty = emptyReason != null;
  const selVertex = selectedVertex(data, model, selected);

  const [camera, setCamera] = useState<SurfaceCamera>(() => VIEW_PRESETS[initialView]);
  const [preset, setPreset] = useState<ViewPreset | null>(initialView);
  const [wire, setWire] = useState(false);
  const [hover, setHover] = useState<HoverState | null>(null);
  const drag = useRef<{ x: number; y: number; az: number; el: number } | null>(null);
  const cache = useRef<FrameCache | null>(null);
  const projBuffer = useRef<Projected | undefined>(undefined);
  /* The vertex under the pointer at press time, and whether the press became a drag. */
  const pressVertex = useRef(-1);
  const dragged = useRef(false);

  useEffect(() => {
    setHover(null);
  }, [data]);

  const hoverQuad = hover?.quad ?? -1;

  const { hostRef, canvasRef, size } = useCanvas(
    (ctx: CanvasRenderingContext2D, s: CanvasSize) => {
      if (!model) {
        cache.current = null;
        return;
      }
      const layout = layoutFor(s.width, s.height, camera);
      const proj = projectGrid(model, camera, layout, projBuffer.current);
      projBuffer.current = proj;
      const quads = buildQuads(model, proj, undefined, cache.current?.quads);
      cache.current = { quads, proj };
      drawScene(ctx, { model, data, cam: camera, layout, proj, quads, wire, hoverQuad, selVertex, theme });
    },
    [model, data, camera, wire, hoverQuad, selVertex, theme],
  );

  const applyPreset = useCallback((id: ViewPreset) => {
    setCamera(VIEW_PRESETS[id]);
    setPreset(id);
  }, []);

  const nudge = useCallback((change: (c: SurfaceCamera) => SurfaceCamera) => {
    setCamera((prev) => clampCamera(change(prev)));
    setPreset(null);
  }, []);

  /* Wheel zoom needs a non-passive listener so the page does not scroll under the chart. */
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !model) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      nudge((c) => ({ ...c, zoom: c.zoom * Math.exp(-e.deltaY * WHEEL_RATE) }));
    };
    host.addEventListener("wheel", onWheel, { passive: false });
    return () => host.removeEventListener("wheel", onWheel);
  }, [hostRef, model, nudge]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !model) return;
    drag.current = { x: e.clientX, y: e.clientY, az: camera.azimuth, el: camera.elevation };
    dragged.current = false;
    /* The vertex under the press, read from the last frame, so a plain click picks it. */
    const frame = cache.current;
    if (frame) {
      const p = localPoint(e, e.currentTarget);
      const q = pickQuad(frame.quads, frame.proj, p.x, p.y);
      pressVertex.current = q < 0 ? -1 : nearestCorner(frame.quads, frame.proj, q, p.x, p.y);
    } else {
      pressVertex.current = -1;
    }
    setHover(null);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (d) {
      const dx = e.clientX - d.x;
      const dy = e.clientY - d.y;
      if (Math.abs(dx) + Math.abs(dy) > DRAG_SLOP_PX) dragged.current = true;
      nudge((c) => ({ ...c, azimuth: d.az + dx * DRAG_YAW, elevation: d.el + dy * DRAG_PITCH }));
      return;
    }
    const frame = cache.current;
    if (!frame || !model) return;
    const p = localPoint(e, e.currentTarget);
    const q = pickQuad(frame.quads, frame.proj, p.x, p.y);
    if (q < 0) {
      setHover(null);
      return;
    }
    const vertex = nearestCorner(frame.quads, frame.proj, q, p.x, p.y);
    setHover({ quad: frame.quads.verts[q * 4], vertex, px: p.x, py: p.y });
  };

  const endDrag = () => {
    drag.current = null;
  };

  /* A click (not a drag) on a vertex picks its grid cell; the parent toggles it. */
  const onClickSurface = () => {
    if (dragged.current || !model || !onSelect || pressVertex.current < 0) return;
    onSelect(cellOfVertex(pressVertex.current, model.cols));
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!model) return;
    switch (e.key) {
      case "ArrowLeft":
        nudge((c) => ({ ...c, azimuth: c.azimuth - KEY_STEP }));
        break;
      case "ArrowRight":
        nudge((c) => ({ ...c, azimuth: c.azimuth + KEY_STEP }));
        break;
      case "ArrowUp":
        nudge((c) => ({ ...c, elevation: c.elevation + KEY_STEP }));
        break;
      case "ArrowDown":
        nudge((c) => ({ ...c, elevation: c.elevation - KEY_STEP }));
        break;
      case "+":
      case "=":
        nudge((c) => ({ ...c, zoom: c.zoom * 1.1 }));
        break;
      case "-":
      case "_":
        nudge((c) => ({ ...c, zoom: c.zoom / 1.1 }));
        break;
      case "0":
      case "r":
      case "Home":
        applyPreset(initialView);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const exportCsv = () => {
    if (!model || !exportName) return;
    const csv = surfaceCsv(data);
    downloadCsv(fileSlug(exportName, "surface"), csv.header, csv.rows, { source, asOf, note: csv.note });
  };

  const exportPng = () => {
    if (!exportName) return;
    downloadCanvasPng(canvasRef.current, fileSlug(exportName, "3d"));
  };

  const zLabels = model ? colorBarLabels(model, data.zFormat) : { min: "", max: "" };
  const zMinText = zLabels.min;
  const zMaxText = zLabels.max;
  const ariaLabel = model
    ? `3D surface of ${data.zLabel} by ${data.yLabel} and ${data.xLabel}, ${model.cols} by ${model.rows} grid`
    : `3D surface: ${emptyText ?? emptyReason ?? ""}`;
  const hoverRows = hover && model ? tooltipRows(data, hover.vertex) : null;

  const presetControl = (
    <Segmented<ViewPreset | "">
      options={PRESET_OPTIONS}
      value={preset ?? ""}
      onChange={(id) => {
        if (id !== "") applyPreset(id);
      }}
      ariaLabel="View preset"
    />
  );

  return (
    <VizFrame
      title={title}
      subtitle={subtitle}
      controls={
        <>
          {controls}
          {presetControl}
          <button
            type="button"
            className="viz-btn"
            aria-pressed={wire}
            title="Show the mesh only"
            onClick={() => setWire((w) => !w)}
          >
            Wire
          </button>
        </>
      }
      onExportCsv={exportName && model ? exportCsv : undefined}
      onExportPng={exportName && model ? exportPng : undefined}
      source={source}
      asOf={asOf}
      note={note}
      height={height}
      testId={testId}
    >
      <div
        ref={hostRef}
        className="viz-host surface-host"
        role="img"
        aria-label={ariaLabel}
        tabIndex={showEmpty ? -1 : 0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onClick={onClickSurface}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={() => {
          endDrag();
          setHover(null);
        }}
        onDoubleClick={() => applyPreset(initialView)}
        onKeyDown={onKeyDown}
      >
        <canvas ref={canvasRef} className="viz-canvas" style={showEmpty ? { display: "none" } : undefined} />
        {showEmpty && <VizEmpty>{emptyText ?? emptyReason}</VizEmpty>}
        {!showEmpty && model && <ColorBar min={zMinText} max={zMaxText} />}
        {!showEmpty && hover && hoverRows && (
          <VizTooltip
            x={hover.px}
            y={hover.py}
            hostWidth={size.width}
            hostHeight={size.height}
            rows={hoverRows}
          />
        )}
      </div>
    </VizFrame>
  );
}
