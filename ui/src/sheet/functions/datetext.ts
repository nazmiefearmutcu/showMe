import { err } from "../values";
import { serialToDate } from "./date";

/**
 * Date and time codes for TEXT(value, pattern), Excel style and English only:
 * yyyy yy, mmmm mmm mm m, dddd ddd dd d, hh h, mm m (minutes), ss s, AM/PM.
 * Quoted text and backslash-escaped characters are copied through. Other characters are literals.
 */

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

/** "M" is an internal code for minutes (the "m" code after an hour or before a second). */
type RunCode = "y" | "m" | "d" | "h" | "s" | "M";

type Piece =
  | { readonly k: "lit"; readonly v: string }
  | { readonly k: "run"; readonly c: RunCode; readonly n: number }
  | { readonly k: "ampm" };

/** True when the pattern (outside quoted text) contains a date or time code. */
export function isDateTextPattern(pattern: string): boolean {
  const bare = pattern.replace(/"[^"]*"/g, "").replace(/\\./g, "");
  return /[ymdhs]/i.test(bare) || /AM\/PM|A\/P/i.test(bare);
}

function tokenizePattern(pattern: string): Piece[] {
  const raw: Piece[] = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '"') {
      const end = pattern.indexOf('"', i + 1);
      const text = end < 0 ? pattern.slice(i + 1) : pattern.slice(i + 1, end);
      raw.push({ k: "lit", v: text });
      i = end < 0 ? pattern.length : end + 1;
      continue;
    }
    if (ch === "\\") {
      raw.push({ k: "lit", v: pattern[i + 1] ?? "" });
      i += 2;
      continue;
    }
    if (/AM\/PM/i.test(pattern.slice(i, i + 5))) {
      raw.push({ k: "ampm" });
      i += 5;
      continue;
    }
    if (/A\/P/i.test(pattern.slice(i, i + 3))) {
      raw.push({ k: "ampm" });
      i += 3;
      continue;
    }
    const lower = ch.toLowerCase();
    if ("ymdhs".includes(lower)) {
      let n = 1;
      while (i + n < pattern.length && pattern[i + n].toLowerCase() === lower) n++;
      raw.push({ k: "run", c: lower as RunCode, n });
      i += n;
      continue;
    }
    raw.push({ k: "lit", v: ch });
    i++;
  }
  // "m" is minutes when the nearest code before it is an hour or the nearest code after it is a
  // second (separators such as ":" are skipped, so "h:mm:ss" gives minutes).
  const codeBefore = (idx: number): Piece | undefined => {
    for (let j = idx - 1; j >= 0; j--) if (raw[j].k !== "lit") return raw[j];
    return undefined;
  };
  const codeAfter = (idx: number): Piece | undefined => {
    for (let j = idx + 1; j < raw.length; j++) if (raw[j].k !== "lit") return raw[j];
    return undefined;
  };
  return raw.map((p, idx) => {
    if (p.k !== "run" || p.c !== "m") return p;
    const prev = codeBefore(idx);
    const next = codeAfter(idx);
    const afterHour = prev?.k === "run" && prev.c === "h";
    const beforeSecond = next?.k === "run" && next.c === "s";
    return afterHour || beforeSecond ? { k: "run", c: "M", n: p.n } : p;
  });
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

/** Formats an Excel serial with a date/time pattern. Negative serials are #VALUE!. */
export function formatDateText(serial: number, pattern: string): string {
  if (!Number.isFinite(serial) || serial < 0) throw err("#VALUE!");
  const pieces = tokenizePattern(pattern);
  const day = Math.floor(serial);
  let secs = Math.round((serial - day) * 86400);
  const dayOffset = Math.floor(secs / 86400);
  secs %= 86400;
  const hasAmPm = pieces.some((p) => p.k === "ampm");
  const datePart = day === 60 ? null : serialToDate(day + dayOffset);
  const year = datePart ? datePart.getUTCFullYear() : 1900;
  const monthIdx = datePart ? datePart.getUTCMonth() : 1;
  const dayOfMonth = datePart ? datePart.getUTCDate() : 29;
  const weekday = datePart ? datePart.getUTCDay() : 3; // serial 60 is Excel's fictitious 1900-02-29 (a Wednesday)
  const hour24 = Math.floor(secs / 3600);
  const minute = Math.floor((secs % 3600) / 60);
  const second = secs % 60;
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  const hourShown = hasAmPm ? hour12 : hour24;

  let out = "";
  for (const p of pieces) {
    if (p.k === "lit") {
      out += p.v;
    } else if (p.k === "ampm") {
      out += hour24 < 12 ? "AM" : "PM";
    } else {
      const c = p.c;
      if (c === "y") out += p.n >= 4 ? pad(year, 4) : pad(year % 100, 2);
      else if (c === "m") {
        if (p.n >= 4) out += MONTHS[monthIdx];
        else if (p.n === 3) out += MONTHS[monthIdx].slice(0, 3);
        else out += pad(monthIdx + 1, p.n);
      } else if (c === "M") out += pad(minute, p.n);
      else if (c === "d") {
        if (p.n >= 4) out += WEEKDAYS[weekday];
        else if (p.n === 3) out += WEEKDAYS[weekday].slice(0, 3);
        else out += pad(dayOfMonth, p.n);
      } else if (c === "h") out += pad(hourShown, p.n);
      else if (c === "s") out += pad(second, p.n);
    }
  }
  return out;
}
