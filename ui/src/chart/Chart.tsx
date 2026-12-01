/**
 * showMe chart engine — React shell (milestone 1).
 *
 * Owns: /api/bars fetching (all timeframes incl. 1s for crypto), the
 * close-time timeframe picker, chart-type picker, the searchable indicator
 * picker (multi-select), the open-indicator tab strip with per-instance
 * settings, canvas rendering + interactions (unlimited zoom, price-axis
 * zoom, drag pan, dblclick fit, keyboard), and theme integration (palette
 * resolved from the live CSS variables — every theme works).
 */
import { foldSearchText } from "@/lib/search-fold";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { sidecarFetch } from "@/lib/sidecar";
import { usePaneIsVisible } from "@/lib/pane-visibility";
import { subscribeQuoteMultiplexed } from "@/lib/market-data";
import { useTimezone } from "@/lib/timezone";
import { toast } from "@/lib/toast";
import { Pill } from "@/design-system";
import { copyTextToClipboard } from "@/design-system/clipboard";
import { INDICATORS, indicatorById } from "./indicators";
import { overlayPriceLevels } from "./overlay-levels";
import {
  TIMEFRAMES,
  fallbackIntervalFor,
  intervalSupported,
  liveRefreshMsFor,
  timeframeById,
} from "./timeframes";
import { createPriceScale, createTimeScale } from "./scales";
import {
  drawChart,
  fitPriceToVisible,
  mainPaneBottom,
  normalizeCompareSeries,
  priceMapperFor,
  priceViewportFor,
  visibleBarWindow,
  resolveCssColor,
  resolvePalette,
} from "./renderer";
import {
  DRAWING_TEXT_MAX,
  addDrawing,
  drawToolById,
  drawToolGroups,
  hitTestDrawing,
  hitTestHandle,
  mapDrawingPoints,
  reindexDrawings,
  shiftDrawingIndices,
  stampDrawing,
  stampPoints,
  previewDrawing,
  removeDrawing,
  setDrawingPoint,
} from "./drawings";
import type { DrawPoint, Drawing, DrawingKind, DrawTool, PixelBounds } from "./drawings";
import {
  ALERT_COOLDOWN_MS,
  alertRuleId,
  evaluateAlertRule,
  loadAlertStore,
  saveAlertStore,
} from "./chart-alerts";
import type { AlertFireState, AlertRule } from "./chart-alerts";
import { lastBarObservedIso } from "./chart-asof";
import { clearLayout, loadLayout, saveLayout } from "./chart-layout";
import {
  TIMEZONE_CHOICES,
  loadTimeZone,
  resolveTimeZone,
  saveTimeZone,
  timeZoneBadge,
  timeZoneLabel,
} from "./timezone";
import type { ChartTimeZone } from "./timezone";
import {
  HISTORY_EDGE_BARS,
  HISTORY_MAX_BARS,
  HISTORY_PAGE,
  clampPanRange,
  followShift,
  mergeLatestBars,
  prependOlderBars,
} from "./history";
import type {
  Bar,
  BarsResponse,
  ChartType,
  CompareSeriesInput,
  IndicatorDef,
  IndicatorInstance,
  PositionLine,
  PriceMode,
  ThemePalette,
  Viewport,
} from "./types";
import "@/styles/chart-engine.css";

const PRICE_AXIS_W = 66;
const TIME_AXIS_H = 22;
const DEFAULT_TF = "15m";
const DEFAULT_BARS = 300;
/** Pointer hit radius for selecting an existing drawing (px). */
const DRAW_HIT_TOLERANCE = 6;
/** Compare-line palette tokens; resolved against the live theme at paint. */
const COMPARE_COLOR_TOKENS = [
  "var(--accent)",
  "var(--positive)",
  "var(--negative)",
  "var(--warn)",
] as const;
/** Bar-replay base speed: bars advanced per second at 1×. */
const REPLAY_BARS_PER_SEC = 2;

const SCALE_MODES: { id: PriceMode; label: string; title: string }[] = [
  { id: "linear", label: "LIN", title: "Linear price scale" },
  {
    id: "log",
    label: "LOG",
    title:
      "Logarithmic price scale (falls back to linear while the visible range is not positive)",
  },
  { id: "percent", label: "%", title: "Percent change from first visible bar" },
];

/** Vertical pixels a plot drag may drift before it starts moving the price axis. */
const PRICE_DRAG_SLACK_PX = 6;
/** Toolbar zoom-button step (matches the keyboard +/- step). */
const ZOOM_STEP = 1.2;

const CHART_TYPES: { id: ChartType; label: string }[] = [
  { id: "candles", label: "Candles" },
  { id: "hollow", label: "Hollow candles" },
  { id: "hollow-up", label: "Hollow up / solid down" },
  { id: "line", label: "Line" },
  { id: "area", label: "Area" },
  { id: "bars", label: "OHLC" },
  { id: "heikin", label: "Heikin-Ashi" },
];

let _instSeq = 0;
function instanceId(): string {
  _instSeq += 1;
  return `ind-${Date.now().toString(36)}-${_instSeq}`;
}

export interface ChartProps {
  symbol: string;
  height?: number;
  /** Fill the parent's height instead of a fixed `height` (for frames). */
  fill?: boolean;
  /** Compact: canvas only (no toolbar/pickers) for embedded strips. */
  compact?: boolean;
  initialInterval?: string;
  initialType?: ChartType;
  /**
   * Layout-store namespace for this consuming surface (pane code). Keeps a
   * timeframe picked in an intraday pane (e.g. GP at 1s) from leaking into a
   * daily-studies pane (CHGS) for the same symbol. Omit for unscoped keys.
   */
  layoutScope?: string;
  /**
   * GP#5: reports the effective timeframe (restored, default or user pick) so a
   * host pane can request and label the same timeframe the chart shows.
   */
  onIntervalChange?: (interval: string) => void;
  /** Auto-refresh cadence; 0 disables. Defaults to 30s. */
  refreshMs?: number;
  /** Multi-symbol compare overlay (percent-normalized lines). Default []. */
  compareSymbols?: string[];
  /** Locked reference lines (e.g. an open position's entry price). */
  positionLines?: PositionLine[];
  /**
   * Enables "Buy / Sell at this price" in the chart's right-click menu. The
   * host decides what a request does (open a ticket, stage an order); the
   * chart itself never places anything.
   */
  onTradeAtPrice?: (side: "buy" | "sell", price: number) => void;
  /** Enables "Add to watchlist" in the right-click menu. */
  onAddToWatchlist?: (symbol: string) => void;
  className?: string;
}

/** Compact price for menu labels (precision follows the magnitude). */
function fmtMenuPrice(v: number): string {
  const abs = Math.abs(v);
  const digits = abs >= 1 ? 2 : abs >= 0.01 ? 4 : 6;
  return v.toLocaleString("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: digits,
  });
}

/** Most recent finite plot value (alert default when the indicator has no levels). */
function lastFinite(data: (number | null)[]): number | null {
  for (let i = data.length - 1; i >= 0; i--) {
    const v = data[i];
    if (v != null && Number.isFinite(v)) return v;
  }
  return null;
}

export function Chart({
  symbol,
  height = 420,
  fill = false,
  compact = false,
  initialInterval = DEFAULT_TF,
  initialType = "candles",
  layoutScope,
  onIntervalChange,
  refreshMs = 30_000,
  compareSymbols = [],
  positionLines,
  onTradeAtPrice,
  onAddToWatchlist,
  className,
}: ChartProps) {
  const visible = usePaneIsVisible();
  const wasVisible = useRef(visible);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  /* The box the canvas actually fills. Sizing from the host (toolbar and
     indicator tabs included) made the backing store taller than the box in
     fill mode, so the browser squeezed the bitmap and the crosshair, the
     price under the pointer and every drawing sat off the cursor. */
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const timeRef = useRef(createTimeScale());
  const priceRef = useRef(createPriceScale());
  const barsRef = useRef<Bar[]>([]);
  const paletteRef = useRef<ThemePalette | null>(null);
  const crosshairRef = useRef<{ x: number; y: number; index: number | null } | null>(null);
  /* Position and order levels the price auto-fit keeps in view. */
  const levelsRef = useRef<number[]>([]);
  const positionLevelsRef = useRef<number[]>([]);
  /* Levels of the overlay indicators currently visible on the price pane
     (pivots, auto S/R). Refreshed on every draw, since the indicator results
     are computed there. */
  const overlayLevelsRef = useRef<number[]>([]);
  const overlayLevelsKeyRef = useRef("");
  positionLevelsRef.current = (positionLines ?? [])
    .map((line) => line.price)
    .filter((v) => Number.isFinite(v));
  levelsRef.current = [...positionLevelsRef.current, ...overlayLevelsRef.current];
  const dragRef = useRef<
    | {
        mode: "both" | "time" | "price";
        lastX: number;
        lastY: number;
        /* Vertical travel of a plot drag that has not yet engaged the price
           axis — a sideways pan with a few stray pixels of drift must not
           switch price auto-fit off. */
        slackY: number;
      }
    | {
        /* Moving a drawing (handle 0 = the whole shape) from a snapshot, so
           the move never accumulates rounding drift. */
        mode: "drawing";
        id: string;
        handle: 0 | 1 | 2 | 3;
        startX: number;
        startY: number;
        origin: Drawing;
      }
    | null
  >(null);
  /* var(--token) -> literal cache for indicator plot colors; cleared with
     the palette on theme switches. */
  const colorCacheRef = useRef(new Map<string, string>());
  const rafRef = useRef(0);

  /* Layout restore (milestone 3): one snapshot read at mount; only fields
     that were actually saved and passed validation are applied. The read is
     namespaced by the consuming surface so panes with different timeframe
     defaults never inherit each other's saved state for a shared symbol. */
  const [restored] = useState(() => loadLayout(symbol, undefined, layoutScope));

  const [interval, setInterval] = useState(restored?.interval ?? initialInterval);
  // GP#5: the host hears the effective timeframe on mount and on every change.
  const onIntervalChangeRef = useRef(onIntervalChange);
  onIntervalChangeRef.current = onIntervalChange;
  useEffect(() => {
    onIntervalChangeRef.current?.(interval);
  }, [interval]);
  const [chartType, setChartType] = useState<ChartType>(restored?.chartType ?? initialType);
  const [bars, setBars] = useState<Bar[]>([]);
  const [source, setSource] = useState("");
  const [reason, setReason] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [asOf, setAsOf] = useState<string | null>(null);
  const [instances, setInstances] = useState<IndicatorInstance[]>(
    restored?.indicators ?? [],
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState("");
  const [settingsFor, setSettingsFor] = useState<string | null>(null);
  const [tfOpen, setTfOpen] = useState(false);
  const [typeOpen, setTypeOpen] = useState(false);
  const [priceMode, setPriceMode] = useState<PriceMode>(restored?.priceMode ?? "linear");
  const [showVolume, setShowVolume] = useState(restored?.showVolume ?? true);
  const [drawings, setDrawings] = useState<Drawing[]>(restored?.drawings ?? []);
  const [drawTool, setDrawTool] = useState<DrawTool>(null);
  const [drawMenuOpen, setDrawMenuOpen] = useState(false);
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [drawText, setDrawText] = useState("");
  const [selectedDrawing, setSelectedDrawing] = useState<string | null>(null);
  const [showLastPrice, setShowLastPrice] = useState(restored?.showLastPrice ?? true);
  const [showHighLow, setShowHighLow] = useState(restored?.showHighLow ?? true);
  /* Time-axis zone: one viewer preference shared by every chart. */
  const [timeZoneChoice, setTimeZoneChoice] = useState<ChartTimeZone>(() => loadTimeZone());
  const [tzMenuOpen, setTzMenuOpen] = useState(false);
  const appTimeZone = useTimezone();
  const resolvedTimeZone = resolveTimeZone(timeZoneChoice, symbol, appTimeZone);
  const pickTimeZone = useCallback((choice: ChartTimeZone) => {
    setTimeZoneChoice(choice);
    saveTimeZone(choice);
    setTzMenuOpen(false);
  }, []);
  /* The zone menu closes on any press outside it (its host stops its own
     presses) and on Escape. */
  useEffect(() => {
    if (!tzMenuOpen) return;
    const close = () => setTzMenuOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [tzMenuOpen]);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    price: number;
    index: number;
    drawingId: string | null;
  } | null>(null);
  const [compare, setCompare] = useState<string[]>(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of restored?.compareSymbols ?? compareSymbols) {
      const s = raw.trim();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
    }
    return out;
  });
  const [compareInput, setCompareInput] = useState("");
  const [compareData, setCompareData] = useState<
    Record<string, { bars: Bar[]; error: string | null }>
  >({});
  const [replayOn, setReplayOn] = useState(false);
  const [replayIndex, setReplayIndex] = useState(0);
  const [replayPlaying, setReplayPlaying] = useState(false);
  const [replaySpeed, setReplaySpeed] = useState<1 | 2 | 5>(1);
  const [alertRules, setAlertRules] = useState<AlertRule[]>(
    () => loadAlertStore(symbol).rules,
  );
  const [alertLog, setAlertLog] = useState<{ id: string; text: string; title: string }[]>(
    [],
  );
  /* Anchors committed so far for the drawing in progress + the live cursor
     point (the renderer paints the two as a translucent preview). */
  const pendingPointsRef = useRef<DrawPoint[]>([]);
  const cursorPointRef = useRef<DrawPoint | null>(null);
  const priceTouchedRef = useRef(false);
  /* "symbol|interval" keys already auto-corrected to a supported timeframe. */
  const autoTfFixRef = useRef<string>("");
  /* Guards the sub-second silent poll loop against overlapping fetches. */
  const silentInFlightRef = useRef(false);
  const replayIdxRef = useRef(0);
  const compareSeqRef = useRef(0);
  const compareCacheRef = useRef<Map<string, Bar[]>>(new Map());
  const firedRef = useRef<Record<string, AlertFireState>>(loadAlertStore(symbol).fired);
  const skipPersistRef = useRef(false);
  /* HNT-02: request sequence for `load` — a slower response for a previous
     symbol/interval must never overwrite a newer request's state. */
  const loadSeqRef = useRef(0);
  /* History paging: which series the loaded bars belong to, whether a page
     is in flight, and whether the provider has run out of older bars. */
  const seriesKeyRef = useRef("");
  const historyBusyRef = useRef(false);
  const historyDoneRef = useRef(false);
  const loadOlderRef = useRef<() => Promise<void>>(async () => undefined);
  /* HNT-01: one-shot skips for the alert effects on the flush where the
     symbol prop changed — that render still holds the previous symbol's
     rules/bars, and firedRef already carries the new symbol's dedupe state
     (evaluating the stale pair would re-fire old crossings; persisting them
     would write them under the new symbol's key). */
  const skipAlertEvalRef = useRef(false);
  const skipAlertPersistRef = useRef(false);

  const settingsInstance = instances.find((i) => i.id === settingsFor) ?? null;
  const settingsDef = settingsInstance
    ? indicatorById(settingsInstance.indicator)
    : undefined;

  /* HNT-01: the workspace swaps a leaf's symbol WITHOUT remounting the pane
     (the leaf id is kept), so symbol-bound state must be re-read from the
     per-symbol stores instead of leaking the previous symbol's alerts and
     layout into the new one. Declared before the alert/layout effects so
     the one-shot skip flags are consumed in the same flush; bars/source are
     cleared so the previous symbol's prices never render under the new
     symbol while its fetch is in flight. */
  const lastSymbolRef = useRef(symbol);
  useEffect(() => {
    if (lastSymbolRef.current === symbol) return;
    lastSymbolRef.current = symbol;
    const alerts = loadAlertStore(symbol);
    setAlertRules(alerts.rules);
    firedRef.current = alerts.fired;
    skipAlertEvalRef.current = true;
    skipAlertPersistRef.current = true;
    const next = loadLayout(symbol, undefined, layoutScope);
    skipPersistRef.current = true;
    setInterval(next?.interval ?? initialInterval);
    setChartType(next?.chartType ?? initialType);
    setPriceMode(next?.priceMode ?? "linear");
    setShowVolume(next?.showVolume ?? true);
    setShowLastPrice(next?.showLastPrice ?? true);
    setShowHighLow(next?.showHighLow ?? true);
    setInstances(next?.indicators ?? []);
    setDrawings(next?.drawings ?? []);
    setSelectedDrawing(null);
    setContextMenu(null);
    pendingPointsRef.current = [];
    const seen = new Set<string>();
    const restoredCompare: string[] = [];
    for (const raw of next?.compareSymbols ?? compareSymbols) {
      const s = raw.trim();
      if (!s || seen.has(s)) continue;
      seen.add(s);
      restoredCompare.push(s);
    }
    setCompare(restoredCompare);
    setBars([]);
    barsRef.current = [];
    setSource("");
    setAsOf(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol]);

  /* -- rendering primitives (declared before every consumer) ------ */

  const viewport = useCallback((): Viewport => {
    const el = wrapRef.current ?? hostRef.current;
    const w = el?.clientWidth ?? 600;
    const h = fill ? (el?.clientHeight ?? height) : height;
    return {
      width: w,
      height: Math.max(120, h),
      priceAxisWidth: PRICE_AXIS_W,
      timeAxisHeight: TIME_AXIS_H,
    };
  }, [height, fill]);

  const separatePaneCount = instances.filter(
    (i) => i.visible && i.pane === "separate",
  ).length;

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const host = hostRef.current;
    if (!canvas || !host) return;
    const vp = viewport();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (
      canvas.width !== Math.round(vp.width * dpr) ||
      canvas.height !== Math.round(vp.height * dpr)
    ) {
      canvas.width = Math.round(vp.width * dpr);
      canvas.height = Math.round(vp.height * dpr);
    }
    timeRef.current.setViewport(vp);
    /* The price scale maps into the main pane only — open oscillator panes
       take their height from the bottom of the plot. */
    priceRef.current.setViewport(priceViewportFor(vp, separatePaneCount));
    /* Observable view state for tests/E2E (and debugging): the visible bar
       index window + price range, written even when the canvas context is
       unavailable (jsdom). */
    const view = timeRef.current.range();
    canvas.dataset.viewFrom = view.from.toFixed(3);
    canvas.dataset.viewTo = view.to.toFixed(3);
    if (replayOn) canvas.dataset.replayIndex = String(replayIndex);
    else delete canvas.dataset.replayIndex;
    const pr = priceRef.current.range();
    canvas.dataset.priceMin = pr.min.toFixed(6);
    canvas.dataset.priceMax = pr.max.toFixed(6);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    if (!paletteRef.current) {
      paletteRef.current = resolvePalette(host);
      colorCacheRef.current.clear();
    }
    const resolveColor = (color: string): string => {
      const cache = colorCacheRef.current;
      let out = cache.get(color);
      if (out === undefined) {
        out = resolveCssColor(host, color);
        cache.set(color, out);
      }
      return out;
    };
    const computed = instances.map((inst) => {
      const def = indicatorById(inst.indicator) as IndicatorDef;
      return { instance: inst, def, result: def.compute(barsRef.current, inst.params) };
    });
    /* Price-denominated overlay levels (pivots, auto S/R) on the price pane
       feed the price auto-fit (see levelsRef). Oscillator thresholds never do. */
    /* Only levels on screen count: an S/R zone or pivot far back in history
       must not stretch the axis while it is out of view. */
    const overlayLevels = overlayPriceLevels(
      computed,
      visibleBarWindow(timeRef.current, barsRef.current, replayOn ? replayIdxRef.current : undefined),
    );
    overlayLevelsRef.current = overlayLevels;
    levelsRef.current = [...positionLevelsRef.current, ...overlayLevels];
    /* An overlay that appears or changes its levels re-fits the price axis
       once, unless the user has taken the axis over (same rule as the
       position levels). */
    const overlayKey = overlayLevels.join(",");
    if (overlayKey !== overlayLevelsKeyRef.current) {
      overlayLevelsKeyRef.current = overlayKey;
      if (!priceTouchedRef.current && barsRef.current.length > 0) {
        fitPriceToVisible(
          priceRef.current,
          barsRef.current,
          timeRef.current,
          0.08,
          replayOn ? replayIdxRef.current : undefined,
          levelsRef.current,
        );
      }
    }
    /* Compare overlay: normalize each series vs. its first bar at/after the
       main series' first visible bar (timestamp alignment, not index luck),
       then align values onto the main bar grid by exact timestamp. */
    const comparePaint: CompareSeriesInput[] = [];
    if (compare.length > 0 && compareData) {
      const mainBars = barsRef.current;
      const anchorIdx = Math.max(0, Math.min(mainBars.length - 1, Math.floor(view.from)));
      const mainT = mainBars[anchorIdx]?.t ?? null;
      for (let ci = 0; ci < compare.length; ci++) {
        const sym = compare[ci];
        const entry = compareData[sym];
        if (!entry || entry.error || entry.bars.length === 0) continue;
        let firstIdx = 0;
        if (mainT != null) {
          firstIdx = entry.bars.length;
          for (let i = 0; i < entry.bars.length; i++) {
            if (entry.bars[i].t >= mainT) {
              firstIdx = i;
              break;
            }
          }
        }
        const values = normalizeCompareSeries(entry.bars, firstIdx);
        const byTime = new Map<number, number | null>();
        for (let i = 0; i < entry.bars.length; i++) byTime.set(entry.bars[i].t, values[i]);
        comparePaint.push({
          symbol: sym,
          color: resolveCssColor(
            host,
            COMPARE_COLOR_TOKENS[ci % COMPARE_COLOR_TOKENS.length],
          ),
          values: mainBars.map((b) => (byTime.has(b.t) ? (byTime.get(b.t) ?? null) : null)),
        });
      }
    }
    drawChart({
      ctx,
      dpr,
      viewport: vp,
      palette: paletteRef.current,
      bars: barsRef.current,
      chartType,
      time: timeRef.current,
      price: priceRef.current,
      indicators: computed,
      crosshair: crosshairRef.current,
      symbol,
      legend: source ? `${source}${asOf ? ` · ${asOf.slice(11, 16)}Z` : ""}` : undefined,
      priceMode,
      showVolume,
      drawings,
      replayIndex: replayOn ? replayIndex : undefined,
      compare: comparePaint,
      resolveColor,
      showLastPrice,
      showHighLow,
      selectedDrawingId: selectedDrawing,
      pendingDrawing: drawTool
        ? previewDrawing(
            drawTool,
            pendingPointsRef.current,
            cursorPointRef.current,
            drawText,
          )
        : null,
      positionLines: positionLines?.map((line) => ({
        ...line,
        color: line.color ? resolveColor(line.color) : undefined,
      })),
      timeZone: resolvedTimeZone,
    });
  }, [
    instances,
    separatePaneCount,
    chartType,
    source,
    asOf,
    symbol,
    viewport,
    priceMode,
    showVolume,
    drawings,
    compare,
    compareData,
    replayOn,
    replayIndex,
    showLastPrice,
    showHighLow,
    selectedDrawing,
    drawTool,
    drawText,
    positionLines,
    resolvedTimeZone,
  ]);

  /* Latest-closure indirection: rAF callbacks must paint with the CURRENT
     render state, not the closure captured when the frame was requested
     (a state-driven schedule used to be dropped by the pending-frame
     guard and then repaint with the previous state). */
  const drawRef = useRef(draw);
  drawRef.current = draw;

  const schedule = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      drawRef.current();
      void loadOlderRef.current();
    });
  }, []);

  const fitAll = useCallback(
    (keepWindow = false) => {
      const barsNow = barsRef.current;
      if (!keepWindow) {
        const to = Math.max(0, barsNow.length - 1);
        const from = Math.max(0, barsNow.length - Math.min(barsNow.length, 180));
        timeRef.current.setRange(from, to);
      }
      priceTouchedRef.current = false;
      fitPriceToVisible(
        priceRef.current,
        barsNow,
        timeRef.current,
        0.08,
        replayOn ? replayIdxRef.current : undefined,
        levelsRef.current,
      );
      draw();
    },
    [draw, replayOn],
  );

  const load = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!symbol) return;
      if (opts?.silent) {
        /* The 1s chart polls every 500 ms; if a fetch is still in flight the
           tick is skipped instead of piling requests up. */
        if (silentInFlightRef.current) return;
        silentInFlightRef.current = true;
      } else {
        setLoading(true);
      }
      /* HNT-02: seq guard — symbol/interval swaps can overlap fetches; only
         the newest request's response may touch bars/source state. */
      const seq = ++loadSeqRef.current;
      try {
        const res = await sidecarFetch<BarsResponse>(
          `/api/bars?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(
            interval,
          )}&limit=${DEFAULT_BARS}`,
        );
        if (seq !== loadSeqRef.current) return;
        const fresh = Array.isArray(res.bars) ? res.bars : [];
        /* A silent poll of the series already on screen only refreshes its
           tail: older pages the user scrolled back to are kept. Anything
           else (new symbol / timeframe, manual reload) starts over. */
        const seriesKey = `${symbol}|${interval}`;
        const prevBars = barsRef.current;
        const sameSeries = !!opts?.silent && seriesKeyRef.current === seriesKey;
        const next = sameSeries ? mergeLatestBars(prevBars, fresh) : fresh;
        if (!sameSeries) historyDoneRef.current = false;
        seriesKeyRef.current = seriesKey;
        setBars(next);
        barsRef.current = next;
        setSource(res.source ?? "");
        setReason(res.reason ?? null);
        // The envelope asOf is the serve time; the legend shows the newest bar's time.
        setAsOf(lastBarObservedIso(next));
        setFetchError(null);
        if (
          next.length === 0 &&
          res.reason &&
          !intervalSupported(res.source ?? "", interval)
        ) {
          // A routed default or a restored layout can land on a timeframe the
          // instrument's provider does not serve (e.g. 1s on a Yahoo equity
          // after switching from a crypto symbol). Auto-correct ONCE per
          // (symbol, interval) to the closest supported horizon — an empty
          // chart with a stale picker defeats the pane. A later deliberate
          // pick is respected because the fix key has already fired.
          const fallback = fallbackIntervalFor(res.source ?? "");
          const fixKey = `${symbol}|${interval}`;
          if (fallback && fallback !== interval && autoTfFixRef.current !== fixKey) {
            autoTfFixRef.current = fixKey;
            setInterval(fallback);
          }
        }
        if (sameSeries && next.length > 0) {
          /* New bars arrived. If the newest bar was on screen the view
             advances with it, so the right margin the user set (dragging
             the chart toward the future) is kept. The last candle is never
             re-pinned to the right edge, and a view parked in history does
             not move. */
          const time = timeRef.current;
          const r = time.range();
          const shift = followShift(prevBars.length - 1, next.length - 1, r.to);
          if (shift > 0) time.setRange(r.from + shift, r.to + shift);
        }
        if (opts?.silent) {
          if (!priceTouchedRef.current) {
            fitPriceToVisible(
              priceRef.current,
              next,
              timeRef.current,
              0.08,
              replayOn ? replayIdxRef.current : undefined,
              levelsRef.current,
            );
          }
          draw();
        } else {
          fitAll(false);
        }
        /* Paging is also checked here, not only after a painted frame: a
           window that is not being rendered (throttled, in the background)
           still polls, and its view may already sit on the oldest bar. */
        void loadOlderRef.current();
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setFetchError(err instanceof Error ? err.message : String(err));
        setReason(null);
      } finally {
        silentInFlightRef.current = false;
        if (seq === loadSeqRef.current) setLoading(false);
      }
    },
    [symbol, interval, fitAll, draw, replayOn],
  );

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, interval]);

  /* -- drawings follow time, not bar position --------------------------- */

  /* Whenever the loaded bars change — a reload brings a different window,
     an older page is spliced in, the timeframe changes — every anchor's
     index is recomputed from the time it remembers. Without this a drawing
     kept its old bar NUMBER and slid a few candles on every reopen.
     `reindexDrawings` returns the same array when nothing moved, so this is
     free on the ordinary poll. */
  useEffect(() => {
    if (bars.length === 0) return;
    setDrawings((prev) => reindexDrawings(prev, bars));
  }, [bars]);

  /* -- history paging --------------------------------------------------- */

  /** Bars were inserted in front of the series: move everything that is
   *  addressed by bar index (the view, drawings, the replay cursor, a
   *  drawing in progress) by the same amount so nothing jumps on screen. */
  const shiftBarIndices = useCallback((added: number) => {
    if (!added) return;
    const r = timeRef.current.range();
    timeRef.current.setRange(r.from + added, r.to + added);
    setDrawings((prev) => prev.map((d) => shiftDrawingIndices(d, added)));
    pendingPointsRef.current = pendingPointsRef.current.map((pt) => ({
      index: pt.index + added,
      price: pt.price,
    }));
    replayIdxRef.current += added;
    setReplayIndex((v) => v + added);
  }, []);

  /** Load the page of bars before the oldest one when the view reaches it. */
  const loadOlder = useCallback(async () => {
    const current = barsRef.current;
    if (historyBusyRef.current || historyDoneRef.current) return;
    if (current.length === 0 || current.length >= HISTORY_MAX_BARS) return;
    if (timeRef.current.range().from > HISTORY_EDGE_BARS) return;
    const key = `${symbol}|${interval}`;
    if (seriesKeyRef.current !== key) return;
    historyBusyRef.current = true;
    try {
      const res = await sidecarFetch<BarsResponse>(
        `/api/bars?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(
          interval,
        )}&limit=${HISTORY_PAGE}&before=${current[0].t}`,
      );
      if (seriesKeyRef.current !== key) return;
      const { bars: merged, added } = prependOlderBars(
        barsRef.current,
        Array.isArray(res.bars) ? res.bars : [],
      );
      if (added === 0) {
        /* Nothing older (or a server without paging): stop asking. */
        historyDoneRef.current = true;
        return;
      }
      barsRef.current = merged;
      setBars(merged);
      shiftBarIndices(added);
      if (!priceTouchedRef.current) {
        fitPriceToVisible(
          priceRef.current,
          merged,
          timeRef.current,
          0.08,
          replayOn ? replayIdxRef.current : undefined,
          levelsRef.current,
        );
      }
    } catch {
      /* transient provider error — the next pan toward the edge retries */
    } finally {
      historyBusyRef.current = false;
    }
  }, [symbol, interval, replayOn, shiftBarIndices]);

  loadOlderRef.current = loadOlder;

  /** Re-fit the price scale to the bars in view — unless the user has taken
   *  the price axis over (dragged or zoomed it); Fit / double-click hands it
   *  back. */
  const autoFitPrice = useCallback(() => {
    if (priceTouchedRef.current) return;
    fitPriceToVisible(
      priceRef.current,
      barsRef.current,
      timeRef.current,
      0.08,
      replayOn ? replayIdxRef.current : undefined,
      levelsRef.current,
    );
  }, [replayOn]);

  /* Position / order levels that arrive after the bars (the portfolio read
     lands later) re-fit the price axis once, unless the user owns it. */
  const levelsKey = (positionLines ?? []).map((line) => line.price).join(",");
  useEffect(() => {
    if (!levelsKey) return;
    autoFitPrice();
    schedule();
  }, [levelsKey, autoFitPrice, schedule]);

  /** A pan may run into the future or the past, never off the series. */
  const clampPan = useCallback(() => {
    const r = timeRef.current.range();
    const fixed = clampPanRange(r.from, r.to, barsRef.current.length);
    if (fixed) timeRef.current.setRange(fixed.from, fixed.to);
  }, []);

  useEffect(() => {
    const resumed = visible && !wasVisible.current;
    wasVisible.current = visible;
    if (!refreshMs || !visible) return;
    if (resumed) void load({ silent: true });
    /* Real-time cadence for EVERY interval (owner requirement): 500 ms polls
       with a per-poll in-flight guard; the backend's interval/source-aware
       cache keeps upstream polite (250 ms Binance, 1 s Yahoo). */
    const cadence = liveRefreshMsFor(refreshMs);
    const id = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void load({ silent: true });
    }, cadence);
    return () => window.clearInterval(id);
  }, [refreshMs, visible, load, interval]);

  /* -- tick fold: the forming candle moves with the tape ----------------- */

  /* Between polls every streamed trade moves the forming bar's close and
     stretches its high / low, so the last candle follows the tape instead of
     the poll cadence. Only the bar the tick falls inside is touched; a tick
     past it waits for the next poll, which also reconciles volume and the
     server's own OHLC. Paused in bar replay and while the pane is hidden. */
  useEffect(() => {
    if (!visible || !symbol || replayOn) return;
    const spanMs = (timeframeById(interval)?.seconds ?? 0) * 1000;
    if (!spanMs) return;
    const handle = subscribeQuoteMultiplexed(symbol, {
      onTick: (tick) => {
        const list = barsRef.current;
        const last = list[list.length - 1];
        const px = tick.price;
        if (!last || !Number.isFinite(px) || px <= 0) return;
        if (!(tick.ts >= last.t && tick.ts < last.t + spanMs)) return;
        if (px === last.c && px <= last.h && px >= last.l) return;
        const next = list.slice(0, -1);
        next.push({ ...last, c: px, h: Math.max(last.h, px), l: Math.min(last.l, px) });
        barsRef.current = next;
        if (!priceTouchedRef.current && (px > last.h || px < last.l)) autoFitPrice();
        schedule();
      },
      onTransportState: () => undefined,
    });
    return () => handle.close();
  }, [visible, symbol, interval, replayOn, autoFitPrice, schedule]);

  /* -- compare overlay data (milestone 3) ------------------------------ */

  const compareKey = compare.join("\u0001");

  const refreshCompare = useCallback(async (syms: string[], iv: string) => {
    const seq = ++compareSeqRef.current;
    if (syms.length === 0) {
      setCompareData({});
      return;
    }
    const results = await Promise.all(
      syms.map(async (s) => {
        const key = `${s}|${iv}`;
        const cached = compareCacheRef.current.get(key);
        if (cached) return [s, { bars: cached, error: null }] as const;
        try {
          const res = await sidecarFetch<BarsResponse>(
            `/api/bars?symbol=${encodeURIComponent(s)}&interval=${encodeURIComponent(
              iv,
            )}&limit=${DEFAULT_BARS}`,
          );
          const bars = Array.isArray(res.bars) ? res.bars : [];
          if (bars.length === 0) {
            return [s, { bars, error: res.reason ?? "provider returned no bars" }] as const;
          }
          compareCacheRef.current.set(key, bars);
          return [s, { bars, error: null }] as const;
        } catch (err) {
          return [
            s,
            { bars: [], error: err instanceof Error ? err.message : String(err) },
          ] as const;
        }
      }),
    );
    if (seq !== compareSeqRef.current) return;
    setCompareData(Object.fromEntries(results));
  }, []);

  useEffect(() => {
    /* A non-silent main reload (symbol/interval change) invalidates the
       cache: compare series are fetched once per symbol+interval and
       refreshed together with the main series. */
    compareCacheRef.current.clear();
    const syms = compareKey ? compareKey.split("\u0001") : [];
    void refreshCompare(syms, interval);
  }, [compareKey, interval, symbol, refreshCompare]);

  /* -- bar replay (milestone 3) ---------------------------------------- */

  const applyReplayCursor = useCallback(
    (value: number) => {
      const len = barsRef.current.length;
      const clamped = Math.max(0, Math.min(Math.max(0, len - 1), Math.floor(value)));
      replayIdxRef.current = clamped;
      setReplayIndex(clamped);
      fitPriceToVisible(
        priceRef.current,
        barsRef.current,
        timeRef.current,
        0.08,
        clamped,
        levelsRef.current,
      );
      schedule();
    },
    [schedule],
  );

  const toggleReplay = useCallback(() => {
    if (replayOn) {
      setReplayOn(false);
      setReplayPlaying(false);
      priceTouchedRef.current = false;
      fitPriceToVisible(
        priceRef.current,
        barsRef.current,
        timeRef.current,
        0.08,
        undefined,
        levelsRef.current,
      );
      schedule();
      return;
    }
    const len = barsRef.current.length;
    const start = Math.max(
      0,
      Math.min(Math.max(0, len - 1), Math.floor(timeRef.current.range().from)),
    );
    replayIdxRef.current = start;
    setReplayIndex(start);
    setReplayPlaying(false);
    setReplayOn(true);
    if (len > 0) {
      priceTouchedRef.current = false;
      fitPriceToVisible(
        priceRef.current,
        barsRef.current,
        timeRef.current,
        0.08,
        start,
        levelsRef.current,
      );
    }
    schedule();
  }, [replayOn, schedule]);

  useEffect(() => {
    if (!replayOn || !replayPlaying) return;
    let raf = 0;
    let last = performance.now();
    let acc = 0;
    const step = (now: number) => {
      const dt = Math.max(0, now - last);
      last = now;
      acc += (dt / 1000) * REPLAY_BARS_PER_SEC * replaySpeed;
      const advance = Math.floor(acc);
      const len = barsRef.current.length;
      if (advance > 0 && len > 0) {
        acc -= advance;
        const next = Math.min(len - 1, replayIdxRef.current + advance);
        replayIdxRef.current = next;
        setReplayIndex(next);
        if (next >= len - 1) {
          setReplayPlaying(false);
          return;
        }
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [replayOn, replayPlaying, replaySpeed]);

  /* -- indicator alerts (milestone 3) ---------------------------------- */

  useEffect(() => {
    if (skipAlertEvalRef.current) {
      /* One run after a symbol swap (HNT-01): this render still pairs the
         previous symbol's rules/bars while firedRef already holds the new
         symbol's dedupe state — evaluating would re-fire old crossings. */
      skipAlertEvalRef.current = false;
      return;
    }
    if (alertRules.length === 0 || bars.length === 0) return;
    const fires: { rule: AlertRule; barT: number | null }[] = [];
    const nextFired = { ...firedRef.current };
    const barTimes = bars.map((b) => b.t);
    for (const rule of alertRules) {
      const inst = instances.find((i) => i.id === rule.instanceId);
      if (!inst) continue;
      const def = indicatorById(inst.indicator);
      if (!def) continue;
      const result = def.compute(bars, inst.params);
      const plot = result.plots.find((p) => p.key === rule.plotKey);
      if (!plot) continue;
      const out = evaluateAlertRule(plot.data, rule, nextFired[rule.id] ?? null, {
        barTimes,
        nowMs: Date.now(),
        cooldownMs: ALERT_COOLDOWN_MS,
      });
      if (out.fired) {
        nextFired[rule.id] = out.state;
        fires.push({ rule, barT: out.crossingBarT });
      }
    }
    if (fires.length === 0) return;
    firedRef.current = nextFired;
    saveAlertStore(symbol, { rules: alertRules, fired: nextFired });
    const stamp = Date.now();
    const entries = fires.map((f, i) => ({
      id: `${f.rule.id}-${f.barT ?? "x"}-${stamp}-${i}`,
      text: `${f.rule.indicator} · ${f.rule.plotLabel} ${
        f.rule.op === "crossesAbove" ? "crosses above" : "crosses below"
      } ${f.rule.value}`,
      title: f.barT != null ? new Date(f.barT).toISOString() : "bar time unavailable",
    }));
    setAlertLog((prev) => [...entries, ...prev].slice(0, 20));
    for (const f of fires) {
      toast.warn(
        `Alert · ${f.rule.indicator}`,
        `${f.rule.plotLabel} ${
          f.rule.op === "crossesAbove" ? "crossed above" : "crossed below"
        } ${f.rule.value}`,
      );
    }
  }, [bars, instances, alertRules, symbol]);

  useEffect(() => {
    if (skipAlertPersistRef.current) {
      /* One run after a symbol swap (HNT-01): the rules in this render still
         belong to the previous symbol — the restore effect above has already
         queued the new symbol's store; do not save the stale pair here. */
      skipAlertPersistRef.current = false;
      return;
    }
    saveAlertStore(symbol, { rules: alertRules, fired: firedRef.current });
  }, [symbol, alertRules]);

  /* -- layout persistence (milestone 3) -------------------------------- */

  useEffect(() => {
    if (skipPersistRef.current) {
      /* One run after Reset (the store was just cleared — do not re-save
         the default state over the empty key) or after a symbol swap
         (HNT-01: this render still holds the previous symbol's layout). */
      skipPersistRef.current = false;
      return;
    }
    saveLayout(
      symbol,
      {
        interval,
        chartType,
        priceMode,
        showVolume,
        indicators: instances,
        drawings,
        compareSymbols: compare,
        showLastPrice,
        showHighLow,
      },
      undefined,
      layoutScope,
    );
  }, [
    symbol,
    interval,
    chartType,
    priceMode,
    showVolume,
    instances,
    drawings,
    compare,
    showLastPrice,
    showHighLow,
    layoutScope,
  ]);

  const resetLayout = useCallback(() => {
    clearLayout(symbol, undefined, layoutScope);
    skipPersistRef.current = true;
    setInterval(initialInterval);
    setChartType(initialType);
    setPriceMode("linear");
    setShowVolume(true);
    setShowLastPrice(true);
    setShowHighLow(true);
    setInstances([]);
    setDrawings([]);
    setSelectedDrawing(null);
    setContextMenu(null);
    setCompare([]);
    setCompareInput("");
    setDrawTool(null);
    setDrawText("");
    pendingPointsRef.current = [];
    setSettingsFor(null);
    setReplayOn(false);
    setReplayPlaying(false);
    setAlertRules([]);
    setAlertLog([]);
    firedRef.current = {};
    saveAlertStore(symbol, { rules: [], fired: {} });
    priceTouchedRef.current = false;
    fitAll(false);
  }, [symbol, initialInterval, initialType, fitAll, layoutScope]);

  useEffect(() => {
    schedule();
  });

  useEffect(() => {
    const host = hostRef.current;
    if (!host || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      paletteRef.current = null;
      schedule();
    });
    ro.observe(host);
    if (wrapRef.current) ro.observe(wrapRef.current);
    return () => ro.disconnect();
  }, [schedule]);

  /* Theme switches mutate documentElement attributes/classes — redraw. */
  useEffect(() => {
    const mo = new MutationObserver(() => {
      paletteRef.current = null;
      schedule();
    });
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "style", "data-preset"],
    });
    return () => mo.disconnect();
  }, [schedule]);

  /* Esc cancels an active drawing tool — the window listener keeps it working
     even while focus sits on the toolbar button that armed the tool. */
  useEffect(() => {
    if (!drawTool && !contextMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        pendingPointsRef.current = [];
        cursorPointRef.current = null;
        setDrawTool(null);
        setContextMenu(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawTool, contextMenu]);

  /* -- interactions -------------------------------------------------- */

  const localXY = (e: { clientX: number; clientY: number }) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    return {
      x: e.clientX - (rect?.left ?? 0),
      y: e.clientY - (rect?.top ?? 0),
    };
  };

  const onWheel = useCallback(
    (e: WheelEvent) => {
      const el = canvasRef.current;
      if (!el) return;
      const { x, y } = localXY(e);
      const vp = viewport();
      const plotW = vp.width - vp.priceAxisWidth;
      const plotH = vp.height - vp.timeAxisHeight;
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      e.preventDefault();
      if (x > plotW) {
        priceRef.current.zoomAt(y, factor);
        priceTouchedRef.current = true;
      } else if (y > plotH) {
        timeRef.current.zoomAt(x, factor);
      } else if (e.shiftKey) {
        priceRef.current.zoomAt(y, factor);
        priceTouchedRef.current = true;
      } else {
        timeRef.current.zoomAt(x, factor);
      }
      autoFitPrice();
      schedule();
    },
    [schedule, viewport, autoFitPrice],
  );

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const handler = (e: WheelEvent) => onWheel(e);
    el.addEventListener("wheel", handler, { passive: false });
    return () => el.removeEventListener("wheel", handler);
  }, [onWheel]);

  /** Plot rectangle + the live mode-aware mappers (same ones the renderer
   *  painted with, so hit regions match the pixels). */
  const plotGeometry = () => {
    const vp = viewport();
    const plotW = vp.width - vp.priceAxisWidth;
    /* Drawings live on the price pane: its bottom edge, not the plot's. */
    const plotH = mainPaneBottom(vp, separatePaneCount);
    const mapper = priceMapperFor(priceRef.current, priceMode);
    const bounds: PixelBounds = { left: 0, right: plotW, top: 0, bottom: plotH };
    return {
      plotW,
      plotH,
      bounds,
      toX: (i: number) => timeRef.current.toX(i),
      toY: (v: number) => mapper.toY(v),
      toIndex: (x: number) => timeRef.current.toIndex(x),
      toPrice: (y: number) => mapper.toPrice(y),
    };
  };

  /** Topmost drawing under the pointer (last drawn wins), or null. */
  const drawingAt = (x: number, y: number): Drawing | null => {
    if (drawings.length === 0) return null;
    const g = plotGeometry();
    for (let i = drawings.length - 1; i >= 0; i--) {
      if (hitTestDrawing(drawings[i], x, y, g.toX, g.toY, DRAW_HIT_TOLERANCE, g.bounds)) {
        return drawings[i];
      }
    }
    return null;
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const el = canvasRef.current;
    if (!el) return;
    if (contextMenu) setContextMenu(null);
    /* Secondary button opens the context menu (onContextMenu) — it must not
       start a pan or commit a drawing anchor. */
    if (e.button === 2) return;
    const { x, y } = localXY(e);
    const g = plotGeometry();
    const inPlot = x >= 0 && x <= g.plotW && y >= 0 && y <= g.plotH;

    /* A draw tool owns the pointer: clicks commit anchors instead of panning.
       The drawing commits once the tool has all its anchors (1, 2 or 3). */
    if (drawTool) {
      if (inPlot) {
        const index = g.toIndex(x);
        const price = g.toPrice(y);
        const def = drawToolById(drawTool);
        if (def && Number.isFinite(index) && Number.isFinite(price)) {
          const points = [...pendingPointsRef.current, { index, price }];
          if (points.length >= def.points) {
            pendingPointsRef.current = [];
            /* Each anchor is stamped with the time it sits on, so the
               drawing stays on those candles after a reload, a history
               page or a timeframe change. */
            const anchored = stampPoints(points, barsRef.current);
            setDrawings((prev) => addDrawing(prev, drawTool, anchored, drawText));
          } else {
            pendingPointsRef.current = points;
            schedule();
          }
        }
      }
      return;
    }

    /* No tool active: a press on a drawing selects it and starts a move
       (an anchor handle of the selected drawing reshapes it instead).
       Delete / Backspace or the right-click menu removes the selection. */
    if (inPlot && drawings.length > 0) {
      const selected = drawings.find((d) => d.id === selectedDrawing);
      const handle = selected
        ? hitTestHandle(selected, x, y, g.toX, g.toY, DRAW_HIT_TOLERANCE + 2)
        : 0;
      const hit = handle && selected ? selected : drawingAt(x, y);
      if (hit) {
        setSelectedDrawing(hit.id);
        dragRef.current = {
          mode: "drawing",
          id: hit.id,
          handle,
          startX: x,
          startY: y,
          origin: hit,
        };
        el.setPointerCapture?.(e.pointerId);
        el.focus?.();
        return;
      }
    }
    if (selectedDrawing) setSelectedDrawing(null);

    const mode = x > g.plotW ? "price" : y > g.plotH ? "time" : "both";
    dragRef.current = { mode, lastX: x, lastY: y, slackY: 0 };
    el.setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const { x, y } = localXY(e);
    const drag = dragRef.current;
    if (drag && drag.mode === "drawing") {
      const g = plotGeometry();
      const dx = x - drag.startX;
      const dy = y - drag.startY;
      const moved =
        drag.handle === 0
          ? mapDrawingPoints(drag.origin, (pt) => ({
              index: g.toIndex(g.toX(pt.index) + dx),
              price: g.toPrice(g.toY(pt.price) + dy),
            }))
          : setDrawingPoint(drag.origin, drag.handle, {
              index: g.toIndex(x),
              price: g.toPrice(y),
            });
      /* The anchors moved: their remembered times move with them. */
      const next = stampDrawing(moved, barsRef.current);
      setDrawings((prev) => prev.map((d) => (d.id === drag.id ? next : d)));
      return;
    }
    if (drag) {
      const dx = x - drag.lastX;
      const dy = y - drag.lastY;
      drag.lastX = x;
      drag.lastY = y;
      /* Content follows the gesture (TradingView grab behavior): the scales'
         panBy(+d) shifts content by +d px, so the pointer delta maps 1:1 —
         passing -dx here inverted the horizontal pan (user report). */
      if (drag.mode === "both" || drag.mode === "time") {
        timeRef.current.panBy(dx);
        clampPan();
      }
      if (drag.mode === "price") {
        priceRef.current.panBy(dy);
        priceTouchedRef.current = true;
      } else if (drag.mode === "both") {
        /* The price axis engages only after a deliberate vertical move.
           Until then the scale keeps fitting itself to the bars in view, so
           scrolling through history never leaves candles above or below
           the pane. */
        if (!priceTouchedRef.current) {
          drag.slackY += dy;
          if (Math.abs(drag.slackY) > PRICE_DRAG_SLACK_PX) {
            priceRef.current.panBy(drag.slackY);
            priceTouchedRef.current = true;
          }
        } else {
          priceRef.current.panBy(dy);
        }
      }
      autoFitPrice();
      schedule();
      return;
    }
    const rng = timeRef.current.range();
    const idx = Math.round(timeRef.current.toIndex(x));
    crosshairRef.current = {
      x,
      y,
      index: idx >= Math.floor(rng.from) && idx <= Math.ceil(rng.to) ? idx : null,
    };
    if (drawTool) {
      const g = plotGeometry();
      const index = g.toIndex(x);
      const price = g.toPrice(y);
      cursorPointRef.current =
        x <= g.plotW && y <= g.plotH && Number.isFinite(index) && Number.isFinite(price)
          ? { index, price }
          : null;
    }
    schedule();
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    dragRef.current = null;
    /* Release only a capture this canvas actually holds: a tool click never
       captured, and releasing an unknown pointer id throws NotFoundError. */
    const el = canvasRef.current;
    if (el?.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
  };

  /** Right-click: a menu anchored at the cursor price (drawing-aware). */
  const onContextMenu = (e: ReactMouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (drawTool) {
      /* right-click cancels the gesture in progress, like Esc */
      pendingPointsRef.current = [];
      cursorPointRef.current = null;
      setDrawTool(null);
      return;
    }
    const { x, y } = localXY(e);
    const g = plotGeometry();
    if (x < 0 || x > g.plotW || y < 0 || y > g.plotH) return;
    const price = g.toPrice(y);
    const index = g.toIndex(x);
    if (!Number.isFinite(price) || !Number.isFinite(index)) return;
    const hit = drawingAt(x, y);
    if (hit) setSelectedDrawing(hit.id);
    setContextMenu({ x, y, price, index, drawingId: hit?.id ?? null });
  };

  const onPointerLeave = () => {
    crosshairRef.current = null;
    cursorPointRef.current = null;
    schedule();
  };

  const onDoubleClick = () => {
    fitAll(false);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLCanvasElement>) => {
    const step = e.shiftKey ? 40 : 8;
    if (e.key === "ArrowLeft") {
      timeRef.current.panBy(step);
      clampPan();
      e.preventDefault();
    } else if (e.key === "ArrowRight") {
      timeRef.current.panBy(-step);
      clampPan();
      e.preventDefault();
    } else if (e.key === "ArrowUp") {
      priceRef.current.panBy(step);
      priceTouchedRef.current = true;
      e.preventDefault();
    } else if (e.key === "ArrowDown") {
      priceRef.current.panBy(-step);
      priceTouchedRef.current = true;
      e.preventDefault();
    } else if (e.key === "+" || e.key === "=") {
      timeRef.current.zoomAt(viewport().width / 2, 1.2);
      e.preventDefault();
    } else if (e.key === "-") {
      timeRef.current.zoomAt(viewport().width / 2, 1 / 1.2);
      e.preventDefault();
    } else if ((e.key === "Delete" || e.key === "Backspace") && selectedDrawing) {
      setDrawings((prev) => removeDrawing(prev, selectedDrawing));
      setSelectedDrawing(null);
      e.preventDefault();
    } else if (e.key === "Escape" && selectedDrawing) {
      setSelectedDrawing(null);
    }
    autoFitPrice();
    schedule();
  };

  /* -- indicator UX --------------------------------------------------- */

  const addIndicator = (def: IndicatorDef) => {
    setInstances((prev) => [
      ...prev,
      {
        id: instanceId(),
        indicator: def.id,
        params: Object.fromEntries(def.params.map((p) => [p.key, p.default])),
        visible: true,
        pane: def.overlayDefault ? "overlay" : "separate",
      },
    ]);
  };

  const removeIndicator = (id: string) => {
    setInstances((prev) => prev.filter((i) => i.id !== id));
    /* Alerts belong to the instance — drop them so no orphan rule lingers. */
    setAlertRules((prev) => prev.filter((r) => r.instanceId !== id));
  };

  const toggleIndicator = (id: string) =>
    setInstances((prev) =>
      prev.map((i) => (i.id === id ? { ...i, visible: !i.visible } : i)),
    );

  const setParam = (id: string, key: string, value: number | string) =>
    setInstances((prev) =>
      prev.map((i) => (i.id === id ? { ...i, params: { ...i.params, [key]: value } } : i)),
    );

  /** Arm/disarm a drawing tool; starting one cancels any pending point. */
  const toggleTool = (tool: DrawingKind) => {
    pendingPointsRef.current = [];
    cursorPointRef.current = null;
    setSelectedDrawing(null);
    setDrawTool((cur) => (cur === tool ? null : tool));
    setTfOpen(false);
    setTypeOpen(false);
    setDrawMenuOpen(false);
    setViewMenuOpen(false);
  };

  /** Jump to the newest bar keeping the current zoom (span preserved). */
  const scrollToLatest = () => {
    const last = barsRef.current.length - 1;
    if (last < 0) return;
    const r = timeRef.current.range();
    timeRef.current.setRange(last - (r.to - r.from), last);
    priceTouchedRef.current = false;
    fitPriceToVisible(
      priceRef.current,
      barsRef.current,
      timeRef.current,
      0.08,
      replayOn ? replayIdxRef.current : undefined,
      levelsRef.current,
    );
    schedule();
  };

  const zoomBy = (factor: number) => {
    const vp = viewport();
    timeRef.current.zoomAt((vp.width - vp.priceAxisWidth) / 2, factor);
    autoFitPrice();
    schedule();
  };

  const activeTool = drawTool ? drawToolById(drawTool) : undefined;

  /* -- compare + alert handlers ---------------------------------------- */

  const addCompare = () => {
    const s = compareInput.trim();
    if (!s) return;
    setCompare((prev) => (prev.includes(s) ? prev : [...prev, s]));
    setCompareInput("");
  };

  const removeCompare = (s: string) => setCompare((prev) => prev.filter((x) => x !== s));

  const settingsResult = useMemo(
    () =>
      settingsInstance && settingsDef
        ? settingsDef.compute(bars, settingsInstance.params)
        : null,
    [settingsInstance, settingsDef, bars],
  );
  const settingsRules = alertRules.filter(
    (r) => r.instanceId === (settingsInstance?.id ?? ""),
  );

  const addAlertRule = () => {
    if (!settingsInstance || !settingsResult) return;
    const plot = settingsResult.plots[0];
    if (!plot) return;
    const levels = settingsResult.levels ?? [];
    const fallback =
      levels.length > 0 ? levels[levels.length - 1] : (lastFinite(plot.data) ?? 0);
    setAlertRules((prev) => [
      ...prev,
      {
        id: alertRuleId(),
        instanceId: settingsInstance.id,
        indicator: settingsDef?.name ?? settingsInstance.indicator,
        plotKey: plot.key,
        plotLabel: plot.label,
        op: "crossesAbove",
        value: fallback,
      },
    ]);
  };

  const setAlertRule = (id: string, patch: Partial<AlertRule>) =>
    setAlertRules((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  const removeAlertRule = (id: string) =>
    setAlertRules((prev) => prev.filter((r) => r.id !== id));

  const pickerResults = useMemo(() => {
    const q = foldSearchText(pickerQuery.trim());
    const list = q
      ? INDICATORS.filter(
          (d) =>
            foldSearchText(d.name).includes(q) || foldSearchText(d.category).includes(q),
        )
      : INDICATORS;
    const byCat = new Map<string, IndicatorDef[]>();
    for (const d of list) {
      const arr = byCat.get(d.category) ?? [];
      arr.push(d);
      byCat.set(d.category, arr);
    }
    return Array.from(byCat.entries());
  }, [pickerQuery]);

  const tf = timeframeById(interval);

  /* -- render --------------------------------------------------------- */

  return (
    <div
      className={`sm-chart${fill ? " sm-chart--fill" : ""}${compact ? " sm-chart--compact" : ""}${
        className ? ` ${className}` : ""
      }`}
      ref={hostRef}
    >
      <div className="sm-chart__toolbar" hidden={compact}>
        <div className="sm-chart__seg">
          <button
            type="button"
            className="sm-chart__btn sm-chart__btn--tf"
            data-testid="sm-chart-tf-toggle"
            aria-haspopup="listbox"
            aria-expanded={tfOpen}
            onClick={() => {
              setTfOpen((v) => !v);
              setTypeOpen(false);
            }}
          >
            {tf?.label ?? interval.toUpperCase()} <span aria-hidden>▾</span>
          </button>
          {tfOpen && (
            <div
              className="sm-chart__menu sm-chart__menu--tf"
              role="listbox"
              aria-label="Timeframe"
            >
              {(["seconds", "minutes", "hours", "days", "weeks", "months"] as const).map(
                (group) => (
                  <div key={group} className="sm-chart__menu-group">
                    <span className="sm-chart__menu-title">{group}</span>
                    <div className="sm-chart__menu-grid">
                      {TIMEFRAMES.filter((t) => t.group === group).map((t) => {
                        const unsupported = !!source && !intervalSupported(source, t.id);
                        return (
                          <button
                            key={t.id}
                            type="button"
                            role="option"
                            aria-selected={t.id === interval}
                            disabled={unsupported}
                            title={
                              unsupported
                                ? `${t.label} bars are not available for ${source} instruments`
                                : undefined
                            }
                            className={`sm-chart__menu-item${t.id === interval ? " is-active" : ""}${
                              unsupported ? " is-disabled" : ""
                            }`}
                            onClick={() => {
                              setInterval(t.id);
                              setTfOpen(false);
                            }}
                          >
                            {t.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ),
              )}
            </div>
          )}
        </div>

        <div className="sm-chart__seg">
          <button
            type="button"
            className="sm-chart__btn"
            aria-haspopup="listbox"
            aria-expanded={typeOpen}
            onClick={() => {
              setTypeOpen((v) => !v);
              setTfOpen(false);
            }}
          >
            {CHART_TYPES.find((c) => c.id === chartType)?.label ?? chartType}{" "}
            <span aria-hidden>▾</span>
          </button>
          {typeOpen && (
            <div
              className="sm-chart__menu sm-chart__menu--type"
              role="listbox"
              aria-label="Chart type"
            >
              {CHART_TYPES.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  role="option"
                  aria-selected={c.id === chartType}
                  className={`sm-chart__menu-item${c.id === chartType ? " is-active" : ""}`}
                  onClick={() => {
                    setChartType(c.id);
                    setTypeOpen(false);
                  }}
                >
                  {c.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <button
          type="button"
          className="sm-chart__btn"
          aria-expanded={pickerOpen}
          onClick={() => {
            setPickerOpen((v) => !v);
            setTfOpen(false);
            setTypeOpen(false);
          }}
        >
          ƒ Indicators
        </button>

        <div className="sm-chart__seg" role="group" aria-label="Price scale">
          {SCALE_MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              className={`sm-chart__btn${priceMode === m.id ? " is-active" : ""}`}
              data-testid={`sm-chart-scale-${m.id}`}
              aria-pressed={priceMode === m.id}
              title={m.title}
              onClick={() => {
                setPriceMode(m.id);
                setTfOpen(false);
                setTypeOpen(false);
              }}
            >
              {m.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          className={`sm-chart__btn${showVolume ? " is-active" : ""}`}
          data-testid="sm-chart-volume-toggle"
          aria-pressed={showVolume}
          title="Volume"
          onClick={() => setShowVolume((v) => !v)}
        >
          VOL
        </button>

        <div className="sm-chart__seg" role="group" aria-label="Drawing tools">
          <button
            type="button"
            className={`sm-chart__btn sm-chart__btn--tool${drawTool === "hline" ? " is-active" : ""}`}
            data-testid="sm-chart-draw-hline"
            aria-pressed={drawTool === "hline"}
            aria-label="Horizontal line tool — click the chart to place; Esc cancels"
            title="Horizontal line (Esc cancels)"
            onClick={() => toggleTool("hline")}
          >
            ─
          </button>
          <button
            type="button"
            className={`sm-chart__btn sm-chart__btn--tool${drawTool === "trend" ? " is-active" : ""}`}
            data-testid="sm-chart-draw-trend"
            aria-pressed={drawTool === "trend"}
            aria-label="Trendline tool — click two points; Esc cancels"
            title="Trendline (Esc cancels)"
            onClick={() => toggleTool("trend")}
          >
            ╱
          </button>
          <button
            type="button"
            className={`sm-chart__btn sm-chart__btn--tool sm-chart__btn--fib${
              drawTool === "fib" ? " is-active" : ""
            }`}
            data-testid="sm-chart-draw-fib"
            aria-pressed={drawTool === "fib"}
            aria-label="Fibonacci retracement tool — click two anchors; Esc cancels"
            title="Fibonacci retracement (Esc cancels)"
            onClick={() => toggleTool("fib")}
          >
            FIB
          </button>
          <button
            type="button"
            className={`sm-chart__btn${
              activeTool && !["hline", "trend", "fib"].includes(activeTool.id)
                ? " is-active"
                : ""
            }`}
            data-testid="sm-chart-draw-menu"
            aria-haspopup="menu"
            aria-expanded={drawMenuOpen}
            title="All drawing tools"
            onClick={() => {
              setDrawMenuOpen((v) => !v);
              setViewMenuOpen(false);
              setTfOpen(false);
              setTypeOpen(false);
            }}
          >
            {activeTool && !["hline", "trend", "fib"].includes(activeTool.id)
              ? `${activeTool.glyph} ${activeTool.label}`
              : "Draw"}{" "}
            <span aria-hidden>▾</span>
          </button>
          {drawMenuOpen && (
            <div
              className="sm-chart__menu sm-chart__menu--type sm-chart__menu--draw"
              role="menu"
              aria-label="Drawing tools"
            >
              {drawToolGroups().map(({ group, tools }) => (
                <div key={group} className="sm-chart__menu-group">
                  <span className="sm-chart__menu-title">{group}</span>
                  {tools.map((tool) => (
                    <button
                      key={tool.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={drawTool === tool.id}
                      data-testid={`sm-chart-draw-item-${tool.id}`}
                      className={`sm-chart__menu-item${drawTool === tool.id ? " is-active" : ""}`}
                      title={`${tool.label} — ${tool.hint}; Esc cancels`}
                      onClick={() => toggleTool(tool.id)}
                    >
                      <span className="sm-chart__menu-glyph" aria-hidden>
                        {tool.glyph}
                      </span>
                      {tool.label}
                    </button>
                  ))}
                </div>
              ))}
              <div className="sm-chart__menu-group">
                <button
                  type="button"
                  role="menuitem"
                  className="sm-chart__menu-item"
                  data-testid="sm-chart-draw-clear"
                  disabled={drawings.length === 0}
                  onClick={() => {
                    setDrawings([]);
                    setSelectedDrawing(null);
                    setDrawMenuOpen(false);
                  }}
                >
                  Clear all drawings ({drawings.length})
                </button>
              </div>
            </div>
          )}
        </div>

        <div className="sm-chart__seg sm-chart__compare">
          <input
            value={compareInput}
            onChange={(e) => setCompareInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addCompare();
              }
            }}
            placeholder="+ Compare"
            aria-label="Compare symbol — type a symbol and press Enter"
            title="Add a comparison symbol (percent-normalized line)"
            data-testid="sm-chart-compare-add"
            className="sm-chart__compare-input"
            spellCheck={false}
          />
        </div>
        {compare.map((sym, i) => {
          const entry = compareData[sym];
          const failed = !!entry && (!!entry.error || entry.bars.length === 0);
          return (
            <span
              key={sym}
              className={`sm-chart__chip${failed ? " is-warn" : ""}`}
              data-testid={`sm-chart-compare-chip-${sym}`}
              style={{ color: COMPARE_COLOR_TOKENS[i % COMPARE_COLOR_TOKENS.length] }}
              title={
                failed
                  ? `Compare ${sym} failed — ${entry?.error ?? "no data"}`
                  : entry
                    ? `Compare ${sym} (percent change)`
                    : `Compare ${sym} — loading…`
              }
            >
              {sym}
              <button
                type="button"
                className="sm-chart__chip-x"
                aria-label={`Remove compare ${sym}`}
                onClick={() => removeCompare(sym)}
              >
                ×
              </button>
            </span>
          );
        })}

        <button
          type="button"
          className={`sm-chart__btn${replayOn ? " is-active" : ""}`}
          data-testid="sm-chart-replay-toggle"
          aria-pressed={replayOn}
          title="Bar replay — replays the loaded window only"
          onClick={toggleReplay}
        >
          ↻ Replay
        </button>

        <button
          type="button"
          className="sm-chart__btn"
          data-testid="sm-chart-reset-layout"
          title="Reset chart layout to defaults (clears the saved layout)"
          onClick={resetLayout}
        >
          Reset
        </button>

        <button
          type="button"
          className="sm-chart__btn"
          onClick={() => fitAll(false)}
          title="Fit content (double-click the chart)"
        >
          Fit
        </button>

        <div className="sm-chart__seg" role="group" aria-label="Navigation">
          <button
            type="button"
            className="sm-chart__btn"
            data-testid="sm-chart-latest"
            title="Scroll to the newest bar"
            onClick={scrollToLatest}
          >
            ⇥ Latest
          </button>
          <button
            type="button"
            className="sm-chart__btn sm-chart__btn--tool"
            data-testid="sm-chart-zoom-in"
            aria-label="Zoom in"
            title="Zoom in (+)"
            onClick={() => zoomBy(ZOOM_STEP)}
          >
            +
          </button>
          <button
            type="button"
            className="sm-chart__btn sm-chart__btn--tool"
            data-testid="sm-chart-zoom-out"
            aria-label="Zoom out"
            title="Zoom out (−)"
            onClick={() => zoomBy(1 / ZOOM_STEP)}
          >
            −
          </button>
        </div>

        <div className="sm-chart__seg">
          <button
            type="button"
            className="sm-chart__btn"
            data-testid="sm-chart-view-menu"
            aria-haspopup="menu"
            aria-expanded={viewMenuOpen}
            title="Price marks and clean-up"
            onClick={() => {
              setViewMenuOpen((v) => !v);
              setDrawMenuOpen(false);
              setTfOpen(false);
              setTypeOpen(false);
            }}
          >
            View <span aria-hidden>▾</span>
          </button>
          {viewMenuOpen && (
            <div
              className="sm-chart__menu sm-chart__menu--type sm-chart__menu--view"
              role="menu"
              aria-label="View options"
            >
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={showLastPrice}
                data-testid="sm-chart-toggle-last-price"
                className={`sm-chart__menu-item${showLastPrice ? " is-active" : ""}`}
                onClick={() => setShowLastPrice((v) => !v)}
              >
                {showLastPrice ? "✓ " : ""}Last price line
              </button>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={showHighLow}
                data-testid="sm-chart-toggle-high-low"
                className={`sm-chart__menu-item${showHighLow ? " is-active" : ""}`}
                onClick={() => setShowHighLow((v) => !v)}
              >
                {showHighLow ? "✓ " : ""}High / low marks
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="sm-chart-clear-indicators"
                className="sm-chart__menu-item"
                disabled={instances.length === 0}
                onClick={() => {
                  setInstances([]);
                  setAlertRules([]);
                  setSettingsFor(null);
                  setViewMenuOpen(false);
                }}
              >
                Clear all indicators ({instances.length})
              </button>
              <button
                type="button"
                role="menuitem"
                data-testid="sm-chart-clear-drawings"
                className="sm-chart__menu-item"
                disabled={drawings.length === 0}
                onClick={() => {
                  setDrawings([]);
                  setSelectedDrawing(null);
                  setViewMenuOpen(false);
                }}
              >
                Clear all drawings ({drawings.length})
              </button>
            </div>
          )}
        </div>

        <span
          className="sm-chart__btn is-active"
          role="status"
          title="Automatic live updates"
        >
          LIVE
        </span>

        <div className="sm-chart__spacer" />
        {loading && (
          <Pill tone="muted" variant="soft" withDot={false}>
            loading…
          </Pill>
        )}
        {source && (
          <Pill tone="muted" variant="soft" withDot={false}>
            {source}
          </Pill>
        )}
      </div>

      {replayOn && !compact && (
        <div
          className="sm-chart__replay"
          role="group"
          aria-label="Bar replay transport — loaded window only"
        >
          <button
            type="button"
            className="sm-chart__btn"
            data-testid="sm-chart-replay-play"
            aria-pressed={replayPlaying}
            disabled={bars.length === 0}
            title={replayPlaying ? "Pause" : "Play (2 bars/sec × speed)"}
            onClick={() => setReplayPlaying((v) => !v)}
          >
            {replayPlaying ? "❚❚" : "▶"}
          </button>
          {([1, 2, 5] as const).map((s) => (
            <button
              key={s}
              type="button"
              className={`sm-chart__btn${replaySpeed === s ? " is-active" : ""}`}
              data-testid={`sm-chart-replay-speed-${s}x`}
              aria-pressed={replaySpeed === s}
              onClick={() => setReplaySpeed(s)}
            >
              {s}×
            </button>
          ))}
          <input
            type="range"
            min={0}
            max={Math.max(0, bars.length - 1)}
            step={1}
            value={replayIndex}
            data-testid="sm-chart-replay-slider"
            aria-label={`Bar replay cursor — bar ${Math.min(
              replayIndex + 1,
              Math.max(1, bars.length),
            )} of ${bars.length} (loaded window only)`}
            title="Bar replay — loaded window only"
            className="sm-chart__replay-slider"
            onChange={(e) => {
              setReplayPlaying(false);
              applyReplayCursor(Number(e.target.value));
            }}
          />
          <span className="sm-chart__replay-pos" aria-hidden>
            {bars.length === 0 ? "0/0" : `${replayIndex + 1}/${bars.length}`}
          </span>
        </div>
      )}

      {instances.length > 0 && (
        <div className="sm-chart__tabs" role="tablist" aria-label="Open indicators">
          {instances.map((inst) => {
            const def = indicatorById(inst.indicator);
            return (
              <div key={inst.id} className="sm-chart__tab" role="presentation">
                <button
                  type="button"
                  role="tab"
                  aria-selected={settingsFor === inst.id}
                  className={`sm-chart__tab-btn${inst.visible ? "" : " is-off"}`}
                  onClick={() => setSettingsFor(settingsFor === inst.id ? null : inst.id)}
                  title={`${def?.name ?? inst.indicator} settings`}
                >
                  {def?.name ?? inst.indicator}
                </button>
                <button
                  type="button"
                  className="sm-chart__tab-eye"
                  aria-label={`${inst.visible ? "Hide" : "Show"} ${def?.name ?? inst.indicator}`}
                  onClick={() => toggleIndicator(inst.id)}
                >
                  {inst.visible ? "◉" : "◌"}
                </button>
                <button
                  type="button"
                  className="sm-chart__tab-x"
                  aria-label={`Remove ${def?.name ?? inst.indicator}`}
                  onClick={() => removeIndicator(inst.id)}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
      )}

      {pickerOpen && (
        <div className="sm-chart__picker" role="dialog" aria-label="Add indicator">
          <input
            autoFocus
            value={pickerQuery}
            onChange={(e) => setPickerQuery(e.target.value)}
            placeholder="Search indicators…"
            aria-label="Search indicators"
            className="sm-chart__search"
            spellCheck={false}
          />
          <div className="sm-chart__picker-list">
            {pickerResults.map(([category, defs]) => (
              <div key={category} className="sm-chart__picker-group">
                <span className="sm-chart__menu-title">{category}</span>
                {defs.map((d) => {
                  const active = instances.some((i) => i.indicator === d.id);
                  return (
                    <button
                      key={d.id}
                      type="button"
                      className={`sm-chart__picker-item${active ? " is-active" : ""}`}
                      onClick={() => addIndicator(d)}
                    >
                      <span>{d.name}</span>
                      <span className="sm-chart__picker-meta">
                        {active ? "✓ added" : d.overlayDefault ? "overlay" : "pane"}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))}
            {pickerResults.length === 0 && (
              <div className="sm-chart__picker-empty">
                No indicators match “{pickerQuery}”.
              </div>
            )}
          </div>
          <button
            type="button"
            className="sm-chart__btn sm-chart__picker-close"
            onClick={() => setPickerOpen(false)}
          >
            Done
          </button>
        </div>
      )}

      {settingsInstance && settingsDef && (
        <div
          className="sm-chart__settings"
          role="dialog"
          aria-label={`${settingsDef.name} settings`}
        >
          <div className="sm-chart__settings-head">
            <strong>{settingsDef.name}</strong>
            <button
              type="button"
              className="sm-chart__tab-x"
              aria-label="Close settings"
              onClick={() => setSettingsFor(null)}
            >
              ×
            </button>
          </div>
          <label className="sm-chart__settings-row">
            <span>Pane</span>
            <select
              value={settingsInstance.pane}
              onChange={(e) =>
                setInstances((prev) =>
                  prev.map((i) =>
                    i.id === settingsInstance.id
                      ? { ...i, pane: e.target.value as "overlay" | "separate" }
                      : i,
                  ),
                )
              }
            >
              <option value="overlay">Price pane</option>
              <option value="separate">Separate pane</option>
            </select>
          </label>
          {settingsDef.params.map((param) => (
            <label key={param.key} className="sm-chart__settings-row">
              <span>{param.label}</span>
              {param.kind === "select" ? (
                <select
                  value={String(settingsInstance.params[param.key] ?? param.default)}
                  onChange={(e) => setParam(settingsInstance.id, param.key, e.target.value)}
                >
                  {(param.options ?? []).map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="number"
                  min={param.min}
                  max={param.max}
                  step={param.step ?? 1}
                  value={Number(settingsInstance.params[param.key] ?? param.default)}
                  onChange={(e) =>
                    setParam(settingsInstance.id, param.key, Number(e.target.value))
                  }
                />
              )}
            </label>
          ))}
          <div className="sm-chart__settings-section">
            <span className="sm-chart__menu-title">Alerts</span>
            {settingsRules.map((rule) => (
              <div key={rule.id} className="sm-chart__alert-rule">
                <select
                  value={rule.plotKey}
                  aria-label="Alert plot"
                  onChange={(e) => {
                    const plot = settingsResult?.plots.find(
                      (p) => p.key === e.target.value,
                    );
                    setAlertRule(rule.id, {
                      plotKey: e.target.value,
                      plotLabel: plot?.label ?? e.target.value,
                    });
                  }}
                >
                  {(settingsResult?.plots ?? []).map((p) => (
                    <option key={p.key} value={p.key}>
                      {p.label}
                    </option>
                  ))}
                </select>
                <select
                  value={rule.op}
                  aria-label="Alert operator"
                  onChange={(e) =>
                    setAlertRule(rule.id, { op: e.target.value as AlertRule["op"] })
                  }
                >
                  <option value="crossesAbove">above</option>
                  <option value="crossesBelow">below</option>
                </select>
                <input
                  type="number"
                  step="any"
                  value={rule.value}
                  aria-label="Alert value"
                  onChange={(e) => setAlertRule(rule.id, { value: Number(e.target.value) })}
                />
                <button
                  type="button"
                  className="sm-chart__tab-x"
                  aria-label="Remove alert"
                  onClick={() => removeAlertRule(rule.id)}
                >
                  ×
                </button>
              </div>
            ))}
            <button
              type="button"
              className="sm-chart__btn"
              data-testid="sm-chart-alert-add"
              disabled={(settingsResult?.plots.length ?? 0) === 0}
              title={
                settingsResult && settingsResult.plots.length > 0
                  ? "Add an alert on a plot of this indicator"
                  : "This indicator exposes no plottable series"
              }
              onClick={addAlertRule}
            >
              + Alert
            </button>
          </div>
        </div>
      )}

      <div
        ref={wrapRef}
        className="sm-chart__canvas-wrap"
        style={fill ? { flex: 1, minHeight: 0 } : { height }}
      >
        <canvas
          ref={canvasRef}
          className={`sm-chart__canvas${drawTool ? " is-drawing" : ""}`}
          tabIndex={0}
          role="img"
          aria-label={`Price chart for ${symbol}, ${tf?.label ?? interval}, ${chartType}, ${
            priceMode === "percent" ? "percent scale" : `${priceMode} scale`
          }${drawTool ? `; ${activeTool?.label ?? drawTool} tool active — Esc cancels` : ""}${
            replayOn ? "; bar replay active — loaded window only" : ""
          }. Click a drawing to select it, drag to move it, press Delete to remove it; right-click for the chart menu.`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerLeave={onPointerLeave}
          onDoubleClick={onDoubleClick}
          onKeyDown={onKeyDown}
          onContextMenu={onContextMenu}
        />
        <div
          className="sm-chart__tz"
          style={{ width: PRICE_AXIS_W, height: TIME_AXIS_H }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="sm-chart__tz-btn"
            data-testid="sm-chart-tz"
            aria-haspopup="menu"
            aria-expanded={tzMenuOpen}
            title={`Time zone: ${timeZoneLabel(timeZoneChoice, symbol, appTimeZone)}`}
            onClick={() => setTzMenuOpen((open) => !open)}
          >
            {timeZoneBadge(timeZoneChoice, symbol, Date.now(), appTimeZone)}
          </button>
          {tzMenuOpen && (
            <div
              className="sm-chart__tz-menu"
              role="menu"
              aria-label="Time zone"
              data-testid="sm-chart-tz-menu"
            >
              {TIMEZONE_CHOICES.map((choice) => (
                <button
                  key={choice.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={choice.id === timeZoneChoice}
                  className={`sm-chart__menu-item${choice.id === timeZoneChoice ? " is-active" : ""}`}
                  data-testid={`sm-chart-tz-${choice.id}`}
                  onClick={() => pickTimeZone(choice.id)}
                >
                  <span>
                    {choice.id === "exchange"
                      ? timeZoneLabel("exchange", symbol)
                      : choice.label}
                  </span>
                  <span className="sm-chart__tz-offset">
                    {timeZoneBadge(choice.id, symbol, Date.now())}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
        {contextMenu && (
          <div
            className="sm-chart__context"
            role="menu"
            aria-label="Chart menu"
            data-testid="sm-chart-context-menu"
            style={{ left: contextMenu.x, top: contextMenu.y }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <span className="sm-chart__menu-title">{fmtMenuPrice(contextMenu.price)}</span>
            {contextMenu.drawingId && (
              <button
                type="button"
                role="menuitem"
                className="sm-chart__menu-item"
                data-testid="sm-chart-context-delete"
                onClick={() => {
                  const id = contextMenu.drawingId as string;
                  setDrawings((prev) => removeDrawing(prev, id));
                  setSelectedDrawing(null);
                  setContextMenu(null);
                }}
              >
                Delete drawing
              </button>
            )}
            {onTradeAtPrice && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="sm-chart__menu-item sm-chart__menu-item--buy"
                  data-testid="sm-chart-context-buy"
                  onClick={() => {
                    onTradeAtPrice("buy", contextMenu.price);
                    setContextMenu(null);
                  }}
                >
                  Buy @ {fmtMenuPrice(contextMenu.price)}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="sm-chart__menu-item sm-chart__menu-item--sell"
                  data-testid="sm-chart-context-sell"
                  onClick={() => {
                    onTradeAtPrice("sell", contextMenu.price);
                    setContextMenu(null);
                  }}
                >
                  Sell @ {fmtMenuPrice(contextMenu.price)}
                </button>
              </>
            )}
            <button
              type="button"
              role="menuitem"
              className="sm-chart__menu-item"
              data-testid="sm-chart-context-hline"
              onClick={() => {
                setDrawings((prev) =>
                  addDrawing(prev, "hline", [
                    { index: contextMenu.index, price: contextMenu.price },
                  ]),
                );
                setContextMenu(null);
              }}
            >
              Horizontal line here
            </button>
            <button
              type="button"
              role="menuitem"
              className="sm-chart__menu-item"
              data-testid="sm-chart-context-vline"
              onClick={() => {
                setDrawings((prev) =>
                  addDrawing(
                    prev,
                    "vline",
                    stampPoints(
                      [{ index: contextMenu.index, price: contextMenu.price }],
                      barsRef.current,
                    ),
                  ),
                );
                setContextMenu(null);
              }}
            >
              Vertical line here
            </button>
            <button
              type="button"
              role="menuitem"
              className="sm-chart__menu-item"
              data-testid="sm-chart-context-copy"
              onClick={() => {
                const ok = copyTextToClipboard(String(contextMenu.price));
                if (ok) toast.info("Price copied", fmtMenuPrice(contextMenu.price));
                setContextMenu(null);
              }}
            >
              Copy price
            </button>
            {onAddToWatchlist && (
              <button
                type="button"
                role="menuitem"
                className="sm-chart__menu-item"
                data-testid="sm-chart-context-watch"
                onClick={() => {
                  onAddToWatchlist(symbol);
                  setContextMenu(null);
                }}
              >
                Add {symbol.toUpperCase()} to watchlist
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="sm-chart__menu-item"
              onClick={() => {
                scrollToLatest();
                setContextMenu(null);
              }}
            >
              Scroll to latest
            </button>
          </div>
        )}
        {activeTool && !compact && (
          /* Overlay (not a toolbar row): arming a tool must not reflow the
             toolbar and slide the canvas out from under the pointer. */
          <div className="sm-chart__tool-strip">
            <span data-testid="sm-chart-tool-hint" role="status">
              {activeTool.label} — {activeTool.hint} · Esc cancels
            </span>
            {activeTool.needsText && (
              <input
                value={drawText}
                onChange={(e) => setDrawText(e.target.value.slice(0, DRAWING_TEXT_MAX))}
                placeholder={activeTool.id === "note" ? "Note text…" : "Tag label…"}
                aria-label={`${activeTool.label} text`}
                data-testid="sm-chart-draw-text"
                className="sm-chart__compare-input sm-chart__draw-text"
                spellCheck={false}
              />
            )}
          </div>
        )}
        {bars.length === 0 && !loading && (
          <div className="sm-chart__empty" role="status">
            <strong>No bars</strong>
            <span>
              {fetchError ?? reason ?? "The provider returned no data for this interval."}
            </span>
          </div>
        )}
        {alertLog.length > 0 && (
          <div
            className="sm-chart__alerts"
            data-testid="sm-chart-alert-list"
            role="log"
            aria-label="Indicator alerts (latest 20)"
          >
            {alertLog.map((entry) => (
              <div key={entry.id} className="sm-chart__alert-item" title={entry.title}>
                {entry.text}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default Chart;
