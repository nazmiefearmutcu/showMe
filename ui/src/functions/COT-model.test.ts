/**
 * COT view model — gaps, bands, flips and export shape (pure, no DOM).
 */
import { describe, expect, it } from "vitest";
import {
  buildHistorySeries,
  CSV_HEADER,
  csvRows,
  dateToMs,
  extremeBands,
  formatChange,
  formatContracts,
  formatPercentile,
  percentileTrend,
  readTone,
  reportRows,
  zeroFlipMarkers,
  type CotHistoryRow,
} from "./COT-model";

function row(date: string, over: Partial<CotHistoryRow> = {}): CotHistoryRow {
  return {
    date,
    open_interest: 1000,
    open_interest_chg: null,
    commercial_long: 100,
    commercial_short: 50,
    commercial_net: 50,
    commercial_net_chg: null,
    speculative_long: 300,
    speculative_short: 100,
    speculative_net: 200,
    speculative_net_chg: null,
    nonreportable_long: null,
    nonreportable_short: null,
    nonreportable_net: null,
    spread: null,
    commercial_net_pctl: null,
    speculative_net_pctl: null,
    open_interest_pctl: null,
    ...over,
  };
}

describe("dateToMs", () => {
  it("parses an ISO date as UTC midnight and rejects junk", () => {
    expect(dateToMs("2026-11-17")).toBe(Date.UTC(2026, 10, 17));
    expect(dateToMs("not a date")).toBeNull();
    expect(dateToMs(null)).toBeNull();
  });
});

describe("buildHistorySeries", () => {
  it("returns net lines on the left axis and open interest bars on the right", () => {
    const series = buildHistorySeries([
      row("2026-11-10"),
      row("2026-11-17", { speculative_net: null }),
    ]);
    const byId = Object.fromEntries(series.map((s) => [s.id, s]));
    expect(byId.speculative_net?.kind).toBe("line");
    expect(byId.speculative_net?.axis).toBe("left");
    expect(byId.open_interest?.kind).toBe("bar");
    expect(byId.open_interest?.axis).toBe("right");
  });

  it("keeps a missing value as a null gap, never zero", () => {
    const series = buildHistorySeries([
      row("2026-11-10"),
      row("2026-11-17", { speculative_net: null }),
    ]);
    const spec = series.find((s) => s.id === "speculative_net");
    expect(spec?.points.map((p) => p.v)).toEqual([200, null]);
  });
});

describe("zeroFlipMarkers", () => {
  it("marks a sign change between known weeks and ignores gaps and zeros", () => {
    const history = [
      row("2026-11-03", { speculative_net: 10 }),
      row("2026-11-10", { speculative_net: null }),
      row("2026-11-17", { speculative_net: -5 }),
      row("2026-11-24", { speculative_net: 0 }),
      row("2026-12-01", { speculative_net: 7 }),
    ];
    const markers = zeroFlipMarkers(history, "speculative_net");
    expect(markers.map((m) => m.t)).toEqual([dateToMs("2026-11-17")]);
    expect(markers[0]?.label).toBe("flip");
  });

  it("does not flip from zero", () => {
    const history = [
      row("2026-11-03", { speculative_net: 0 }),
      row("2026-11-10", { speculative_net: 4 }),
    ];
    expect(zeroFlipMarkers(history, "speculative_net")).toEqual([]);
  });
});

describe("extremeBands", () => {
  it("groups consecutive extreme weeks into one band and breaks on mid-range or gaps", () => {
    const history = [
      row("2026-11-03", { speculative_net_pctl: 85 }),
      row("2026-11-10", { speculative_net_pctl: 90 }),
      row("2026-11-17", { speculative_net_pctl: 50 }),
      row("2026-11-24", { speculative_net_pctl: null }),
      row("2026-12-01", { speculative_net_pctl: 10 }),
    ];
    const bands = extremeBands(history, "speculative_net_pctl");
    expect(bands).toEqual([
      { from: dateToMs("2026-11-03"), to: dateToMs("2026-11-10"), label: "extreme long" },
      { from: dateToMs("2026-12-01"), to: dateToMs("2026-12-01"), label: "extreme short" },
    ]);
  });

  it("draws no band when no percentile exists", () => {
    expect(extremeBands([row("2026-11-03")], "speculative_net_pctl")).toEqual([]);
  });
});

describe("percentileTrend", () => {
  it("returns the last finite values only, oldest first", () => {
    const history = [
      row("2026-11-03", { commercial_net_pctl: 10 }),
      row("2026-11-10", { commercial_net_pctl: null }),
      row("2026-11-17", { commercial_net_pctl: 30 }),
      row("2026-11-24", { commercial_net_pctl: 45 }),
    ];
    expect(percentileTrend(history, "commercial_net_pctl")).toEqual([10, 30, 45]);
    expect(percentileTrend(history, "commercial_net_pctl", 2)).toEqual([30, 45]);
  });
});

describe("reportRows and csvRows", () => {
  it("lists the report newest first", () => {
    const rows = reportRows([row("2026-11-03"), row("2026-11-10")]);
    expect(rows.map((r) => r.date)).toEqual(["2026-11-10", "2026-11-03"]);
  });

  it("exports every header column in order and leaves gaps blank", () => {
    const [record] = csvRows([row("2026-11-17", { speculative_net_chg: null })]);
    expect(record).toHaveLength(CSV_HEADER.length);
    expect(record?.[0]).toBe("2026-11-17");
    expect(record?.[CSV_HEADER.indexOf("speculative_net_chg")]).toBeNull();
  });
});

describe("formatters", () => {
  it("shows a signed change, and a dash for an unknown change", () => {
    expect(formatChange(12)).toBe("+12");
    expect(formatChange(-5)).toBe("-5");
    expect(formatChange(0)).toBe("0");
    expect(formatChange(null)).toBe("—");
  });

  it("groups contract counts and shows a dash for a gap", () => {
    expect(formatContracts(1234567)).toBe("1,234,567");
    expect(formatContracts(null)).toBe("—");
    expect(formatContracts(undefined)).toBe("—");
  });

  it("formats a percentile to one decimal or a dash", () => {
    expect(formatPercentile(83.333)).toBe("83.3");
    expect(formatPercentile(null)).toBe("—");
  });
});

describe("readTone", () => {
  it("maps bullish reads to positive, bearish to negative, the rest to neutral", () => {
    expect(readTone({ reading: "trend bullish" })).toBe("positive");
    expect(readTone({ reading: "contrarian bearish" })).toBe("negative");
    expect(readTone({ reading: "contrarian neutral" })).toBe("neutral");
  });
});
