/**
 * Guard: a memo that builds money text must depend on the display currency.
 *
 * A useMemo / useCallback whose body calls a currency formatter keeps the old currency
 * until its own inputs change. Each such memo has to list the display currency (or the
 * revision) in its dependency array. This scans the UI source, so a new site fails here.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");
const FORMATTERS =
  /\b(formatCurrency|formatSignedCurrency|displayAmount|convertFromUsd)\s*\(/;
const CURRENCY_DEP = /currency|revision|rev\b/i;

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      sourceFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.|\.d\.ts$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

/** Index of the bracket that closes the one opened at `open`, skipping string literals. */
function closingIndex(text: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** The dependency array text: the last top-level argument of the hook call. */
function depsOf(source: string): string {
  // A trailing comma before the closing bracket is not a separator.
  const args = source.replace(/,\s*$/, "");
  let depth = 0;
  let lastComma = -1;
  let quote: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const ch = args[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) lastComma = i;
  }
  return lastComma >= 0 ? args.slice(lastComma + 1) : "";
}

function findUnsafeMemos(file: string, text: string): string[] {
  const problems: string[] = [];
  const hook = /\buse(Memo|Callback)\(/g;
  let match: RegExpExecArray | null;
  while ((match = hook.exec(text)) !== null) {
    const open = match.index + match[0].length - 1;
    const close = closingIndex(text, open);
    if (close < 0) continue;
    const args = text.slice(open + 1, close);
    if (!FORMATTERS.test(args)) continue;
    if (!CURRENCY_DEP.test(depsOf(args))) {
      const line = text.slice(0, match.index).split("\n").length;
      problems.push(`${relative(SRC, file).split(sep).join("/")}:${line}`);
    }
  }
  return problems;
}

describe("currency-aware memos", () => {
  it("every useMemo/useCallback that formats money lists the display currency in its deps", () => {
    const problems = sourceFiles(SRC).flatMap((file) =>
      findUnsafeMemos(file, readFileSync(file, "utf8")),
    );
    expect(problems).toEqual([]);
  });

  it("detects a memo that formats money without a currency dependency", () => {
    const sample = "const v = useMemo(() => formatCurrency(x), [x]);";
    expect(findUnsafeMemos("sample.tsx", sample)).toHaveLength(1);
    const fixed =
      "const currency = useDisplayCurrency();\nconst v = useMemo(() => formatCurrency(x), [x, currency]);";
    expect(findUnsafeMemos("sample.tsx", fixed)).toEqual([]);
  });
});
