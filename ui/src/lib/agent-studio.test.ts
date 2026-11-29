/**
 * Pure helpers of the agent studio client. No network: the I/O functions are
 * exercised through the component tests with the module spied.
 */
import { describe, expect, it } from "vitest";
import {
  agentExportFilename,
  describeSchedule,
  findPlaceholders,
  fillTemplate,
  formatInterval,
  isScheduleDue,
  nextRunAt,
  parseFunctionList,
  parseImportText,
  type StudioSchedule,
} from "./agent-studio";

function schedule(overrides: Partial<StudioSchedule> = {}): StudioSchedule {
  return {
    id: "s1",
    agent_id: "a1",
    agent_name: "Scout",
    query: "",
    interval_minutes: 60,
    enabled: true,
    created_at: "2026-11-01T00:00:00+00:00",
    last_run_at: null,
    run_count: 0,
    ...overrides,
  };
}

describe("parseFunctionList", () => {
  it("normalises case, separators and duplicates", () => {
    expect(parseFunctionList("des, fa\nDES ;eco  ")).toEqual(["DES", "FA", "ECO"]);
    expect(parseFunctionList("   ")).toEqual([]);
  });
});

describe("parseImportText", () => {
  it("parses an object or a list", () => {
    expect(parseImportText('{"name":"x"}')).toEqual({ name: "x" });
    expect(parseImportText("[{}]")).toEqual([{}]);
  });

  it("rejects non-JSON and scalar JSON with user-facing messages", () => {
    expect(() => parseImportText("not json")).toThrow(/not valid JSON/);
    expect(() => parseImportText("42")).toThrow(/agent object or a list/);
    expect(() => parseImportText("null")).toThrow(/agent object or a list/);
  });
});

describe("agentExportFilename", () => {
  it("slugs the agent name into a safe file name", () => {
    expect(agentExportFilename("Value Scout #1!")).toBe("value-scout-1.showme-agent.json");
    expect(agentExportFilename("???")).toBe("agent.showme-agent.json");
  });
});

describe("workflow placeholders", () => {
  it("finds unique placeholder names in order", () => {
    expect(findPlaceholders("Check {{TICKER}} vs {{ TICKER }} at {{WEIGHT}}")).toEqual([
      "TICKER",
      "WEIGHT",
    ]);
    expect(findPlaceholders("no placeholders {{lower}}")).toEqual([]);
  });

  it("fills values and reports missing ones instead of running blank", () => {
    const filled = fillTemplate("Check {{TICKER}} weight {{WEIGHT}}", { TICKER: " MSFT " });
    expect(filled.text).toBe("Check MSFT weight {{WEIGHT}}");
    expect(filled.missing).toEqual(["WEIGHT"]);
    expect(fillTemplate("{{A}}", { A: "1" }).missing).toEqual([]);
  });
});

describe("schedule timing", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");

  it("is due when never run, and after the interval has elapsed", () => {
    expect(isScheduleDue(schedule(), now)).toBe(true);
    const recent = schedule({ last_run_at: "2026-11-29T11:30:00Z" });
    expect(isScheduleDue(recent, now)).toBe(false);
    const old = schedule({ last_run_at: "2026-11-29T10:59:00Z" });
    expect(isScheduleDue(old, now)).toBe(true);
  });

  it("is never due while disabled", () => {
    expect(isScheduleDue(schedule({ enabled: false }), now)).toBe(false);
    expect(nextRunAt(schedule({ enabled: false }))).toBeNull();
  });

  it("reports the next run from the last run plus the interval", () => {
    const s = schedule({ last_run_at: "2026-11-29T11:00:00Z" });
    expect(nextRunAt(s)).toBe("2026-11-29T12:00:00.000Z");
    expect(nextRunAt(schedule())).toBe("now");
  });

  it("labels intervals with presets and plain units", () => {
    expect(formatInterval(60)).toBe("Hourly");
    expect(formatInterval(2880)).toBe("Every 2 d");
    expect(formatInterval(90)).toBe("Every 90 min");
    expect(formatInterval(180)).toBe("Every 3 h");
  });
});

describe("schedule timing helpers", () => {
  const base = {
    id: "s1",
    agent_id: "a1",
    agent_name: "Desk",
    query: "",
    enabled: true,
    created_at: "2026-11-01T00:00:00+00:00",
    run_count: 0,
  };

  it("describes a cron schedule by its expression", () => {
    const row = { ...base, interval_minutes: null, cron: "0 9 * * 1-5", last_run_at: null };
    expect(describeSchedule(row)).toBe("Cron 0 9 * * 1-5");
  });

  it("uses the backend next_run_at for due and next-run answers", () => {
    const row = {
      ...base,
      interval_minutes: null,
      cron: "0 9 * * 1-5",
      last_run_at: null,
      next_run_at: "2026-11-30T09:00:00+00:00",
    };
    expect(isScheduleDue(row, Date.parse("2026-11-30T08:59:00+00:00"))).toBe(false);
    expect(isScheduleDue(row, Date.parse("2026-11-30T09:00:00+00:00"))).toBe(true);
    expect(nextRunAt(row)).toBe("2026-11-30T09:00:00+00:00");
  });

  it("reports a cron schedule the backend cannot place as having no next run, never due", () => {
    const row = { ...base, kind: "cron" as const, cron: "0 0 31 2 *", interval_minutes: null, enabled: true, last_run_at: null, next_run_at: null };
    expect(nextRunAt(row)).toBeNull();
    expect(isScheduleDue(row, Date.parse("2026-11-30T09:00:00+00:00"))).toBe(false);
  });

  it("reports a paused schedule as having no next run", () => {
    const row = { ...base, enabled: false, interval_minutes: 60, last_run_at: null, next_run_at: null };
    expect(nextRunAt(row)).toBeNull();
    expect(isScheduleDue(row, Date.now())).toBe(false);
  });
});
