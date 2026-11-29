/**
 * ARENA view-model pins: gaps stay gaps, setup checks mirror the backend limits,
 * and report exports carry exactly what the backend produced.
 */
import { describe, expect, it } from "vitest";
import {
  configToJson,
  defaultDraft,
  equityCsvRows,
  equitySeriesToTs,
  fmtArena,
  fmtSigned,
  fmtTargets,
  parseSymbols,
  reportDownload,
  validateConfig,
  type ArenaPayload,
} from "./arena-model";

const payloadWithReport: ArenaPayload = {
  status: "ok",
  status_reason: null,
  action: "report",
  mode: "paper",
  live_trading: false,
  as_of: "2026-11-29T10:00:00+00:00",
  generated_at: "2026-11-29T10:01:00+00:00",
  leaderboard: [],
  equity: [],
  decisions: [],
  trades: [],
  skipped: [],
  report: {
    markdown: "# Alpha Arena evaluation report\n",
    json: { schema: "showme.arena.report/1" },
  },
};

describe("equitySeriesToTs", () => {
  it("keeps non-finite values as gaps and drops agents with fewer than two points", () => {
    const series = equitySeriesToTs([
      {
        agent: "Alpha",
        points: [
          { t: 1, v: 100 },
          { t: 2, v: Number.NaN },
          { t: 3, v: 101 },
        ],
      },
      { agent: "Beta", points: [{ t: 1, v: 100 }] },
    ]);
    expect(series).toHaveLength(1);
    expect(series[0].id).toBe("arena-Alpha");
    expect(series[0].points.map((p) => p.v)).toEqual([100, null, 101]);
  });
});

describe("number formatting", () => {
  it("renders null and non-finite values as the em dash, never zero", () => {
    expect(fmtArena(null)).toBe("—");
    expect(fmtArena(Number.NaN)).toBe("—");
    expect(fmtArena(undefined)).toBe("—");
    expect(fmtSigned(null)).toBe("—");
  });

  it("uses fixed digits and an explicit sign for signed figures", () => {
    expect(fmtArena(1234.5)).toBe("1,234.50");
    expect(fmtSigned(3.14159)).toBe("+3.14");
    expect(fmtSigned(-2)).toBe("-2.00");
    expect(fmtSigned(0)).toBe("0.00");
  });

  it("describes targets, with flat for an empty book", () => {
    expect(fmtTargets({})).toBe("flat");
    expect(fmtTargets({ "BTC-USD": 0.5, "ETH-USD": -0.25 })).toBe(
      "BTC-USD +0.50, ETH-USD -0.25",
    );
  });
});

describe("setup draft", () => {
  it("accepts the default draft", () => {
    expect(validateConfig(defaultDraft())).toEqual([]);
  });

  it("refuses fewer than two agents and out-of-range cadence", () => {
    const cfg = {
      ...defaultDraft(),
      agents: [defaultDraft().agents[0]],
      round_seconds: 30,
    };
    const problems = validateConfig(cfg);
    expect(problems.some((p) => p.includes("2 to 6 agents"))).toBe(true);
    expect(problems.some((p) => p.includes("60 to 3600 seconds"))).toBe(true);
  });

  it("flags duplicate agent names case-insensitively", () => {
    const base = defaultDraft();
    const cfg = {
      ...base,
      agents: [
        base.agents[0],
        { ...base.agents[1], name: base.agents[0].name.toUpperCase() },
      ],
    };
    expect(validateConfig(cfg).some((p) => p.includes("used twice"))).toBe(true);
  });

  it("parses symbols from commas and spaces, upper-cased and de-duplicated", () => {
    expect(parseSymbols(" btc-usd, eth-usd  BTC-USD ")).toEqual(["BTC-USD", "ETH-USD"]);
  });

  it("serialises the configure payload with trimmed names and models", () => {
    const base = defaultDraft();
    const json = JSON.parse(
      configToJson({
        ...base,
        agents: [{ ...base.agents[0], name: "  Claude  ", model: " m " }, base.agents[1]],
      }),
    );
    expect(json.agents[0]).toEqual({
      name: "Claude",
      provider: "anthropic",
      model: "m",
      prompt: "",
    });
    expect(json.round_seconds).toBe(900);
  });
});

describe("report downloads", () => {
  it("returns the backend markdown verbatim", () => {
    const dl = reportDownload(payloadWithReport, "markdown", "2026-11-29T10-00-00");
    expect(dl).toEqual({
      filename: "alpha-arena-report-2026-11-29T10-00-00.md",
      mime: "text/markdown",
      content: "# Alpha Arena evaluation report\n",
    });
  });

  it("serialises the JSON bundle with its schema", () => {
    const dl = reportDownload(payloadWithReport, "json", "stamp");
    expect(dl?.mime).toBe("application/json");
    expect(JSON.parse(dl?.content ?? "{}").schema).toBe("showme.arena.report/1");
  });

  it("returns null when no report was requested", () => {
    expect(reportDownload({ ...payloadWithReport, report: null }, "json", "s")).toBeNull();
  });
});

describe("equity CSV rows", () => {
  it("writes ISO timestamps and leaves gaps empty", () => {
    const rows = equityCsvRows([
      {
        agent: "Alpha",
        points: [
          { t: 0, v: 100 },
          { t: 3600000, v: Number.NaN },
        ],
      },
    ]);
    expect(rows).toEqual([
      ["1970-01-01T00:00:00.000Z", "Alpha", 100],
      ["1970-01-01T01:00:00.000Z", "Alpha", ""],
    ]);
  });
});

describe("ARENA setup guard (review fixes)", () => {
  it("refuses a cleared or non-numeric capital, fee or slippage instead of sending null", () => {
    const cfg = { ...defaultDraft(), starting_capital: Number.NaN };
    expect(validateConfig(cfg).some((p) => p.startsWith("Starting capital"))).toBe(true);
    expect(validateConfig({ ...defaultDraft(), fee_bps: Number.NaN }).some((p) => p.startsWith("Fee"))).toBe(true);
    expect(
      validateConfig({ ...defaultDraft(), slippage_bps: 101 }).some((p) => p.startsWith("Slippage")),
    ).toBe(true);
  });

  it("refuses capital below the minimum and above the maximum", () => {
    expect(validateConfig({ ...defaultDraft(), starting_capital: 99 }).length).toBeGreaterThan(0);
    expect(validateConfig({ ...defaultDraft(), starting_capital: 10_000_001 }).length).toBeGreaterThan(0);
    expect(validateConfig({ ...defaultDraft(), starting_capital: 100 })).toEqual([]);
  });

  it("refuses an agent name the backend would reject and an empty model", () => {
    const badName = defaultDraft();
    badName.agents[0] = { ...badName.agents[0], name: "Bad/Name" };
    expect(validateConfig(badName).some((p) => p.includes("may use letters"))).toBe(true);

    const noModel = defaultDraft();
    noModel.agents[1] = { ...noModel.agents[1], model: "   " };
    expect(validateConfig(noModel).some((p) => p.includes("needs a model name"))).toBe(true);
  });
});
