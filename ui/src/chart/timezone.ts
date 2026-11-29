/**
 * showMe chart engine — time-axis timezone.
 *
 * The time axis, the crosshair time tag and the legend can be read in the
 * viewer's local time, in UTC, in the exchange's own time, or in any IANA
 * zone. "exchange" follows the symbol: a `.IS` listing reads in Istanbul
 * time, a US equity in New York time, a 24/7 crypto pair in UTC.
 *
 * The choice is one viewer preference shared by every chart (stored under
 * `showme.chart.timezone.v1`), not a per-symbol layout field: switching
 * symbols never silently changes the clock the user reads.
 */

export const TIMEZONE_STORE_KEY = "showme.chart.timezone.v1";

/** "local" | "exchange" | "UTC" | an IANA zone id. */
export type ChartTimeZone = string;

export interface TimeZoneChoice {
  id: ChartTimeZone;
  label: string;
}

/** Zones offered in the picker (any valid IANA id is still accepted). */
export const TIMEZONE_CHOICES: TimeZoneChoice[] = [
  { id: "local", label: "App setting" },
  { id: "exchange", label: "Exchange" },
  { id: "UTC", label: "UTC" },
  { id: "America/New_York", label: "New York" },
  { id: "America/Chicago", label: "Chicago" },
  { id: "America/Los_Angeles", label: "Los Angeles" },
  { id: "America/Toronto", label: "Toronto" },
  { id: "America/Sao_Paulo", label: "São Paulo" },
  { id: "Europe/London", label: "London" },
  { id: "Europe/Berlin", label: "Frankfurt" },
  { id: "Europe/Paris", label: "Paris" },
  { id: "Europe/Zurich", label: "Zurich" },
  { id: "Europe/Istanbul", label: "Istanbul" },
  { id: "Europe/Moscow", label: "Moscow" },
  { id: "Asia/Dubai", label: "Dubai" },
  { id: "Asia/Kolkata", label: "Mumbai" },
  { id: "Asia/Singapore", label: "Singapore" },
  { id: "Asia/Hong_Kong", label: "Hong Kong" },
  { id: "Asia/Shanghai", label: "Shanghai" },
  { id: "Asia/Tokyo", label: "Tokyo" },
  { id: "Asia/Seoul", label: "Seoul" },
  { id: "Australia/Sydney", label: "Sydney" },
];

/** Yahoo-style listing suffix → exchange zone. */
const SUFFIX_ZONES: Record<string, string> = {
  IS: "Europe/Istanbul",
  L: "Europe/London",
  IL: "Europe/London",
  DE: "Europe/Berlin",
  F: "Europe/Berlin",
  PA: "Europe/Paris",
  AS: "Europe/Amsterdam",
  BR: "Europe/Brussels",
  MI: "Europe/Rome",
  MC: "Europe/Madrid",
  SW: "Europe/Zurich",
  ST: "Europe/Stockholm",
  OL: "Europe/Oslo",
  CO: "Europe/Copenhagen",
  HE: "Europe/Helsinki",
  WA: "Europe/Warsaw",
  ME: "Europe/Moscow",
  T: "Asia/Tokyo",
  HK: "Asia/Hong_Kong",
  SS: "Asia/Shanghai",
  SZ: "Asia/Shanghai",
  KS: "Asia/Seoul",
  KQ: "Asia/Seoul",
  TW: "Asia/Taipei",
  SI: "Asia/Singapore",
  NS: "Asia/Kolkata",
  BO: "Asia/Kolkata",
  AX: "Australia/Sydney",
  NZ: "Pacific/Auckland",
  TO: "America/Toronto",
  V: "America/Toronto",
  SA: "America/Sao_Paulo",
  MX: "America/Mexico_City",
  JO: "Africa/Johannesburg",
  SR: "Asia/Riyadh",
  QA: "Asia/Qatar",
  TA: "Asia/Jerusalem",
};

const CRYPTO_QUOTES = ["USDT", "USDC", "BUSD", "FDUSD", "TUSD", "DAI", "BTC", "ETH", "BNB", "TRY", "EUR"];

/** True when the symbol reads as a 24/7 crypto pair. */
export function isCryptoPair(symbol: string): boolean {
  const s = symbol.trim().toUpperCase();
  if (!s) return false;
  if (s.includes("/") || s.endsWith("-USD") || s.endsWith("-USDT")) return /^[A-Z0-9]+[/-]/.test(s);
  return CRYPTO_QUOTES.some((q) => s.length > q.length + 1 && s.endsWith(q) && !s.includes("."));
}

/**
 * The exchange zone a symbol trades in. Crypto and FX run round the clock,
 * so they read in UTC; futures (`=F`) and plain US tickers read in New York.
 */
export function exchangeTimeZone(symbol: string): string {
  const s = symbol.trim().toUpperCase();
  if (!s) return "UTC";
  const dot = s.lastIndexOf(".");
  if (dot > 0) {
    const zone = SUFFIX_ZONES[s.slice(dot + 1)];
    if (zone) return zone;
  }
  if (s.endsWith("=X")) return "UTC";
  if (s.endsWith("=F") || s.startsWith("^")) return "America/New_York";
  if (isCryptoPair(s)) return "UTC";
  return "America/New_York";
}

const validZones = new Map<string, boolean>();

/** True for "UTC" and any IANA zone the runtime knows. */
export function isValidTimeZone(zone: string): boolean {
  if (!zone) return false;
  const cached = validZones.get(zone);
  if (cached !== undefined) return cached;
  let ok = false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    ok = true;
  } catch {
    ok = false;
  }
  validZones.set(zone, ok);
  return ok;
}

/**
 * Resolve the stored choice to the IANA zone the renderer formats in, or
 * undefined for the viewer's local clock.
 */
export function resolveTimeZone(choice: ChartTimeZone, symbol: string, appZone?: string): string | undefined {
  /* "local" follows the app-wide time zone (Preferences > Appearance), so the
     chart reads the same clock as every other timestamp in showMe. */
  if (!choice || choice === "local") return appZone && isValidTimeZone(appZone) ? appZone : undefined;
  if (choice === "exchange") return exchangeTimeZone(symbol);
  return isValidTimeZone(choice) ? choice : undefined;
}

export interface ZonedParts {
  year: number;
  /** 0-based month, like Date#getMonth. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = Sunday, like Date#getDay. */
  weekday: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function formatterFor(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      weekday: "short",
    });
    formatters.set(zone, f);
  }
  return f;
}

/** Calendar parts of an instant in a zone (undefined zone = local clock). */
export function zonedParts(tMs: number, zone?: string): ZonedParts {
  if (!zone) {
    const d = new Date(tMs);
    return {
      year: d.getFullYear(),
      month: d.getMonth(),
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
      second: d.getSeconds(),
      weekday: d.getDay(),
    };
  }
  const out: ZonedParts = { year: 1970, month: 0, day: 1, hour: 0, minute: 0, second: 0, weekday: 4 };
  for (const part of formatterFor(zone).formatToParts(new Date(tMs))) {
    switch (part.type) {
      case "year":
        out.year = Number(part.value);
        break;
      case "month":
        out.month = Number(part.value) - 1;
        break;
      case "day":
        out.day = Number(part.value);
        break;
      case "hour":
        out.hour = Number(part.value) % 24;
        break;
      case "minute":
        out.minute = Number(part.value);
        break;
      case "second":
        out.second = Number(part.value);
        break;
      case "weekday":
        out.weekday = Math.max(0, WEEKDAYS.indexOf(part.value));
        break;
      default:
        break;
    }
  }
  return out;
}

/** UTC offset of a zone at an instant, in minutes (local clock when zone is undefined). */
export function zoneOffsetMinutes(tMs: number, zone?: string): number {
  if (!zone) return -new Date(tMs).getTimezoneOffset();
  const p = zonedParts(tMs, zone);
  const asUtc = Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(tMs / 1000) * 1000) / 60_000);
}

/** "UTC", "UTC+3", "UTC-4", "UTC+5:30". */
export function formatOffset(minutes: number): string {
  if (minutes === 0) return "UTC";
  const sign = minutes > 0 ? "+" : "-";
  const abs = Math.abs(minutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `UTC${sign}${h}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
}

/** Short corner label for the picker button: "UTC+3", or the zone's offset for exchange/local. */
export function timeZoneBadge(choice: ChartTimeZone, symbol: string, nowMs: number, appZone?: string): string {
  return formatOffset(zoneOffsetMinutes(nowMs, resolveTimeZone(choice, symbol, appZone)));
}

export function timeZoneLabel(choice: ChartTimeZone, symbol: string, appZone?: string): string {
  const known = TIMEZONE_CHOICES.find((c) => c.id === choice);
  if (choice === "exchange") return `Exchange (${exchangeTimeZone(symbol)})`;
  if (choice === "local") return appZone ? `App setting (${appZone})` : "App setting";
  return known ? known.label : choice;
}

export function loadTimeZone(storage?: Storage | null): ChartTimeZone {
  try {
    const s = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    const raw = s?.getItem(TIMEZONE_STORE_KEY);
    if (!raw) return "local";
    if (raw === "local" || raw === "exchange" || isValidTimeZone(raw)) return raw;
    return "local";
  } catch {
    return "local";
  }
}

export function saveTimeZone(choice: ChartTimeZone, storage?: Storage | null): void {
  try {
    const s = storage === undefined ? (typeof window !== "undefined" ? window.localStorage : null) : storage;
    s?.setItem(TIMEZONE_STORE_KEY, choice);
  } catch {
    /* storage blocked — the choice lives for this session only */
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Full crosshair time tag: "Fri 29 Nov '26 14:35" for intraday bars,
 * "Fri 29 Nov '26" for daily and slower bars.
 */
export function formatCrosshairTime(tMs: number, barSpacingMs: number, zone?: string): string {
  const p = zonedParts(tMs, zone);
  const p2 = (n: number) => String(n).padStart(2, "0");
  const date = `${WEEKDAYS[p.weekday]} ${p.day} ${MONTHS[p.month]} '${String(p.year).slice(2)}`;
  if (barSpacingMs >= 86_400_000) return date;
  const time = `${p2(p.hour)}:${p2(p.minute)}`;
  return barSpacingMs < 60_000 ? `${date} ${time}:${p2(p.second)}` : `${date} ${time}`;
}

export { MONTHS as TIME_MONTHS };
