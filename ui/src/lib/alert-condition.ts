/**
 * ALRT condition grammar on the client. It mirrors backend/showme/engine/services/alert_dsl.py
 * so the form can explain a bad condition before saving. The backend parses again on
 * sync and is the authority; this file never decides a fire.
 *
 * Accepted forms:
 *   AAPL.price > 200            quote field (price, bid, ask, volume, change_pct, chg)
 *   NEWS(AAPL).importance >= 70
 *   BTC.RSI(1h) < 30            RSI on 5m, 15m, 30m, 1h or 1d bars; optional period: BTC.RSI(1h, 21)
 */

export const INDICATOR_TIMEFRAMES = ["5m", "15m", "30m", "1h", "1d"] as const;
export const RSI_DEFAULT_PERIOD = 14;
export const MIN_MONITOR_INTERVAL_SECONDS = 30;
export const DEFAULT_MONITOR_INTERVAL_SECONDS = 60;
export const MAX_MONITOR_INTERVAL_SECONDS = 86_400;
export const MONITOR_INTERVAL_OPTIONS: ReadonlyArray<{ seconds: number; label: string }> = [
  { seconds: 30, label: "30 s" },
  { seconds: 60, label: "1 min" },
  { seconds: 300, label: "5 min" },
  { seconds: 900, label: "15 min" },
  { seconds: 3600, label: "1 h" },
];

const QUOTE_FIELDS = new Set(["price", "bid", "ask", "volume", "change_pct", "chg"]);
const OP = "(>=|<=|==|!=|>|<|=)";
const QUOTE_RE = new RegExp(
  `^\\s*([A-Za-z0-9._^]+)\\.([A-Za-z_]+)\\s*${OP}\\s*(-?\\d+(?:\\.\\d+)?)\\s*$`,
);
const NEWS_RE = new RegExp(
  `^\\s*NEWS\\(([^)]+)\\)\\.importance\\s*${OP}\\s*(\\d+(?:\\.\\d+)?)\\s*$`,
  "i",
);
const RSI_RE = new RegExp(
  `^\\s*([A-Za-z0-9._^-]+)\\.RSI\\(\\s*([0-9]+[mhd])\\s*(?:,\\s*(\\d{1,3})\\s*)?\\)\\s*${OP}\\s*(-?\\d+(?:\\.\\d+)?)\\s*$`,
  "i",
);

export type ParsedAlertCondition =
  | { kind: "quote"; symbol: string; field: string; op: string; value: number }
  | { kind: "news"; symbol: string; op: string; value: number }
  | {
      kind: "rsi";
      symbol: string;
      timeframe: string;
      period: number;
      op: string;
      value: number;
    };

export type ConditionParse =
  { ok: true; parsed: ParsedAlertCondition } | { ok: false; reason: string };

/** Parses one condition. A failure carries the reason the form shows. */
export function parseAlertCondition(text: string): ConditionParse {
  const raw = text ?? "";
  if (raw.trim() === "")
    return { ok: false, reason: "Enter a condition, for example BTC.RSI(1h) < 30." };
  const rsi = RSI_RE.exec(raw);
  if (rsi) {
    const [, symbol, tfRaw, periodRaw, op, valueRaw] = rsi;
    const timeframe = tfRaw.toLowerCase();
    if (!(INDICATOR_TIMEFRAMES as readonly string[]).includes(timeframe)) {
      return {
        ok: false,
        reason: `Unsupported timeframe ${tfRaw}. Use 5m, 15m, 30m, 1h or 1d.`,
      };
    }
    const period = periodRaw ? Number(periodRaw) : RSI_DEFAULT_PERIOD;
    if (period < 2 || period > 100)
      return { ok: false, reason: "RSI period must be 2 to 100." };
    return {
      ok: true,
      parsed: {
        kind: "rsi",
        symbol: symbol.toUpperCase(),
        timeframe,
        period,
        op,
        value: Number(valueRaw),
      },
    };
  }
  const news = NEWS_RE.exec(raw);
  if (news) {
    const [, symbol, op, valueRaw] = news;
    return {
      ok: true,
      parsed: {
        kind: "news",
        symbol: symbol.trim().toUpperCase(),
        op,
        value: Number(valueRaw),
      },
    };
  }
  const quote = QUOTE_RE.exec(raw);
  if (quote) {
    const [, symbol, field, op, valueRaw] = quote;
    if (!QUOTE_FIELDS.has(field.toLowerCase())) {
      return {
        ok: false,
        reason: `Unknown field ${field}. Use price, bid, ask, volume or change_pct.`,
      };
    }
    return {
      ok: true,
      parsed: {
        kind: "quote",
        symbol: symbol.toUpperCase(),
        field: field.toLowerCase(),
        op,
        value: Number(valueRaw),
      },
    };
  }
  return {
    ok: false,
    reason: "Use AAPL.price > 200, NEWS(AAPL).importance >= 70 or BTC.RSI(1h) < 30.",
  };
}

/** Clamps nothing: a value outside the range is reported, because the backend refuses it too. */
export function monitorIntervalProblem(seconds: number): string | null {
  if (!Number.isInteger(seconds)) return "Interval must be a whole number of seconds.";
  if (seconds < MIN_MONITOR_INTERVAL_SECONDS)
    return `Interval must be at least ${MIN_MONITOR_INTERVAL_SECONDS} seconds.`;
  if (seconds > MAX_MONITOR_INTERVAL_SECONDS)
    return `Interval must be at most ${MAX_MONITOR_INTERVAL_SECONDS} seconds.`;
  return null;
}
