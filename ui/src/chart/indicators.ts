/**
 * showMe chart engine — pure indicator registry (milestone 1, 2026-09-15).
 *
 * Every indicator is a pure function over `Bar[]`: no DOM, no state, no
 * side effects. `IndicatorPlot.data` is always exactly as long as the input
 * and holds `null` (never `NaN`) during warmup or wherever the formula is
 * undefined. Params are read defensively — a missing, malformed or
 * out-of-range value falls back to the declared default.
 *
 * Formula conventions (standard definitions):
 *   - SMA / WMA — simple / linearly-weighted mean over `length`.
 *   - EMA / RSI / ATR / ADX — Wilder: SMA seed, then recursive smoothing.
 *   - MACD signal — EMA of the MACD line, seeded with its own SMA.
 *   - Bollinger — population standard deviation over the same window.
 *   - Ichimoku sense lines are forward-displaced by `base` bars (standard
 *     cloud placement), so the final `base` entries are null.
 *   - VWAP — typical-price volume weighting; rolling when `length > 0`.
 */
import type {
  Bar,
  IndicatorDef,
  IndicatorParamDef,
  IndicatorParams,
  IndicatorPlot,
  IndicatorResult,
  LevelScope,
} from "./types";

type Maybe = number | null;

/* ── numeric helpers ─────────────────────────────────────────────────── */

function paramNum(
  params: IndicatorParams,
  key: string,
  fallback: number,
  min = Number.NEGATIVE_INFINITY,
  max = Number.POSITIVE_INFINITY,
): number {
  const raw = params[key];
  const value =
    typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** Integer period, at least `min` (default 1). */
function periodOf(params: IndicatorParams, key: string, fallback: number, min = 1): number {
  return Math.max(min, Math.round(paramNum(params, key, fallback, min)));
}

/** Replace any non-finite entry with null (the contract never allows NaN). */
function clean(data: (number | null)[]): Maybe[] {
  return data.map((v) => (v !== null && Number.isFinite(v) ? v : null));
}

function finish(
  plots: IndicatorPlot[],
  extra: { levels?: number[]; zeroLine?: boolean } = {},
): IndicatorResult {
  const result: IndicatorResult = {
    plots: plots.map((p) => ({ ...p, data: clean(p.data) })),
  };
  if (extra.levels !== undefined)
    result.levels = extra.levels.filter((v) => Number.isFinite(v));
  if (extra.zeroLine !== undefined) result.zeroLine = extra.zeroLine;
  return result;
}

/* ── rolling window primitives ───────────────────────────────────────── */

function sma(src: number[], period: number): Maybe[] {
  const n = src.length;
  const out: Maybe[] = new Array(n).fill(null);
  if (period < 1 || n < period) return out;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += src[i];
    if (i >= period) sum -= src[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function ema(src: number[], period: number): Maybe[] {
  const n = src.length;
  const out: Maybe[] = new Array(n).fill(null);
  if (period < 1 || n < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += src[i];
  let prev = sum / period;
  out[period - 1] = prev;
  const k = 2 / (period + 1);
  for (let i = period; i < n; i++) {
    prev += k * (src[i] - prev);
    out[i] = prev;
  }
  return out;
}

/** EMA over a series that itself has leading nulls (settles after the seed). */
function emaNullable(src: Maybe[], period: number): Maybe[] {
  const out: Maybe[] = new Array(src.length).fill(null);
  let start = -1;
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== null) {
      start = i;
      break;
    }
  }
  if (start < 0) return out;
  const defined: number[] = [];
  for (let i = start; i < src.length; i++) defined.push(src[i] as number);
  const smoothed = ema(defined, period);
  for (let j = 0; j < smoothed.length; j++) out[start + j] = smoothed[j];
  return out;
}

/** SMA over a series that itself has leading nulls. */
function smaNullable(src: Maybe[], period: number): Maybe[] {
  const out: Maybe[] = new Array(src.length).fill(null);
  let start = -1;
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== null) {
      start = i;
      break;
    }
  }
  if (start < 0) return out;
  const defined: number[] = [];
  for (let i = start; i < src.length; i++) defined.push(src[i] as number);
  const smoothed = sma(defined, period);
  for (let j = 0; j < smoothed.length; j++) out[start + j] = smoothed[j];
  return out;
}

/** Linearly weighted moving average (most recent bar carries weight `period`). */
function wma(src: number[], period: number): Maybe[] {
  const n = src.length;
  const out: Maybe[] = new Array(n).fill(null);
  if (period < 1 || n < period) return out;
  const denom = (period * (period + 1)) / 2;
  for (let i = period - 1; i < n; i++) {
    let sum = 0;
    for (let k = 0; k < period; k++) sum += src[i - period + 1 + k] * (k + 1);
    out[i] = sum / denom;
  }
  return out;
}

/** Population standard deviation over the trailing window. */
function stdev(src: number[], period: number): Maybe[] {
  const n = src.length;
  const out: Maybe[] = new Array(n).fill(null);
  if (period < 1 || n < period) return out;
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    sum += src[i];
    sumSq += src[i] * src[i];
    if (i >= period) {
      const old = src[i - period];
      sum -= old;
      sumSq -= old * old;
    }
    if (i >= period - 1) {
      const mean = sum / period;
      const variance = Math.max(0, sumSq / period - mean * mean);
      out[i] = Math.sqrt(variance);
    }
  }
  return out;
}

/** Wilder's smoothing (SMA seed, then `prev + (x - prev) / period`). */
function wilder(src: number[], period: number): Maybe[] {
  const n = src.length;
  const out: Maybe[] = new Array(n).fill(null);
  if (period < 1 || n < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += src[i];
  let prev = sum / period;
  out[period - 1] = prev;
  for (let i = period; i < n; i++) {
    prev = (prev * (period - 1) + src[i]) / period;
    out[i] = prev;
  }
  return out;
}

function trueRange(bars: Bar[]): number[] {
  const n = bars.length;
  const tr: number[] = new Array(n).fill(0);
  if (n === 0) return tr;
  tr[0] = bars[0].h - bars[0].l;
  for (let i = 1; i < n; i++) {
    tr[i] = Math.max(
      bars[i].h - bars[i].l,
      Math.abs(bars[i].h - bars[i - 1].c),
      Math.abs(bars[i].l - bars[i - 1].c),
    );
  }
  return tr;
}

function rollingExtreme(src: number[], period: number, mode: "max" | "min"): Maybe[] {
  const n = src.length;
  const out: Maybe[] = new Array(n).fill(null);
  if (period < 1 || n < period) return out;
  for (let i = period - 1; i < n; i++) {
    let value = src[i - period + 1];
    for (let k = i - period + 2; k <= i; k++) {
      value = mode === "max" ? Math.max(value, src[k]) : Math.min(value, src[k]);
    }
    out[i] = value;
  }
  return out;
}

function typicalPrices(bars: Bar[]): number[] {
  return bars.map((b) => (b.h + b.l + b.c) / 3);
}

function rsiFromAverages(avgGain: number, avgLoss: number): number {
  if (avgLoss === 0) return 100;
  if (avgGain === 0) return 0;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

/** Wilder RSI, first value at index `period`. */
function rsiSeries(bars: Bar[], period: number): Maybe[] {
  const n = bars.length;
  const out: Maybe[] = new Array(n).fill(null);
  if (period < 1 || n <= period) return out;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const change = bars[i].c - bars[i - 1].c;
    if (change > 0) avgGain += change;
    else avgLoss -= change;
  }
  avgGain /= period;
  avgLoss /= period;
  out[period] = rsiFromAverages(avgGain, avgLoss);
  for (let i = period + 1; i < n; i++) {
    const change = bars[i].c - bars[i - 1].c;
    avgGain = (avgGain * (period - 1) + Math.max(change, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
    out[i] = rsiFromAverages(avgGain, avgLoss);
  }
  return out;
}

/* ── overlays ────────────────────────────────────────────────────────── */

function computeSma(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 20);
  const src = bars.map((b) => b.c);
  return finish([
    {
      key: "sma",
      label: "SMA",
      type: "line",
      color: "var(--accent)",
      data: sma(src, length),
    },
  ]);
}

function computeEma(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 20);
  const src = bars.map((b) => b.c);
  return finish([
    {
      key: "ema",
      label: "EMA",
      type: "line",
      color: "var(--warn)",
      data: ema(src, length),
    },
  ]);
}

function computeWma(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 20);
  const src = bars.map((b) => b.c);
  return finish([
    {
      key: "wma",
      label: "WMA",
      type: "line",
      color: "var(--positive)",
      data: wma(src, length),
    },
  ]);
}

function computeBollinger(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 20);
  const mult = paramNum(params, "mult", 2, 0.1, 20);
  const src = bars.map((b) => b.c);
  const mid = sma(src, length);
  const dev = stdev(src, length);
  const upper: Maybe[] = new Array(bars.length).fill(null);
  const lower: Maybe[] = new Array(bars.length).fill(null);
  for (let i = 0; i < bars.length; i++) {
    const m = mid[i];
    const d = dev[i];
    if (m === null || d === null) continue;
    upper[i] = m + mult * d;
    lower[i] = m - mult * d;
  }
  return finish([
    {
      key: "bbu",
      label: "BB Upper",
      type: "line",
      color: "var(--text-secondary)",
      data: upper,
    },
    { key: "bbm", label: "BB Mid", type: "line", color: "var(--accent)", data: mid },
    {
      key: "bbl",
      label: "BB Lower",
      type: "line",
      color: "var(--text-secondary)",
      data: lower,
    },
  ]);
}

function computeKeltner(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 20);
  const mult = paramNum(params, "mult", 2, 0.1, 20);
  const atrLength = periodOf(params, "atrLength", 10);
  const mid = ema(typicalPrices(bars), length);
  const range = wilder(trueRange(bars), atrLength);
  const upper: Maybe[] = new Array(bars.length).fill(null);
  const lower: Maybe[] = new Array(bars.length).fill(null);
  for (let i = 0; i < bars.length; i++) {
    const m = mid[i];
    const a = range[i];
    if (m === null || a === null) continue;
    upper[i] = m + mult * a;
    lower[i] = m - mult * a;
  }
  return finish([
    {
      key: "kcu",
      label: "Keltner Upper",
      type: "line",
      color: "var(--positive)",
      data: upper,
    },
    {
      key: "kcm",
      label: "Keltner Mid",
      type: "line",
      color: "var(--text-secondary)",
      data: mid,
    },
    {
      key: "kcl",
      label: "Keltner Lower",
      type: "line",
      color: "var(--negative)",
      data: lower,
    },
  ]);
}

function computeDonchian(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 20);
  const upper = rollingExtreme(
    bars.map((b) => b.h),
    length,
    "max",
  );
  const lower = rollingExtreme(
    bars.map((b) => b.l),
    length,
    "min",
  );
  const mid: Maybe[] = new Array(bars.length).fill(null);
  for (let i = 0; i < bars.length; i++) {
    const u = upper[i];
    const l = lower[i];
    if (u !== null && l !== null) mid[i] = (u + l) / 2;
  }
  return finish([
    {
      key: "dcu",
      label: "Donchian Upper",
      type: "line",
      color: "var(--positive)",
      data: upper,
    },
    {
      key: "dcm",
      label: "Donchian Mid",
      type: "line",
      color: "var(--text-secondary)",
      data: mid,
    },
    {
      key: "dcl",
      label: "Donchian Lower",
      type: "line",
      color: "var(--negative)",
      data: lower,
    },
  ]);
}

function computePsar(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const step = paramNum(params, "step", 0.02, 0.001, 1);
  const maxAf = paramNum(params, "max", 0.2, 0.001, 5);
  const n = bars.length;
  const out: Maybe[] = new Array(n).fill(null);
  if (n >= 2) {
    let up = bars[1].c >= bars[0].c;
    let sar = up ? Math.min(bars[0].l, bars[1].l) : Math.max(bars[0].h, bars[1].h);
    let ep = up ? Math.max(bars[0].h, bars[1].h) : Math.min(bars[0].l, bars[1].l);
    let af = step;
    out[1] = sar;
    for (let i = 2; i < n; i++) {
      let next = sar + af * (ep - sar);
      if (up) {
        next = Math.min(next, bars[i - 1].l, bars[i - 2].l);
        if (bars[i].l < next) {
          up = false;
          next = ep;
          ep = bars[i].l;
          af = step;
        } else if (bars[i].h > ep) {
          ep = bars[i].h;
          af = Math.min(af + step, maxAf);
        }
      } else {
        next = Math.max(next, bars[i - 1].h, bars[i - 2].h);
        if (bars[i].h > next) {
          up = true;
          next = ep;
          ep = bars[i].h;
          af = step;
        } else if (bars[i].l < ep) {
          ep = bars[i].l;
          af = Math.min(af + step, maxAf);
        }
      }
      sar = next;
      out[i] = sar;
    }
  }
  return finish([
    { key: "psar", label: "Parabolic SAR", type: "dots", color: "var(--warn)", data: out },
  ]);
}

function computeSupertrend(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const atrLength = periodOf(params, "atrLength", 10);
  const mult = paramNum(params, "mult", 3, 0.1, 50);
  const n = bars.length;
  const atr = wilder(trueRange(bars), atrLength);
  const st: Maybe[] = new Array(n).fill(null);
  const dir: Maybe[] = new Array(n).fill(null);
  let finalUpper = 0;
  let finalLower = 0;
  let trendUp = true;
  let started = false;
  for (let i = 0; i < n; i++) {
    const a = atr[i];
    if (a === null) continue;
    const hl2 = (bars[i].h + bars[i].l) / 2;
    const upper = hl2 + mult * a;
    const lower = hl2 - mult * a;
    if (!started) {
      finalUpper = upper;
      finalLower = lower;
      trendUp = bars[i].c >= lower;
      started = true;
    } else {
      finalUpper = upper < finalUpper || bars[i - 1].c > finalUpper ? upper : finalUpper;
      finalLower = lower > finalLower || bars[i - 1].c < finalLower ? lower : finalLower;
      if (trendUp && bars[i].c < finalLower) trendUp = false;
      else if (!trendUp && bars[i].c > finalUpper) trendUp = true;
    }
    st[i] = trendUp ? finalLower : finalUpper;
    dir[i] = trendUp ? 1 : -1;
  }
  return finish([
    { key: "st", label: "SuperTrend", type: "line", color: "var(--accent)", data: st },
    {
      key: "trend",
      label: "Direction",
      type: "line",
      color: "var(--text-secondary)",
      data: dir,
    },
  ]);
}

function computeIchimoku(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const conv = periodOf(params, "conv", 9);
  const base = periodOf(params, "base", 26);
  const spanBLength = periodOf(params, "spanB", 52);
  const n = bars.length;
  const highs = bars.map((b) => b.h);
  const lows = bars.map((b) => b.l);
  const hiConv = rollingExtreme(highs, conv, "max");
  const loConv = rollingExtreme(lows, conv, "min");
  const hiBase = rollingExtreme(highs, base, "max");
  const loBase = rollingExtreme(lows, base, "min");
  const hiSpan = rollingExtreme(highs, spanBLength, "max");
  const loSpan = rollingExtreme(lows, spanBLength, "min");
  const tenkan: Maybe[] = new Array(n).fill(null);
  const kijun: Maybe[] = new Array(n).fill(null);
  const senkouA: Maybe[] = new Array(n).fill(null);
  const senkouB: Maybe[] = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const hc = hiConv[i];
    const lc = loConv[i];
    if (hc !== null && lc !== null) tenkan[i] = (hc + lc) / 2;
    const hb = hiBase[i];
    const lb = loBase[i];
    if (hb !== null && lb !== null) kijun[i] = (hb + lb) / 2;
    const tk = tenkan[i];
    const kj = kijun[i];
    const target = i + base;
    if (tk !== null && kj !== null && target < n) senkouA[target] = (tk + kj) / 2;
    const hs = hiSpan[i];
    const ls = loSpan[i];
    if (hs !== null && ls !== null && target < n) senkouB[target] = (hs + ls) / 2;
  }
  return finish([
    {
      key: "tenkan",
      label: "Tenkan-sen",
      type: "line",
      color: "var(--accent)",
      data: tenkan,
    },
    { key: "kijun", label: "Kijun-sen", type: "line", color: "var(--warn)", data: kijun },
    {
      key: "senkouA",
      label: "Senkou A",
      type: "line",
      color: "var(--positive)",
      data: senkouA,
    },
    {
      key: "senkouB",
      label: "Senkou B",
      type: "line",
      color: "var(--negative)",
      data: senkouB,
    },
  ]);
}

/* ── oscillator panes ────────────────────────────────────────────────── */

function computeRsi(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 14);
  return finish(
    [
      {
        key: "rsi",
        label: "RSI",
        type: "line",
        color: "var(--accent)",
        data: rsiSeries(bars, length),
      },
    ],
    { levels: [30, 70] },
  );
}

function computeMacd(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const fast = periodOf(params, "fast", 12);
  const slow = periodOf(params, "slow", 26);
  const signalPeriod = periodOf(params, "signal", 9);
  const closes = bars.map((b) => b.c);
  const fastEma = ema(closes, fast);
  const slowEma = ema(closes, slow);
  const macd: Maybe[] = closes.map((_, i) => {
    const f = fastEma[i];
    const s = slowEma[i];
    return f !== null && s !== null ? f - s : null;
  });
  const signal = emaNullable(macd, signalPeriod);
  const hist: Maybe[] = macd.map((m, i) => {
    const s = signal[i];
    return m !== null && s !== null ? m - s : null;
  });
  return finish(
    [
      { key: "macd", label: "MACD", type: "line", color: "var(--accent)", data: macd },
      { key: "signal", label: "Signal", type: "line", color: "var(--warn)", data: signal },
      {
        key: "hist",
        label: "Histogram",
        type: "histogram",
        color: "var(--positive)",
        colorDown: "var(--negative)",
        data: hist,
      },
    ],
    { zeroLine: true },
  );
}

function computeStochastic(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const kLength = periodOf(params, "kLength", 14);
  const kSmooth = periodOf(params, "kSmooth", 3);
  const dSmooth = periodOf(params, "dSmooth", 3);
  const hh = rollingExtreme(
    bars.map((b) => b.h),
    kLength,
    "max",
  );
  const ll = rollingExtreme(
    bars.map((b) => b.l),
    kLength,
    "min",
  );
  const raw: Maybe[] = bars.map((b, i) => {
    const hi = hh[i];
    const lo = ll[i];
    if (hi === null || lo === null) return null;
    const range = hi - lo;
    return range > 0 ? ((b.c - lo) / range) * 100 : 50;
  });
  const k = smaNullable(raw, kSmooth);
  const d = smaNullable(k, dSmooth);
  return finish(
    [
      { key: "k", label: "%K", type: "line", color: "var(--accent)", data: k },
      { key: "d", label: "%D", type: "line", color: "var(--warn)", data: d },
    ],
    { levels: [20, 80] },
  );
}

function computeAtr(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 14);
  return finish([
    {
      key: "atr",
      label: "ATR",
      type: "line",
      color: "var(--warn)",
      data: wilder(trueRange(bars), length),
    },
  ]);
}

function computeAdx(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 14);
  const n = bars.length;
  const adx: Maybe[] = new Array(n).fill(null);
  const plusDI: Maybe[] = new Array(n).fill(null);
  const minusDI: Maybe[] = new Array(n).fill(null);
  const tr = trueRange(bars);
  if (n > length) {
    const plusDM: number[] = new Array(n).fill(0);
    const minusDM: number[] = new Array(n).fill(0);
    for (let i = 1; i < n; i++) {
      const up = bars[i].h - bars[i - 1].h;
      const down = bars[i - 1].l - bars[i].l;
      plusDM[i] = up > down && up > 0 ? up : 0;
      minusDM[i] = down > up && down > 0 ? down : 0;
    }
    let sTR = 0;
    let sPlus = 0;
    let sMinus = 0;
    for (let i = 1; i <= length; i++) {
      sTR += tr[i];
      sPlus += plusDM[i];
      sMinus += minusDM[i];
    }
    const dx: Maybe[] = new Array(n).fill(null);
    for (let i = length; i < n; i++) {
      if (i > length) {
        sTR = sTR - sTR / length + tr[i];
        sPlus = sPlus - sPlus / length + plusDM[i];
        sMinus = sMinus - sMinus / length + minusDM[i];
      }
      const p = sTR > 0 ? (100 * sPlus) / sTR : 0;
      const m = sTR > 0 ? (100 * sMinus) / sTR : 0;
      plusDI[i] = p;
      minusDI[i] = m;
      const total = p + m;
      dx[i] = total > 0 ? (100 * Math.abs(p - m)) / total : 0;
    }
    if (n >= 2 * length) {
      let seed = 0;
      for (let i = length; i < 2 * length; i++) seed += dx[i] as number;
      let prev = seed / length;
      adx[2 * length - 1] = prev;
      for (let i = 2 * length; i < n; i++) {
        prev = (prev * (length - 1) + (dx[i] as number)) / length;
        adx[i] = prev;
      }
    }
  }
  return finish(
    [
      { key: "adx", label: "ADX", type: "line", color: "var(--accent)", data: adx },
      { key: "plusDI", label: "+DI", type: "line", color: "var(--positive)", data: plusDI },
      {
        key: "minusDI",
        label: "-DI",
        type: "line",
        color: "var(--negative)",
        data: minusDI,
      },
    ],
    { levels: [25] },
  );
}

function computeCci(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 20);
  const n = bars.length;
  const tp = typicalPrices(bars);
  const ma = sma(tp, length);
  const out: Maybe[] = new Array(n).fill(null);
  for (let i = length - 1; i < n; i++) {
    const m = ma[i];
    if (m === null) continue;
    let deviation = 0;
    for (let k = i - length + 1; k <= i; k++) deviation += Math.abs(tp[k] - m);
    deviation /= length;
    out[i] = deviation > 0 ? (tp[i] - m) / (0.015 * deviation) : 0;
  }
  return finish(
    [{ key: "cci", label: "CCI", type: "line", color: "var(--accent)", data: out }],
    { levels: [-100, 100], zeroLine: true },
  );
}

function computeWilliamsR(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 14);
  const n = bars.length;
  const hh = rollingExtreme(
    bars.map((b) => b.h),
    length,
    "max",
  );
  const ll = rollingExtreme(
    bars.map((b) => b.l),
    length,
    "min",
  );
  const out: Maybe[] = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const hi = hh[i];
    const lo = ll[i];
    if (hi === null || lo === null) continue;
    const range = hi - lo;
    out[i] = range > 0 ? (-100 * (hi - bars[i].c)) / range : -50;
  }
  return finish(
    [{ key: "wr", label: "Williams %R", type: "line", color: "var(--warn)", data: out }],
    { levels: [-20, -80] },
  );
}

function computeObv(bars: Bar[]): IndicatorResult {
  const n = bars.length;
  const out: Maybe[] = new Array(n).fill(null);
  if (n > 0) {
    let value = 0;
    out[0] = 0;
    for (let i = 1; i < n; i++) {
      if (bars[i].c > bars[i - 1].c) value += bars[i].v;
      else if (bars[i].c < bars[i - 1].c) value -= bars[i].v;
      out[i] = value;
    }
  }
  return finish([
    { key: "obv", label: "OBV", type: "line", color: "var(--accent)", data: out },
  ]);
}

function mfiValue(positive: number, negative: number): number {
  if (negative === 0) return positive === 0 ? 50 : 100;
  if (positive === 0) return 0;
  return 100 - 100 / (1 + positive / negative);
}

function computeMfi(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 14);
  const n = bars.length;
  const out: Maybe[] = new Array(n).fill(null);
  if (n > length) {
    const positive: number[] = new Array(n).fill(0);
    const negative: number[] = new Array(n).fill(0);
    for (let i = 1; i < n; i++) {
      const tp = (bars[i].h + bars[i].l + bars[i].c) / 3;
      const prevTp = (bars[i - 1].h + bars[i - 1].l + bars[i - 1].c) / 3;
      const flow = tp * bars[i].v;
      if (tp > prevTp) positive[i] = flow;
      else if (tp < prevTp) negative[i] = flow;
    }
    let sumPos = 0;
    let sumNeg = 0;
    for (let i = 1; i <= length; i++) {
      sumPos += positive[i];
      sumNeg += negative[i];
    }
    out[length] = mfiValue(sumPos, sumNeg);
    for (let i = length + 1; i < n; i++) {
      sumPos += positive[i] - positive[i - length];
      sumNeg += negative[i] - negative[i - length];
      out[i] = mfiValue(sumPos, sumNeg);
    }
  }
  return finish(
    [{ key: "mfi", label: "MFI", type: "line", color: "var(--accent)", data: out }],
    { levels: [20, 80] },
  );
}

function computeRoc(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 12);
  const n = bars.length;
  const out: Maybe[] = new Array(n).fill(null);
  for (let i = length; i < n; i++) {
    const base = bars[i - length].c;
    if (base !== 0) out[i] = (100 * (bars[i].c - base)) / base;
  }
  return finish(
    [{ key: "roc", label: "ROC", type: "line", color: "var(--text-secondary)", data: out }],
    { zeroLine: true },
  );
}

function computeVolume(bars: Bar[]): IndicatorResult {
  return finish([
    {
      key: "volume",
      label: "Volume",
      type: "histogram",
      color: "var(--text-secondary)",
      data: bars.map((b) => b.v),
    },
  ]);
}

function computeStochRsi(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 14);
  const kPeriod = periodOf(params, "k", 3);
  const dPeriod = periodOf(params, "d", 3);
  const n = bars.length;
  const rsi = rsiSeries(bars, length);
  const raw: Maybe[] = new Array(n).fill(null);
  for (let i = length - 1; i < n; i++) {
    let lo = Number.POSITIVE_INFINITY;
    let hi = Number.NEGATIVE_INFINITY;
    let complete = true;
    for (let k = i - length + 1; k <= i; k++) {
      const v = rsi[k];
      if (v === null) {
        complete = false;
        break;
      }
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    if (!complete) continue;
    const last = rsi[i];
    if (last === null) continue;
    raw[i] = hi > lo ? ((last - lo) / (hi - lo)) * 100 : 50;
  }
  const k = smaNullable(raw, kPeriod);
  const d = smaNullable(k, dPeriod);
  return finish(
    [
      { key: "k", label: "%K", type: "line", color: "var(--accent)", data: k },
      { key: "d", label: "%D", type: "line", color: "var(--warn)", data: d },
    ],
    { levels: [20, 80] },
  );
}

function computeUltimate(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const p1 = periodOf(params, "p1", 7);
  const p2 = periodOf(params, "p2", 14);
  const p3 = periodOf(params, "p3", 28);
  const n = bars.length;
  const buyingPressure: number[] = new Array(n).fill(0);
  const trueRangeU: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    buyingPressure[i] = bars[i].c - Math.min(bars[i].l, bars[i - 1].c);
    trueRangeU[i] = Math.max(bars[i].h, bars[i - 1].c) - Math.min(bars[i].l, bars[i - 1].c);
  }
  const out: Maybe[] = new Array(n).fill(null);
  for (let i = p3; i < n; i++) {
    let bp1 = 0;
    let tr1 = 0;
    let bp2 = 0;
    let tr2 = 0;
    let bp3 = 0;
    let tr3 = 0;
    for (let k = i - p1 + 1; k <= i; k++) {
      bp1 += buyingPressure[k];
      tr1 += trueRangeU[k];
    }
    for (let k = i - p2 + 1; k <= i; k++) {
      bp2 += buyingPressure[k];
      tr2 += trueRangeU[k];
    }
    for (let k = i - p3 + 1; k <= i; k++) {
      bp3 += buyingPressure[k];
      tr3 += trueRangeU[k];
    }
    if (tr1 === 0 || tr2 === 0 || tr3 === 0) continue;
    out[i] = (100 * (4 * (bp1 / tr1) + 2 * (bp2 / tr2) + bp3 / tr3)) / 7;
  }
  return finish(
    [
      {
        key: "uo",
        label: "Ultimate Oscillator",
        type: "line",
        color: "var(--accent)",
        data: out,
      },
    ],
    { levels: [30, 70] },
  );
}

function computeCmf(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 20);
  const n = bars.length;
  const out: Maybe[] = new Array(n).fill(null);
  let sumFlow = 0;
  let sumVolume = 0;
  for (let i = 0; i < n; i++) {
    const range = bars[i].h - bars[i].l;
    const mfm = range > 0 ? (bars[i].c - bars[i].l - (bars[i].h - bars[i].c)) / range : 0;
    sumFlow += mfm * bars[i].v;
    sumVolume += bars[i].v;
    if (i >= length) {
      const old = bars[i - length];
      const oldRange = old.h - old.l;
      const oldMfm = oldRange > 0 ? (old.c - old.l - (old.h - old.c)) / oldRange : 0;
      sumFlow -= oldMfm * old.v;
      sumVolume -= old.v;
    }
    if (i >= length - 1) out[i] = sumVolume > 0 ? sumFlow / sumVolume : 0;
  }
  return finish(
    [{ key: "cmf", label: "Chaikin MF", type: "line", color: "var(--warn)", data: out }],
    { zeroLine: true },
  );
}

/* ── milestone 4: extended studies ───────────────────────────────────── */

const DAY_MS = 86_400_000;

function paramStr(
  params: IndicatorParams,
  key: string,
  fallback: string,
  allowed: readonly string[],
): string {
  const raw = params[key];
  return typeof raw === "string" && allowed.includes(raw) ? raw : fallback;
}

/** Median spacing between consecutive bars (ms); 0 when unknown. */
function barSpacingMs(bars: Bar[]): number {
  const gaps: number[] = [];
  for (let i = 1; i < bars.length && gaps.length < 64; i++) {
    const gap = bars[i].t - bars[i - 1].t;
    if (Number.isFinite(gap) && gap > 0) gaps.push(gap);
  }
  if (gaps.length === 0) return 0;
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}

type PeriodAnchor = "session" | "week" | "month";

/** Calendar bucket (UTC) a timestamp falls in: day, ISO-style week or month. */
function periodKey(tMs: number, anchor: PeriodAnchor): number {
  if (anchor === "month") {
    const d = new Date(tMs);
    return d.getUTCFullYear() * 12 + d.getUTCMonth();
  }
  const day = Math.floor(tMs / DAY_MS);
  /* epoch day 0 was a Thursday; +3 makes Monday the first day of a bucket */
  return anchor === "week" ? Math.floor((day + 3) / 7) : day;
}

/** Shift a series forward by `by` bars (values past the end are dropped). */
function shiftForward(src: Maybe[], by: number): Maybe[] {
  const out: Maybe[] = new Array(src.length).fill(null);
  for (let i = 0; i + by < src.length; i++) out[i + by] = src[i];
  return out;
}

/** Trailing sum over `period` values; null until the window is full. */
function rollingSum(src: number[], period: number, from = 0): Maybe[] {
  const n = src.length;
  const out: Maybe[] = new Array(n).fill(null);
  let sum = 0;
  for (let i = from; i < n; i++) {
    sum += src[i];
    if (i - from >= period) sum -= src[i - period];
    if (i - from >= period - 1) out[i] = sum;
  }
  return out;
}

/** WMA over a series with leading nulls. */
function wmaNullable(src: Maybe[], period: number): Maybe[] {
  const out: Maybe[] = new Array(src.length).fill(null);
  const start = src.findIndex((v) => v !== null);
  if (start < 0) return out;
  const smoothed = wma(src.slice(start) as number[], period);
  for (let j = 0; j < smoothed.length; j++) out[start + j] = smoothed[j];
  return out;
}

/**
 * VWAP with a real anchor. "auto" resets every UTC session on intraday bars
 * and runs cumulatively on daily-or-longer bars (a per-bar "session" VWAP on
 * daily data would just redraw the typical price). `length > 0` is a rolling
 * window. Optional ±σ bands use the volume-weighted variance of the typical
 * price around the VWAP over the same window.
 */
function vwapCore(
  bars: Bar[],
  length: number,
  anchor: "auto" | "all" | PeriodAnchor,
  bandMult: number,
): { vwap: Maybe[]; upper: Maybe[]; lower: Maybe[] } {
  const n = bars.length;
  const vwap: Maybe[] = new Array(n).fill(null);
  const upper: Maybe[] = new Array(n).fill(null);
  const lower: Maybe[] = new Array(n).fill(null);
  const resolved: "all" | PeriodAnchor =
    anchor === "auto"
      ? barSpacingMs(bars) > 0 && barSpacingMs(bars) < DAY_MS
        ? "session"
        : "all"
      : anchor;
  let sumPV = 0;
  let sumV = 0;
  let sumP2V = 0;
  let key: number | null = null;
  for (let i = 0; i < n; i++) {
    const tp = (bars[i].h + bars[i].l + bars[i].c) / 3;
    const v = bars[i].v;
    if (length === 0 && resolved !== "all") {
      const k = periodKey(bars[i].t, resolved);
      if (key !== null && k !== key) {
        sumPV = 0;
        sumV = 0;
        sumP2V = 0;
      }
      key = k;
    }
    sumPV += tp * v;
    sumV += v;
    sumP2V += tp * tp * v;
    if (length > 0 && i >= length) {
      const old = bars[i - length];
      const oldTp = (old.h + old.l + old.c) / 3;
      sumPV -= oldTp * old.v;
      sumV -= old.v;
      sumP2V -= oldTp * oldTp * old.v;
    }
    if (length > 0 && i < length - 1) continue;
    if (!(sumV > 0)) continue;
    const value = sumPV / sumV;
    vwap[i] = value;
    if (bandMult > 0) {
      const sd = Math.sqrt(Math.max(0, sumP2V / sumV - value * value));
      upper[i] = value + bandMult * sd;
      lower[i] = value - bandMult * sd;
    }
  }
  return { vwap, upper, lower };
}

function computeVwap(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = Math.round(paramNum(params, "length", 0, 0));
  const anchor = paramStr(params, "anchor", "auto", [
    "auto",
    "session",
    "week",
    "month",
    "all",
  ]) as "auto" | "all" | PeriodAnchor;
  const bands = paramNum(params, "bands", 0, 0, 10);
  const core = vwapCore(bars, length, anchor, bands);
  const plots: IndicatorPlot[] = [
    { key: "vwap", label: "VWAP", type: "line", color: "var(--warn)", data: core.vwap },
  ];
  if (bands > 0) {
    plots.push(
      {
        key: "vwapU",
        label: `+${bands}σ`,
        type: "line",
        color: "var(--text-secondary)",
        data: core.upper,
      },
      {
        key: "vwapL",
        label: `-${bands}σ`,
        type: "line",
        color: "var(--text-secondary)",
        data: core.lower,
      },
    );
  }
  return finish(plots);
}

/** Average price: cumulative turnover ÷ cumulative volume over the window. */
function computeAvp(bars: Bar[]): IndicatorResult {
  return finish([
    {
      key: "avp",
      label: "AVP",
      type: "line",
      color: "var(--warn)",
      data: vwapCore(bars, 0, "all", 0).vwap,
    },
  ]);
}

const PIVOT_TYPES = ["standard", "fibonacci", "camarilla", "woodie"] as const;
const PIVOT_BASES = ["auto", "prev-bar", "prev-day", "prev-week", "prev-month"] as const;

/**
 * Floor-trader pivots from the PREVIOUS completed period — the standard
 * construction (today's levels come from yesterday's high / low / close).
 * "auto" picks the prior UTC day for intraday bars, the prior month for
 * daily bars and the prior bar otherwise. When the loaded window holds no
 * earlier period the prior bar is used; a single bar uses itself.
 */
function pivotSource(
  bars: Bar[],
  basis: string,
): { h: number; l: number; c: number; from: number } | null {
  const n = bars.length;
  if (n === 0) return null;
  const prevBar = bars[n >= 2 ? n - 2 : n - 1];
  /* The levels apply from the first bar of the current period onward. */
  const fallback = { h: prevBar.h, l: prevBar.l, c: prevBar.c, from: n - 1 };
  let anchor: PeriodAnchor | null = null;
  if (basis === "prev-day") anchor = "session";
  else if (basis === "prev-week") anchor = "week";
  else if (basis === "prev-month") anchor = "month";
  else if (basis === "auto") {
    const spacing = barSpacingMs(bars);
    if (spacing > 0 && spacing < DAY_MS) anchor = "session";
    else if (spacing >= DAY_MS && spacing < 7 * DAY_MS) anchor = "month";
  }
  if (anchor === null) return fallback;
  const current = periodKey(bars[n - 1].t, anchor);
  let end = n - 1;
  while (end >= 0 && periodKey(bars[end].t, anchor) === current) end--;
  if (end < 0) return fallback;
  const prevKey = periodKey(bars[end].t, anchor);
  let h = Number.NEGATIVE_INFINITY;
  let l = Number.POSITIVE_INFINITY;
  for (let i = end; i >= 0 && periodKey(bars[i].t, anchor) === prevKey; i--) {
    h = Math.max(h, bars[i].h);
    l = Math.min(l, bars[i].l);
  }
  return { h, l, c: bars[end].c, from: end + 1 };
}

function computePivot(bars: Bar[], params: IndicatorParams = {}): IndicatorResult {
  const type = paramStr(params, "type", "standard", PIVOT_TYPES);
  const basis = paramStr(params, "basis", "auto", PIVOT_BASES);
  const src = pivotSource(bars, basis);
  if (!src) return { plots: [], levels: [], levelLabels: [] };
  const { h, l, c, from } = src;
  const range = h - l;
  let p = (h + l + c) / 3;
  let r: [number, number, number];
  let s: [number, number, number];
  if (type === "fibonacci") {
    r = [p + 0.382 * range, p + 0.618 * range, p + range];
    s = [p - 0.382 * range, p - 0.618 * range, p - range];
  } else if (type === "camarilla") {
    r = [c + (range * 1.1) / 12, c + (range * 1.1) / 6, c + (range * 1.1) / 4];
    s = [c - (range * 1.1) / 12, c - (range * 1.1) / 6, c - (range * 1.1) / 4];
  } else {
    if (type === "woodie") p = (h + l + 2 * c) / 4;
    r = [2 * p - l, p + range, h + 2 * (p - l)];
    s = [2 * p - h, p - range, l - 2 * (h - p)];
  }
  const rows: { label: string; value: number }[] = [
    { label: "S3", value: s[2] },
    { label: "S2", value: s[1] },
    { label: "S1", value: s[0] },
    { label: "P", value: p },
    { label: "R1", value: r[0] },
    { label: "R2", value: r[1] },
    { label: "R3", value: r[2] },
  ].filter((row) => Number.isFinite(row.value));
  /* Every pivot level holds from the current period's first bar onward. */
  const last = bars.length - 1;
  return {
    plots: [],
    levels: rows.map((x) => x.value),
    levelLabels: rows.map((x) => x.label),
    levelScopes: rows.map((): LevelScope => ({ kind: "span", from, to: last })),
  };
}

/**
 * Automatic support / resistance: confirmed swing highs and lows (a bar that
 * beats `swing` neighbours on both sides) are merged into zones whose width
 * is `tolerance` percent of price; the zones with the most touches win.
 * Only confirmed swings count, so the newest `swing` bars never create a
 * level — nothing repaints as the last bar moves.
 */
function computeAutoSr(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const swing = periodOf(params, "swing", 3);
  const tolerance = paramNum(params, "tolerance", 0.5, 0.01, 10) / 100;
  const maxLevels = periodOf(params, "max", 6);
  const n = bars.length;
  /* Each confirmed swing keeps the index of the bar that produced it, so a
     zone knows which bars it was touched on (its scope for the autofit). */
  const pivots: { price: number; bar: number }[] = [];
  for (let i = swing; i < n - swing; i++) {
    let isHigh = true;
    let isLow = true;
    for (let k = 1; k <= swing; k++) {
      if (bars[i].h <= bars[i - k].h || bars[i].h < bars[i + k].h) isHigh = false;
      if (bars[i].l >= bars[i - k].l || bars[i].l > bars[i + k].l) isLow = false;
    }
    if (isHigh) pivots.push({ price: bars[i].h, bar: i });
    if (isLow) pivots.push({ price: bars[i].l, bar: i });
  }
  pivots.sort((a, b) => a.price - b.price);
  const zones: { price: number; touches: number; bars: number[] }[] = [];
  let i = 0;
  while (i < pivots.length) {
    const ref = pivots[i].price;
    let sum = 0;
    const touched: number[] = [];
    let j = i;
    while (j < pivots.length && pivots[j].price <= ref * (1 + tolerance)) {
      sum += pivots[j].price;
      touched.push(pivots[j].bar);
      j += 1;
    }
    if (touched.length >= 2) {
      zones.push({ price: sum / touched.length, touches: touched.length, bars: touched });
    }
    i = j;
  }
  zones.sort((a, b) => b.touches - a.touches || a.price - b.price);
  const top = zones.slice(0, maxLevels).sort((a, b) => a.price - b.price);
  return {
    plots: [],
    levels: top.map((z) => z.price),
    levelLabels: top.map((z) => `S/R ×${z.touches}`),
    levelScopes: top.map((z): LevelScope => ({ kind: "touches", bars: z.bars })),
  };
}

function computeBbi(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const closes = bars.map((b) => b.c);
  const mas = [
    sma(closes, periodOf(params, "p1", 3)),
    sma(closes, periodOf(params, "p2", 6)),
    sma(closes, periodOf(params, "p3", 12)),
    sma(closes, periodOf(params, "p4", 24)),
  ];
  const out: Maybe[] = closes.map((_, i) => {
    let sum = 0;
    for (const ma of mas) {
      const v = ma[i];
      if (v === null) return null;
      sum += v;
    }
    return sum / 4;
  });
  return finish([
    { key: "bbi", label: "BBI", type: "line", color: "var(--accent)", data: out },
  ]);
}

function computeDema(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 20);
  const e1 = ema(
    bars.map((b) => b.c),
    length,
  );
  const e2 = emaNullable(e1, length);
  const out: Maybe[] = e1.map((v, i) => {
    const w = e2[i];
    return v !== null && w !== null ? 2 * v - w : null;
  });
  return finish([
    { key: "dema", label: "DEMA", type: "line", color: "var(--accent)", data: out },
  ]);
}

function computeTema(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 20);
  const e1 = ema(
    bars.map((b) => b.c),
    length,
  );
  const e2 = emaNullable(e1, length);
  const e3 = emaNullable(e2, length);
  const out: Maybe[] = e1.map((v, i) => {
    const w = e2[i];
    const z = e3[i];
    return v !== null && w !== null && z !== null ? 3 * v - 3 * w + z : null;
  });
  return finish([
    { key: "tema", label: "TEMA", type: "line", color: "var(--warn)", data: out },
  ]);
}

function computeHma(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 20, 2);
  const closes = bars.map((b) => b.c);
  const half = wma(closes, Math.max(1, Math.round(length / 2)));
  const full = wma(closes, length);
  const raw: Maybe[] = closes.map((_, i) => {
    const a = half[i];
    const b = full[i];
    return a !== null && b !== null ? 2 * a - b : null;
  });
  const out = wmaNullable(raw, Math.max(1, Math.round(Math.sqrt(length))));
  return finish([
    { key: "hma", label: "HMA", type: "line", color: "var(--positive)", data: out },
  ]);
}

function computeKdj(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 9);
  const kSmooth = periodOf(params, "kSmooth", 3);
  const dSmooth = periodOf(params, "dSmooth", 3);
  const n = bars.length;
  const hh = rollingExtreme(
    bars.map((b) => b.h),
    length,
    "max",
  );
  const ll = rollingExtreme(
    bars.map((b) => b.l),
    length,
    "min",
  );
  const k: Maybe[] = new Array(n).fill(null);
  const d: Maybe[] = new Array(n).fill(null);
  const j: Maybe[] = new Array(n).fill(null);
  let prevK = 50;
  let prevD = 50;
  for (let i = 0; i < n; i++) {
    const hi = hh[i];
    const lo = ll[i];
    if (hi === null || lo === null) continue;
    const range = hi - lo;
    const rsv = range > 0 ? ((bars[i].c - lo) / range) * 100 : 50;
    prevK = ((kSmooth - 1) * prevK + rsv) / kSmooth;
    prevD = ((dSmooth - 1) * prevD + prevK) / dSmooth;
    k[i] = prevK;
    d[i] = prevD;
    j[i] = 3 * prevK - 2 * prevD;
  }
  return finish(
    [
      { key: "k", label: "K", type: "line", color: "var(--accent)", data: k },
      { key: "d", label: "D", type: "line", color: "var(--warn)", data: d },
      { key: "j", label: "J", type: "line", color: "var(--positive)", data: j },
    ],
    { levels: [20, 80] },
  );
}

/** DMI: the ADX study plus ADXR (ADX averaged with its value `adxr` bars ago). */
function computeDmi(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const smooth = periodOf(params, "adxr", 6);
  const base = computeAdx(bars, params);
  const adx = base.plots.find((p) => p.key === "adx")?.data ?? [];
  const adxr: Maybe[] = adx.map((v, i) => {
    const prior = i - smooth >= 0 ? adx[i - smooth] : null;
    return v !== null && prior !== null ? (v + prior) / 2 : null;
  });
  return finish(
    [
      ...base.plots,
      { key: "adxr", label: "ADXR", type: "line", color: "var(--warn)", data: adxr },
    ],
    { levels: [25] },
  );
}

function computeCr(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 26);
  const n = bars.length;
  const up: number[] = new Array(n).fill(0);
  const down: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const prev = bars[i - 1];
    const mid = (prev.h + prev.l + prev.c + prev.o) / 4;
    up[i] = Math.max(0, bars[i].h - mid);
    down[i] = Math.max(0, mid - bars[i].l);
  }
  const upSum = rollingSum(up, length, 1);
  const downSum = rollingSum(down, length, 1);
  const cr: Maybe[] = upSum.map((u, i) => {
    const dn = downSum[i];
    return u !== null && dn !== null && dn > 0 ? (u / dn) * 100 : null;
  });
  const ma = (period: number): Maybe[] =>
    shiftForward(smaNullable(cr, period), Math.round(period / 2.5 + 1));
  return finish(
    [
      { key: "cr", label: "CR", type: "line", color: "var(--accent)", data: cr },
      {
        key: "ma1",
        label: "MA1",
        type: "line",
        color: "var(--warn)",
        data: ma(periodOf(params, "ma1", 10)),
      },
      {
        key: "ma2",
        label: "MA2",
        type: "line",
        color: "var(--positive)",
        data: ma(periodOf(params, "ma2", 20)),
      },
      {
        key: "ma3",
        label: "MA3",
        type: "line",
        color: "var(--negative)",
        data: ma(periodOf(params, "ma3", 40)),
      },
    ],
    { levels: [100] },
  );
}

function computePsy(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 12);
  const signal = periodOf(params, "signal", 6);
  const n = bars.length;
  const ups: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i++) ups[i] = bars[i].c > bars[i - 1].c ? 1 : 0;
  const psy: Maybe[] = rollingSum(ups, length, 1).map((v) =>
    v === null ? null : (v / length) * 100,
  );
  return finish(
    [
      { key: "psy", label: "PSY", type: "line", color: "var(--accent)", data: psy },
      {
        key: "mapsy",
        label: "MAPSY",
        type: "line",
        color: "var(--warn)",
        data: smaNullable(psy, signal),
      },
    ],
    { levels: [25, 75] },
  );
}

function computeDma(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const fast = periodOf(params, "fast", 10);
  const slow = periodOf(params, "slow", 50);
  const signal = periodOf(params, "signal", 10);
  const closes = bars.map((b) => b.c);
  const f = sma(closes, fast);
  const s = sma(closes, slow);
  const dma: Maybe[] = closes.map((_, i) => {
    const a = f[i];
    const b = s[i];
    return a !== null && b !== null ? a - b : null;
  });
  return finish(
    [
      { key: "dma", label: "DMA", type: "line", color: "var(--accent)", data: dma },
      {
        key: "ama",
        label: "AMA",
        type: "line",
        color: "var(--warn)",
        data: smaNullable(dma, signal),
      },
    ],
    { zeroLine: true },
  );
}

function computeTrix(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 12);
  const signal = periodOf(params, "signal", 9);
  const e1 = ema(
    bars.map((b) => b.c),
    length,
  );
  const e3 = emaNullable(emaNullable(e1, length), length);
  const trix: Maybe[] = e3.map((v, i) => {
    const prev = i > 0 ? e3[i - 1] : null;
    return v !== null && prev !== null && prev !== 0 ? ((v - prev) / prev) * 100 : null;
  });
  return finish(
    [
      { key: "trix", label: "TRIX", type: "line", color: "var(--accent)", data: trix },
      {
        key: "signal",
        label: "Signal",
        type: "line",
        color: "var(--warn)",
        data: smaNullable(trix, signal),
      },
    ],
    { zeroLine: true },
  );
}

function computeBrar(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 26);
  const n = bars.length;
  const brUp: number[] = new Array(n).fill(0);
  const brDown: number[] = new Array(n).fill(0);
  const arUp: number[] = new Array(n).fill(0);
  const arDown: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const prevClose = bars[i - 1].c;
    brUp[i] = Math.max(0, bars[i].h - prevClose);
    brDown[i] = Math.max(0, prevClose - bars[i].l);
    arUp[i] = bars[i].h - bars[i].o;
    arDown[i] = bars[i].o - bars[i].l;
  }
  const ratio = (num: Maybe[], den: Maybe[]): Maybe[] =>
    num.map((u, i) => {
      const dn = den[i];
      return u !== null && dn !== null && dn > 0 ? (u / dn) * 100 : null;
    });
  return finish(
    [
      {
        key: "br",
        label: "BR",
        type: "line",
        color: "var(--accent)",
        data: ratio(rollingSum(brUp, length, 1), rollingSum(brDown, length, 1)),
      },
      {
        key: "ar",
        label: "AR",
        type: "line",
        color: "var(--warn)",
        data: ratio(rollingSum(arUp, length, 1), rollingSum(arDown, length, 1)),
      },
    ],
    { levels: [100] },
  );
}

function computeVr(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 26);
  const signal = periodOf(params, "signal", 6);
  const n = bars.length;
  const upVol: number[] = new Array(n).fill(0);
  const downVol: number[] = new Array(n).fill(0);
  const flatVol: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const change = bars[i].c - bars[i - 1].c;
    if (change > 0) upVol[i] = bars[i].v;
    else if (change < 0) downVol[i] = bars[i].v;
    else flatVol[i] = bars[i].v;
  }
  const u = rollingSum(upVol, length, 1);
  const dn = rollingSum(downVol, length, 1);
  const fl = rollingSum(flatVol, length, 1);
  const vr: Maybe[] = u.map((uv, i) => {
    const dv = dn[i];
    const fv = fl[i];
    if (uv === null || dv === null || fv === null) return null;
    const den = dv + fv / 2;
    return den > 0 ? ((uv + fv / 2) / den) * 100 : null;
  });
  return finish(
    [
      { key: "vr", label: "VR", type: "line", color: "var(--accent)", data: vr },
      {
        key: "mavr",
        label: "MAVR",
        type: "line",
        color: "var(--warn)",
        data: smaNullable(vr, signal),
      },
    ],
    { levels: [100] },
  );
}

/** Ease of Movement (Arms): midpoint move per unit of volume-per-range,
 *  volume scaled by 1e8 (the published convention). */
function computeEmv(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 14);
  const signal = periodOf(params, "signal", 9);
  const n = bars.length;
  const em: number[] = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const move = (bars[i].h + bars[i].l) / 2 - (bars[i - 1].h + bars[i - 1].l) / 2;
    const range = bars[i].h - bars[i].l;
    const boxRatio = range > 0 ? bars[i].v / 1e8 / range : 0;
    em[i] = boxRatio > 0 ? move / boxRatio : 0;
  }
  const emv: Maybe[] = rollingSum(em, length, 1).map((v) =>
    v === null ? null : v / length,
  );
  return finish(
    [
      { key: "emv", label: "EMV", type: "line", color: "var(--accent)", data: emv },
      {
        key: "maemv",
        label: "MAEMV",
        type: "line",
        color: "var(--warn)",
        data: smaNullable(emv, signal),
      },
    ],
    { zeroLine: true },
  );
}

/** Awesome Oscillator: SMA(median, fast) − SMA(median, slow); each bar is
 *  colored by whether it rose or fell against the previous bar. */
function computeAo(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const fast = periodOf(params, "fast", 5);
  const slow = periodOf(params, "slow", 34);
  const median = bars.map((b) => (b.h + b.l) / 2);
  const f = sma(median, fast);
  const s = sma(median, slow);
  const ao: Maybe[] = median.map((_, i) => {
    const a = f[i];
    const b = s[i];
    return a !== null && b !== null ? a - b : null;
  });
  const colors: (string | null)[] = ao.map((v, i) => {
    const prev = i > 0 ? ao[i - 1] : null;
    if (v === null) return null;
    return prev === null || v >= prev ? "var(--positive)" : "var(--negative)";
  });
  const result = finish(
    [{ key: "ao", label: "AO", type: "histogram", color: "var(--positive)", data: ao }],
    { zeroLine: true },
  );
  result.plots[0].colors = colors;
  return result;
}

function computePvt(bars: Bar[]): IndicatorResult {
  const n = bars.length;
  const out: Maybe[] = new Array(n).fill(null);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0 && bars[i - 1].c !== 0) {
      acc += ((bars[i].c - bars[i - 1].c) / bars[i - 1].c) * bars[i].v;
    }
    out[i] = acc;
  }
  return finish([
    { key: "pvt", label: "PVT", type: "line", color: "var(--accent)", data: out },
  ]);
}

function computeBias(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const closes = bars.map((b) => b.c);
  const line = (period: number): Maybe[] => {
    const ma = sma(closes, period);
    return closes.map((c, i) => {
      const m = ma[i];
      return m !== null && m !== 0 ? ((c - m) / m) * 100 : null;
    });
  };
  return finish(
    [
      {
        key: "bias1",
        label: "BIAS1",
        type: "line",
        color: "var(--accent)",
        data: line(periodOf(params, "p1", 6)),
      },
      {
        key: "bias2",
        label: "BIAS2",
        type: "line",
        color: "var(--warn)",
        data: line(periodOf(params, "p2", 12)),
      },
      {
        key: "bias3",
        label: "BIAS3",
        type: "line",
        color: "var(--positive)",
        data: line(periodOf(params, "p3", 24)),
      },
    ],
    { zeroLine: true },
  );
}

function computeMtm(bars: Bar[], params: IndicatorParams): IndicatorResult {
  const length = periodOf(params, "length", 12);
  const signal = periodOf(params, "signal", 6);
  const mtm: Maybe[] = bars.map((b, i) => (i >= length ? b.c - bars[i - length].c : null));
  return finish(
    [
      { key: "mtm", label: "MTM", type: "line", color: "var(--accent)", data: mtm },
      {
        key: "mamtm",
        label: "MAMTM",
        type: "line",
        color: "var(--warn)",
        data: smaNullable(mtm, signal),
      },
    ],
    { zeroLine: true },
  );
}

/* ── param schemas ───────────────────────────────────────────────────── */

function numeric(
  key: string,
  label: string,
  def: number,
  min = 0,
  max = 1000,
  step = 1,
): IndicatorParamDef {
  return { key, label, kind: "number", default: def, min, max, step };
}

const lengthParam = (def = 20, label = "Length"): IndicatorParamDef =>
  numeric("length", label, def, 1, 500, 1);

/* ── registry ────────────────────────────────────────────────────────── */

export const INDICATORS: IndicatorDef[] = [
  {
    id: "sma",
    name: "SMA",
    category: "Moving averages",
    overlayDefault: true,
    params: [lengthParam(20)],
    compute: computeSma,
  },
  {
    id: "ema",
    name: "EMA",
    category: "Moving averages",
    overlayDefault: true,
    params: [lengthParam(20)],
    compute: computeEma,
  },
  {
    id: "wma",
    name: "WMA",
    category: "Moving averages",
    overlayDefault: true,
    params: [lengthParam(20)],
    compute: computeWma,
  },
  {
    id: "bb",
    name: "Bollinger Bands",
    category: "Bands",
    overlayDefault: true,
    params: [lengthParam(20), numeric("mult", "Std dev", 2, 0.1, 10, 0.1)],
    compute: computeBollinger,
  },
  {
    id: "vwap",
    name: "VWAP",
    category: "Moving averages",
    overlayDefault: true,
    params: [
      { ...lengthParam(0), min: 0, label: "Rolling window (0 = anchored)" },
      {
        key: "anchor",
        label: "Anchor",
        kind: "select",
        default: "auto",
        options: [
          { value: "auto", label: "Auto (session intraday)" },
          { value: "session", label: "Session (UTC day)" },
          { value: "week", label: "Week" },
          { value: "month", label: "Month" },
          { value: "all", label: "Whole window" },
        ],
      },
      numeric("bands", "Bands σ (0 = off)", 0, 0, 10, 0.5),
    ],
    compute: computeVwap,
  },
  {
    id: "keltner",
    name: "Keltner Channels",
    category: "Bands",
    overlayDefault: true,
    params: [
      lengthParam(20),
      numeric("mult", "ATR mult", 2, 0.1, 10, 0.1),
      numeric("atrLength", "ATR length", 10, 1, 200, 1),
    ],
    compute: computeKeltner,
  },
  {
    id: "donchian",
    name: "Donchian Channels",
    category: "Bands",
    overlayDefault: true,
    params: [lengthParam(20)],
    compute: computeDonchian,
  },
  {
    id: "psar",
    name: "Parabolic SAR",
    category: "Trend",
    overlayDefault: true,
    params: [
      numeric("step", "Step", 0.02, 0.001, 1, 0.001),
      numeric("max", "Max", 0.2, 0.01, 5, 0.01),
    ],
    compute: computePsar,
  },
  {
    id: "supertrend",
    name: "SuperTrend",
    category: "Trend",
    overlayDefault: true,
    params: [
      numeric("atrLength", "ATR length", 10, 1, 200, 1),
      numeric("mult", "Multiplier", 3, 0.1, 50, 0.1),
    ],
    compute: computeSupertrend,
  },
  {
    id: "ichimoku",
    name: "Ichimoku Cloud",
    category: "Trend",
    overlayDefault: true,
    params: [
      numeric("conv", "Conversion", 9, 1, 200, 1),
      numeric("base", "Base", 26, 1, 200, 1),
      numeric("spanB", "Span B", 52, 1, 500, 1),
    ],
    compute: computeIchimoku,
  },
  {
    id: "pivot",
    name: "Pivot Points",
    category: "Levels",
    overlayDefault: true,
    params: [
      {
        key: "type",
        label: "Type",
        kind: "select",
        default: "standard",
        options: [
          { value: "standard", label: "Standard" },
          { value: "fibonacci", label: "Fibonacci" },
          { value: "camarilla", label: "Camarilla" },
          { value: "woodie", label: "Woodie" },
        ],
      },
      {
        key: "basis",
        label: "Basis",
        kind: "select",
        default: "auto",
        options: [
          { value: "auto", label: "Auto" },
          { value: "prev-bar", label: "Previous bar" },
          { value: "prev-day", label: "Previous day" },
          { value: "prev-week", label: "Previous week" },
          { value: "prev-month", label: "Previous month" },
        ],
      },
    ],
    compute: computePivot,
  },
  {
    id: "rsi",
    name: "RSI",
    category: "Oscillators",
    overlayDefault: false,
    params: [lengthParam(14)],
    compute: computeRsi,
  },
  {
    id: "macd",
    name: "MACD",
    category: "Oscillators",
    overlayDefault: false,
    params: [
      numeric("fast", "Fast", 12, 1, 200, 1),
      numeric("slow", "Slow", 26, 2, 400, 1),
      numeric("signal", "Signal", 9, 1, 200, 1),
    ],
    compute: computeMacd,
  },
  {
    id: "stoch",
    name: "Stochastic",
    category: "Oscillators",
    overlayDefault: false,
    params: [
      numeric("kLength", "%K length", 14, 1, 200, 1),
      numeric("kSmooth", "%K smooth", 3, 1, 100, 1),
      numeric("dSmooth", "%D smooth", 3, 1, 100, 1),
    ],
    compute: computeStochastic,
  },
  {
    id: "atr",
    name: "ATR",
    category: "Volatility",
    overlayDefault: false,
    params: [lengthParam(14)],
    compute: computeAtr,
  },
  {
    id: "adx",
    name: "ADX",
    category: "Trend",
    overlayDefault: false,
    params: [lengthParam(14)],
    compute: computeAdx,
  },
  {
    id: "cci",
    name: "CCI",
    category: "Oscillators",
    overlayDefault: false,
    params: [lengthParam(20)],
    compute: computeCci,
  },
  {
    id: "williams-r",
    name: "Williams %R",
    category: "Oscillators",
    overlayDefault: false,
    params: [lengthParam(14)],
    compute: computeWilliamsR,
  },
  {
    id: "obv",
    name: "OBV",
    category: "Volume",
    overlayDefault: false,
    params: [],
    compute: computeObv,
  },
  {
    id: "mfi",
    name: "MFI",
    category: "Oscillators",
    overlayDefault: false,
    params: [lengthParam(14)],
    compute: computeMfi,
  },
  {
    id: "roc",
    name: "ROC",
    category: "Oscillators",
    overlayDefault: false,
    params: [lengthParam(12, "Length")],
    compute: computeRoc,
  },
  {
    id: "volume",
    name: "Volume",
    category: "Volume",
    overlayDefault: false,
    params: [],
    compute: computeVolume,
  },
  {
    id: "stoch-rsi",
    name: "Stochastic RSI",
    category: "Oscillators",
    overlayDefault: false,
    params: [
      numeric("length", "RSI length", 14, 1, 200, 1),
      numeric("k", "%K smooth", 3, 1, 100, 1),
      numeric("d", "%D smooth", 3, 1, 100, 1),
    ],
    compute: computeStochRsi,
  },
  {
    id: "uo",
    name: "Ultimate Oscillator",
    category: "Oscillators",
    overlayDefault: false,
    params: [
      numeric("p1", "Short", 7, 1, 200, 1),
      numeric("p2", "Medium", 14, 1, 200, 1),
      numeric("p3", "Long", 28, 1, 400, 1),
    ],
    compute: computeUltimate,
  },
  {
    id: "cmf",
    name: "Chaikin Money Flow",
    category: "Oscillators",
    overlayDefault: false,
    params: [lengthParam(20)],
    compute: computeCmf,
  },
  {
    id: "dema",
    name: "DEMA",
    category: "Moving averages",
    overlayDefault: true,
    params: [lengthParam(20)],
    compute: computeDema,
  },
  {
    id: "tema",
    name: "TEMA",
    category: "Moving averages",
    overlayDefault: true,
    params: [lengthParam(20)],
    compute: computeTema,
  },
  {
    id: "hma",
    name: "Hull MA",
    category: "Moving averages",
    overlayDefault: true,
    params: [numeric("length", "Length", 20, 2, 500, 1)],
    compute: computeHma,
  },
  {
    id: "bbi",
    name: "BBI (Bull Bear Index)",
    category: "Moving averages",
    overlayDefault: true,
    params: [
      numeric("p1", "MA 1", 3, 1, 500, 1),
      numeric("p2", "MA 2", 6, 1, 500, 1),
      numeric("p3", "MA 3", 12, 1, 500, 1),
      numeric("p4", "MA 4", 24, 1, 500, 1),
    ],
    compute: computeBbi,
  },
  {
    id: "avp",
    name: "Average Price (AVP)",
    category: "Moving averages",
    overlayDefault: true,
    params: [],
    compute: computeAvp,
  },
  {
    id: "auto-sr",
    name: "Auto Support / Resistance",
    category: "Levels",
    overlayDefault: true,
    params: [
      numeric("swing", "Swing bars", 3, 1, 50, 1),
      numeric("tolerance", "Zone width %", 0.5, 0.01, 10, 0.05),
      numeric("max", "Max levels", 6, 1, 20, 1),
    ],
    compute: computeAutoSr,
  },
  {
    id: "kdj",
    name: "KDJ",
    category: "Oscillators",
    overlayDefault: false,
    params: [
      numeric("length", "Length", 9, 1, 200, 1),
      numeric("kSmooth", "K smooth", 3, 1, 100, 1),
      numeric("dSmooth", "D smooth", 3, 1, 100, 1),
    ],
    compute: computeKdj,
  },
  {
    id: "dmi",
    name: "DMI (+DI / −DI / ADX / ADXR)",
    category: "Trend",
    overlayDefault: false,
    params: [lengthParam(14), numeric("adxr", "ADXR lag", 6, 1, 200, 1)],
    compute: computeDmi,
  },
  {
    id: "ao",
    name: "Awesome Oscillator",
    category: "Oscillators",
    overlayDefault: false,
    params: [numeric("fast", "Fast", 5, 1, 200, 1), numeric("slow", "Slow", 34, 2, 400, 1)],
    compute: computeAo,
  },
  {
    id: "trix",
    name: "TRIX",
    category: "Oscillators",
    overlayDefault: false,
    params: [lengthParam(12), numeric("signal", "Signal", 9, 1, 200, 1)],
    compute: computeTrix,
  },
  {
    id: "dma",
    name: "DMA (MA difference)",
    category: "Oscillators",
    overlayDefault: false,
    params: [
      numeric("fast", "Fast", 10, 1, 200, 1),
      numeric("slow", "Slow", 50, 2, 500, 1),
      numeric("signal", "Signal", 10, 1, 200, 1),
    ],
    compute: computeDma,
  },
  {
    id: "mtm",
    name: "Momentum (MTM)",
    category: "Oscillators",
    overlayDefault: false,
    params: [lengthParam(12), numeric("signal", "Signal", 6, 1, 200, 1)],
    compute: computeMtm,
  },
  {
    id: "bias",
    name: "BIAS",
    category: "Oscillators",
    overlayDefault: false,
    params: [
      numeric("p1", "MA 1", 6, 1, 500, 1),
      numeric("p2", "MA 2", 12, 1, 500, 1),
      numeric("p3", "MA 3", 24, 1, 500, 1),
    ],
    compute: computeBias,
  },
  {
    id: "psy",
    name: "PSY (Psychological Line)",
    category: "Sentiment",
    overlayDefault: false,
    params: [lengthParam(12), numeric("signal", "Signal", 6, 1, 200, 1)],
    compute: computePsy,
  },
  {
    id: "brar",
    name: "BRAR",
    category: "Sentiment",
    overlayDefault: false,
    params: [lengthParam(26)],
    compute: computeBrar,
  },
  {
    id: "cr",
    name: "CR (Energy)",
    category: "Sentiment",
    overlayDefault: false,
    params: [
      lengthParam(26),
      numeric("ma1", "MA 1", 10, 1, 200, 1),
      numeric("ma2", "MA 2", 20, 1, 200, 1),
      numeric("ma3", "MA 3", 40, 1, 400, 1),
    ],
    compute: computeCr,
  },
  {
    id: "vr",
    name: "VR (Volume Ratio)",
    category: "Volume",
    overlayDefault: false,
    params: [lengthParam(26), numeric("signal", "Signal", 6, 1, 200, 1)],
    compute: computeVr,
  },
  {
    id: "emv",
    name: "Ease of Movement",
    category: "Volume",
    overlayDefault: false,
    params: [lengthParam(14), numeric("signal", "Signal", 9, 1, 200, 1)],
    compute: computeEmv,
  },
  {
    id: "pvt",
    name: "Price Volume Trend",
    category: "Volume",
    overlayDefault: false,
    params: [],
    compute: computePvt,
  },
];

/** Registry lookup; undefined for an unknown id (caller decides the UX). */
export function indicatorById(id: string): IndicatorDef | undefined {
  return INDICATORS.find((def) => def.id === id);
}

/** Unique category names in registry order (picker groups). */
export function indicatorCategories(): string[] {
  const seen: string[] = [];
  for (const def of INDICATORS) {
    if (!seen.includes(def.category)) seen.push(def.category);
  }
  return seen;
}
