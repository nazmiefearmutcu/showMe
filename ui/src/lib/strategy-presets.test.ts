/**
 * Signal-mode templates: each one is a self-consistent rule set (aliases resolve,
 * operands are known) and "custom" has no template to apply.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SIGNAL_MODES, signalTemplate, type SignalMode } from "./strategy-presets";

/** Canonical default-parameter templates shared with backend/showme/strategies/presets.py. */
// Vitest runs from the ui/ directory, so the fixture path is resolved from there.
const FIXTURE = JSON.parse(
  readFileSync(resolve(process.cwd(), "src/lib/strategy-presets.fixture.json"), "utf-8"),
) as Record<string, unknown>;

const PRICE_FIELDS = new Set(["close", "open", "high", "low", "volume"]);

describe("signalTemplate", () => {
  it("has no template for custom", () => {
    expect(signalTemplate("custom")).toBeNull();
  });

  it.each(SIGNAL_MODES.filter((m): m is Exclude<SignalMode, "custom"> => m !== "custom"))(
    "%s resolves every rule operand to an alias or price field",
    (mode) => {
      const t = signalTemplate(mode);
      expect(t).not.toBeNull();
      if (!t) return;
      const aliases = new Set(t.indicators.map((i) => i.alias));
      expect(aliases.size).toBe(t.indicators.length);
      for (const rule of [...t.entry_rules, ...t.exit_rules]) {
        for (const operand of [rule.left, rule.right]) {
          if (operand.startsWith("literal:")) {
            expect(Number.isFinite(Number(operand.slice("literal:".length)))).toBe(true);
          } else {
            expect(PRICE_FIELDS.has(operand) || aliases.has(operand)).toBe(true);
          }
        }
      }
      expect(t.entry_rules.length).toBeGreaterThan(0);
      expect(t.exit_rules.length).toBeGreaterThan(0);
    },
  );

  it("crossover uses two moving averages and threshold uses RSI levels", () => {
    expect(signalTemplate("crossover")?.indicators.map((i) => i.id)).toEqual([
      "sma",
      "sma",
    ]);
    expect(signalTemplate("threshold")?.indicators[0].id).toBe("rsi");
    expect(signalTemplate("threshold")?.entry_rules[0].right).toBe("literal:30");
  });

  it("breakout avoids the Donchian channel, which includes the current bar", () => {
    const ids = signalTemplate("breakout")?.indicators.map((i) => i.id) ?? [];
    expect(ids).not.toContain("donchian");
    expect(ids).toContain("bollinger_upper");
  });

  it.each(SIGNAL_MODES.filter((m): m is Exclude<SignalMode, "custom"> => m !== "custom"))(
    "%s matches the shared fixture used by the Python presets",
    (mode) => {
      expect(signalTemplate(mode)).toEqual(FIXTURE[mode]);
    },
  );
});
