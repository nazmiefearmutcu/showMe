import { err } from "../values";
import { type Args, finite, intArg, numArg, type FunctionSpec, textArg } from "./args";

const DAY_MS = 86_400_000;
/** Epoch that makes Excel serial 1 (1900-01-01) and serial 61 (1900-03-01) come out right. */
const EPOCH_MS = Date.UTC(1899, 11, 30);

/** Excel 1900 date system, including the fictitious 1900-02-29 at serial 60 (Lotus compatibility). */
export function dateToSerial(year: number, month: number, day: number): number {
  const y = year < 1900 ? year + 1900 : year;
  if (y > 9999) throw err("#NUM!");
  const days = (Date.UTC(y, month - 1, day) - EPOCH_MS) / DAY_MS;
  const serial = days <= 60 ? days - 1 : days;
  if (serial < 0) throw err("#NUM!");
  return serial;
}

/** Calendar date parts (UTC) for an Excel serial. Time of day is ignored. */
export function serialToDate(serial: number): Date {
  const n = Math.floor(serial);
  if (n < 0 || n === 60) throw err("#NUM!");
  const days = n < 60 ? n + 1 : n;
  return new Date(EPOCH_MS + days * DAY_MS);
}

function daysInMonth(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

/** Adds whole months to a serial, clamping the day to the end of the target month (EDATE/EOMONTH). */
function addMonths(
  serial: number,
  months: number,
): { year: number; month0: number; day: number } {
  const d = serialToDate(serial);
  const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + Math.trunc(months);
  const year = Math.floor(total / 12);
  const month0 = total - year * 12;
  return { year, month0, day: Math.min(d.getUTCDate(), daysInMonth(year, month0)) };
}

/** Serial of the local calendar day of a JS Date (TODAY, NOW). */
function localSerialOf(d: Date): number {
  return dateToSerial(d.getFullYear(), d.getMonth() + 1, d.getDate());
}


function dateParts(a: Args, i: number): { y: number; m: number; d: number } {
  const date = serialToDate(numArg(a, i));
  return { y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() };
}

function daysBetween(start: number, end: number): number {
  return Math.floor(end) - Math.floor(start);
}

function datedif(start: number, end: number, unit: string): number {
  if (end < start) throw err("#NUM!");
  const s = parts(start);
  const e = parts(end);
  const dayBefore = e.d < s.d;
  switch (unit.toUpperCase()) {
    case "Y":
      return e.y - s.y - (e.m < s.m || (e.m === s.m && dayBefore) ? 1 : 0);
    case "M":
      return (e.y - s.y) * 12 + (e.m - s.m) - (dayBefore ? 1 : 0);
    case "D":
      return daysBetween(start, end);
    case "MD": {
      if (e.d >= s.d) return e.d - s.d;
      const prevMonthDays = daysInMonth(e.y, e.m - 2 < 0 ? 11 : e.m - 2);
      return prevMonthDays + e.d - s.d;
    }
    case "YM": {
      let months = e.m - s.m - (dayBefore ? 1 : 0);
      if (months < 0) months += 12;
      return months;
    }
    case "YD": {
      let anchor = Date.UTC(e.y, s.m - 1, s.d);
      if (anchor > Date.UTC(e.y, e.m - 1, e.d)) anchor = Date.UTC(e.y - 1, s.m - 1, s.d);
      return Math.round((Date.UTC(e.y, e.m - 1, e.d) - anchor) / DAY_MS);
    }
    default:
      throw err("#NUM!");
  }
}

function parts(serial: number): { y: number; m: number; d: number } {
  const d = serialToDate(serial);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

function networkDays(start: number, end: number): number {
  const s = Math.floor(start);
  const e = Math.floor(end);
  const sign = e < s ? -1 : 1;
  const lo = Math.min(s, e);
  const hi = Math.max(s, e);
  let count = 0;
  for (let serial = lo; serial <= hi; serial++) {
    const day = serialToDate(serial).getUTCDay();
    if (day !== 0 && day !== 6) count++;
  }
  return sign * count;
}

export const DATE_FUNCTIONS: FunctionSpec[] = [
  {
    name: "DATE",
    min: 3,
    max: 3,
    fn: (a) => dateToSerial(intArg(a, 0), intArg(a, 1), intArg(a, 2)),
  },
  { name: "YEAR", min: 1, max: 1, fn: (a) => dateParts(a, 0).y },
  { name: "MONTH", min: 1, max: 1, fn: (a) => dateParts(a, 0).m },
  { name: "DAY", min: 1, max: 1, fn: (a) => dateParts(a, 0).d },
  {
    name: "WEEKDAY",
    min: 1,
    max: 2,
    fn: (a) => {
      const day = serialToDate(numArg(a, 0)).getUTCDay();
      const type = a.length > 1 ? intArg(a, 1) : 1;
      switch (type) {
        case 1:
          return day + 1;
        case 2:
          return day === 0 ? 7 : day;
        case 3:
          return (day + 6) % 7;
        default:
          throw err("#NUM!");
      }
    },
  },
  {
    name: "EDATE",
    min: 2,
    max: 2,
    fn: (a) => {
      const t = addMonths(numArg(a, 0), intArg(a, 1));
      return dateToSerial(t.year, t.month0 + 1, t.day);
    },
  },
  {
    name: "EOMONTH",
    min: 2,
    max: 2,
    fn: (a) => {
      const t = addMonths(numArg(a, 0), intArg(a, 1));
      return dateToSerial(t.year, t.month0 + 1, daysInMonth(t.year, t.month0));
    },
  },
  {
    name: "DATEDIF",
    min: 3,
    max: 3,
    fn: (a) => datedif(numArg(a, 0), numArg(a, 1), textArg(a, 2)),
  },
  { name: "DAYS", min: 2, max: 2, fn: (a) => daysBetween(numArg(a, 1), numArg(a, 0)) },
  {
    name: "NETWORKDAYS",
    min: 2,
    max: 2,
    fn: (a) => networkDays(numArg(a, 0), numArg(a, 1)),
  },
  {
    name: "TODAY",
    min: 0,
    max: 0,
    // The user's local calendar day, not the UTC day.
    fn: (a) => localSerialOf(a.clock()),
  },
  {
    name: "NOW",
    min: 0,
    max: 0,
    fn: (a) => {
      const now = a.clock();
      const seconds = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
      return finite(localSerialOf(now) + seconds / 86400);
    },
  },
];
