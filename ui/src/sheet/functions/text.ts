import { err, parseNumberText, type Scalar, toNumber, toText } from "../values";
import {
  type Args,
  flatValues,
  type FunctionSpec,
  intArg,
  numArg,
  scalarArg,
  textArg,
} from "./args";
import { formatDateText, isDateTextPattern } from "./datetext";
import { roundHalfAway } from "./math";

/**
 * TEXT() formats. Date and time codes (yyyy, mmm, dd, hh:mm, AM/PM ...) format the value as an Excel
 * serial; otherwise numeric codes apply: 0, #, ",", "." and a trailing %.
 */
export function formatWithPattern(x: number, pattern: string): string {
  if (isDateTextPattern(pattern)) return formatDateText(x, pattern);
  const percent = pattern.includes("%");
  const value = x * (percent ? 100 : 1);
  const core = pattern.replace(/[^0#.,]/g, "");
  const [intPattern, decPattern = ""] = core.split(".");
  const decimals = (decPattern.match(/[0#]/g) ?? []).length;
  const minInt = (intPattern.match(/0/g) ?? []).length;
  const grouping = intPattern.includes(",");
  const fixed = roundHalfAway(value, decimals).toFixed(decimals);
  const negative = fixed.startsWith("-");
  const digits = negative ? fixed.slice(1) : fixed;
  let [intDigits, frac] = digits.split(".");
  intDigits = intDigits.padStart(minInt, "0");
  if (minInt === 0 && intDigits === "0") intDigits = "";
  if (grouping) intDigits = intDigits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const body =
    frac !== undefined && decimals > 0 ? `${intDigits}.${frac}` : intDigits || "0";
  const sign = negative && Number(digits) !== 0 ? "-" : "";
  return `${sign}${body}${percent ? "%" : ""}`;
}

function proper(s: string): string {
  return s
    .toLowerCase()
    .replace(
      /(^|[^A-Za-zÀ-ɏ'])([A-Za-zÀ-ɏ])/g,
      (_m, p: string, c: string) => p + c.toUpperCase(),
    );
}

function findAt(a: Args, ignoreCase: boolean): number {
  const needle = textArg(a, 0);
  const hay = textArg(a, 1);
  const start = a.length > 2 ? intArg(a, 2) : 1;
  if (start < 1 || start > hay.length + 1) throw err("#VALUE!");
  const idx = ignoreCase
    ? hay.toLowerCase().indexOf(needle.toLowerCase(), start - 1)
    : hay.indexOf(needle, start - 1);
  if (idx < 0) throw err("#VALUE!");
  return idx + 1;
}

export const TEXT_FUNCTIONS: FunctionSpec[] = [
  {
    name: "CONCAT",
    min: 1,
    max: Infinity,
    fn: (a) => {
      let out = "";
      for (let i = 0; i < a.length; i++) {
        for (const c of flatValues(a.value(i))) out += toText(c);
      }
      return out;
    },
  },
  {
    name: "CONCATENATE",
    min: 1,
    max: Infinity,
    fn: (a) => {
      let out = "";
      for (let i = 0; i < a.length; i++) {
        for (const c of flatValues(a.value(i))) out += toText(c);
      }
      return out;
    },
  },
  {
    name: "LEFT",
    min: 1,
    max: 2,
    fn: (a) => {
      const n = a.length > 1 ? intArg(a, 1) : 1;
      if (n < 0) throw err("#VALUE!");
      return textArg(a, 0).slice(0, n);
    },
  },
  {
    name: "RIGHT",
    min: 1,
    max: 2,
    fn: (a) => {
      const n = a.length > 1 ? intArg(a, 1) : 1;
      if (n < 0) throw err("#VALUE!");
      const s = textArg(a, 0);
      return n === 0 ? "" : s.slice(-n);
    },
  },
  {
    name: "MID",
    min: 3,
    max: 3,
    fn: (a) => {
      const start = intArg(a, 1);
      const n = intArg(a, 2);
      if (start < 1 || n < 0) throw err("#VALUE!");
      return textArg(a, 0).substr(start - 1, n);
    },
  },
  { name: "LEN", min: 1, max: 1, fn: (a) => textArg(a, 0).length },
  { name: "UPPER", min: 1, max: 1, fn: (a) => textArg(a, 0).toUpperCase() },
  { name: "LOWER", min: 1, max: 1, fn: (a) => textArg(a, 0).toLowerCase() },
  { name: "PROPER", min: 1, max: 1, fn: (a) => proper(textArg(a, 0)) },
  { name: "TRIM", min: 1, max: 1, fn: (a) => textArg(a, 0).replace(/ +/g, " ").trim() },
  {
    name: "TEXT",
    min: 2,
    max: 2,
    fn: (a) => formatWithPattern(numArg(a, 0), textArg(a, 1)),
  },
  { name: "FIND", min: 2, max: 3, fn: (a) => findAt(a, false) },
  { name: "SEARCH", min: 2, max: 3, fn: (a) => findAt(a, true) },
  {
    name: "SUBSTITUTE",
    min: 3,
    max: 4,
    fn: (a) => {
      const text = textArg(a, 0);
      const oldText = textArg(a, 1);
      const newText = textArg(a, 2);
      if (oldText === "") return text;
      if (a.length < 4) return text.split(oldText).join(newText);
      const instance = intArg(a, 3);
      if (instance < 1) throw err("#VALUE!");
      let idx = -1;
      let from = 0;
      for (let k = 0; k < instance; k++) {
        idx = text.indexOf(oldText, from);
        if (idx < 0) return text;
        from = idx + oldText.length;
      }
      return text.slice(0, idx) + newText + text.slice(idx + oldText.length);
    },
  },
  {
    name: "REPT",
    min: 2,
    max: 2,
    fn: (a) => {
      const n = intArg(a, 1);
      if (n < 0) throw err("#VALUE!");
      return textArg(a, 0).repeat(n);
    },
  },
  { name: "EXACT", min: 2, max: 2, fn: (a) => textArg(a, 0) === textArg(a, 1) },
  {
    name: "VALUE",
    min: 1,
    max: 1,
    fn: (a) => {
      const v: Scalar = scalarArg(a, 0);
      if (typeof v === "string") {
        const n = parseNumberText(v);
        if (n === null) throw err("#VALUE!");
        return n;
      }
      return toNumber(v);
    },
  },
  {
    name: "CHAR",
    min: 1,
    max: 1,
    fn: (a) => {
      const n = intArg(a, 0);
      if (n < 1 || n > 255) throw err("#VALUE!");
      return String.fromCharCode(n);
    },
  },
  {
    name: "CODE",
    min: 1,
    max: 1,
    fn: (a) => {
      const s = textArg(a, 0);
      if (s.length === 0) throw err("#VALUE!");
      return s.charCodeAt(0);
    },
  },
];
