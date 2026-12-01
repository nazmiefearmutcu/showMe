/**
 * showMe viz kit — shared, theme-aware canvas charts.
 *
 * Foundation: theme bridge and colour ramps, number / time formatting with
 * per-axis units, scales and ticks, a DPR-aware canvas hook, axis painting,
 * CSV / PNG export and the VizFrame layout. Components: TimeSeriesChart,
 * BarChart, Heatmap, Histogram, DepthChart, TradeTape, Treemap, Donut,
 * Surface3D / SurfaceView, NetworkGraph, ChordDiagram and WorldMap.
 *
 * Pure layout modules are re-exported selectively: only the helpers panes
 * use, with kit-prefixed names where two modules share a local name.
 */
export * from "./format";
export * from "./ticks";
export * from "./theme";
export * from "./useCanvas";
export * from "./export";
export * from "./axes";
export * from "./VizFrame";

/* time series */
export * from "./TimeSeriesChart";
export {
  normalizeSeries,
  mergedTimes,
  lastFinite,
  type TsPoint,
  type TsSeries,
  type TsBand,
  type TsRefLine,
  type TsMarker,
  type TsValueFormat,
  type TsNormalize,
  type TsKind,
  type TsPreset,
} from "./timeseries";

/* categorical bars */
export * from "./BarChart";
export {
  markerPosition,
  resolveMarkerPosition,
  type BarSeries,
  type BarMarker,
  type BarMode,
  type BarOrientation,
  type ValueFormat as BarValueFormat,
} from "./bars";

/* matrices and distributions */
export * from "./Heatmap";
export * from "./Histogram";
export {
  monthlyReturnsMatrix,
  correlationMatrix,
  pearson,
  heatColor,
  MONTH_LABELS,
  YEAR_COLUMN,
  type Matrix,
  type TimedValue,
  type CorrelationSeries,
  type CorrelationMatrix,
  type HeatScale,
  type HeatDomain,
  type CellLabelMode,
  type ValueFormat as HeatValueFormat,
} from "./heatmap-math";
export * from "./distribution";

/* order book and tape */
export * from "./DepthChart";
export * from "./TradeTape";
export {
  sanitizeBook,
  cumulate,
  midPrice,
  spread,
  spreadBps,
  depthAtBps,
  imbalance,
  type LevelInput,
  type Level,
  type Book,
  type DepthBand,
} from "./depth";

/* part-of-whole */
export * from "./Treemap";
export * from "./Donut";
export {
  squarify,
  layoutTreemap,
  type TreemapNode,
  type ColorFormat as TreemapColorFormat,
} from "./treemap-layout";

/* surfaces */
export * from "./Surface3D";
export * from "./SurfaceView";
export { surfaceCsv, lineSeries, type SurfaceData, type SurfaceZFormat, type ViewPreset } from "./surface-math";

/* networks and flows */
export * from "./NetworkGraph";
export * from "./ChordDiagram";

/* geography */
export * from "./geo";
export * from "./map-shapes";
export * from "./WorldMap";
