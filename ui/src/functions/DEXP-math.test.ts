import { describe, expect, it } from "vitest";
import {
  MAX_SERIES,
  addSeries,
  assignAxes,
  planAxes,
  changeRows,
  formatCardValue,
  formatPercentPoints,
  makeSeriesRef,
  mergeByDate,
  parseSavedSets,
  parseSelection,
  resolvePresetTarget,
  withEurostatSelection,
  removeSeries,
  seriesKey,
  serialiseSelection,
  toTsPoints,
  type DexpSeriesRef,
} from "./DEXP-math";

function ref(id: string, unit: string | null = "%"): DexpSeriesRef {
  return makeSeriesRef({ provider: "fred", seriesId: id, label: id, unit })!;
}

describe("series keys and selection", () => {
  it("builds a key that separates country and filter variants of one series", () => {
    expect(seriesKey("worldbank", "NY.GDP.MKTP.CD", "USA")).not.toBe(
      seriesKey("worldbank", "NY.GDP.MKTP.CD", "DEU"),
    );
    expect(seriesKey("fred", "DGS10")).toBe("fred|DGS10||");
  });

  it("refuses a blank provider or id", () => {
    expect(makeSeriesRef({ provider: "fred", seriesId: "   " })).toBeNull();
    expect(makeSeriesRef({ provider: " ", seriesId: "DGS10" })).toBeNull();
  });

  it("reports duplicates and enforces the six-series limit", () => {
    let list: DexpSeriesRef[] = [];
    const first = addSeries(list, ref("DGS10"));
    expect(first.outcome).toBe("added");
    list = first.list;
    expect(addSeries(list, ref("DGS10")).outcome).toBe("duplicate");
    for (let i = 0; i < MAX_SERIES - 1; i += 1) {
      list = addSeries(list, ref(`S${i}`)).list;
    }
    expect(list).toHaveLength(MAX_SERIES);
    const full = addSeries(list, ref("EXTRA"));
    expect(full.outcome).toBe("full");
    expect(full.list).toHaveLength(MAX_SERIES);
  });

  it("removes by key without touching the rest", () => {
    const list = [ref("A"), ref("B")];
    expect(removeSeries(list, list[0].key).map((s) => s.seriesId)).toEqual(["B"]);
  });

  it("re-validates a stored selection and drops junk", () => {
    const raw = JSON.stringify([
      { provider: "fred", seriesId: "DGS10", label: "10y", unit: "%" },
      { provider: "", seriesId: "X" },
      "not an object",
      { provider: "fred", seriesId: "DGS10", label: "dup" },
    ]);
    const parsed = parseSelection(raw);
    expect(parsed.map((s) => s.seriesId)).toEqual(["DGS10"]);
    expect(parseSelection("{not json")).toEqual([]);
    expect(parseSelection(null)).toEqual([]);
  });

  it("round-trips a selection through its serialised form", () => {
    const list = [
      ref("DGS10"),
      makeSeriesRef({ provider: "worldbank", seriesId: "FP.CPI.TOTL.ZG", country: "USA" })!,
    ];
    const again = parseSelection(serialiseSelection(list));
    expect(again.map((s) => s.key)).toEqual(list.map((s) => s.key));
  });
});

describe("chart points", () => {
  it("keeps gaps as null, drops unreadable dates and sorts ascending", () => {
    const points = toTsPoints([
      { date: "2024-03-01", value: 3 },
      { date: "not-a-date", value: 9 },
      { date: "2024-01-01", value: 1 },
      { date: "2024-02-01", value: null },
      { date: "2024-04-01", value: Number.NaN },
    ]);
    expect(points.map((p) => p.v)).toEqual([1, null, 3, null]);
    expect(points[0].t).toBeLessThan(points[1].t);
  });

  it("returns no points for a missing series", () => {
    expect(toTsPoints(undefined)).toEqual([]);
    expect(toTsPoints(null)).toEqual([]);
  });
});

describe("axis assignment", () => {
  it("puts a series with a different unit on the right axis when dual is on", () => {
    const axes = assignAxes(
      [
        { key: "a", unit: "%" },
        { key: "b", unit: "US$" },
        { key: "c", unit: "%" },
        { key: "d", unit: null },
      ],
      true,
    );
    expect(axes).toEqual({ a: "left", b: "right", c: "left", d: "left" });
  });

  it("keeps every series on the left when dual is off", () => {
    const axes = assignAxes(
      [
        { key: "a", unit: "%" },
        { key: "b", unit: "US$" },
      ],
      false,
    );
    expect(Object.values(axes)).toEqual(["left", "left"]);
  });
});

describe("change rows", () => {
  it("computes change on the previous present value and nulls a gap", () => {
    const rows = changeRows([
      { date: "2024-01-01", value: 4 },
      { date: "2024-02-01", value: null },
      { date: "2024-03-01", value: 4.4 },
    ]);
    expect(rows.map((r) => r.date)).toEqual(["2024-03-01", "2024-02-01", "2024-01-01"]);
    expect(rows[0].date).toBe("2024-03-01");
    expect(rows[0].value).toBe(4.4);
    expect(rows[0].change).toBeCloseTo(0.4, 10);
    expect(rows[1]).toEqual({ date: "2024-02-01", value: null, change: null });
    expect(rows[2].change).toBeNull();
  });
});

describe("merge by date", () => {
  it("unions dates across series and leaves absent values null", () => {
    const merged = mergeByDate([
      {
        label: "A",
        observations: [
          { date: "2024-01-01", value: 1 },
          { date: "2024-02-01", value: 2 },
        ],
      },
      { label: "B", observations: [{ date: "2024-02-01", value: 5 }] },
    ]);
    expect(merged.header).toEqual(["date", "A", "B"]);
    expect(merged.rows).toEqual([
      ["2024-01-01", 1, null],
      ["2024-02-01", 2, 5],
    ]);
  });
});

describe("formatting", () => {
  it("prints a null value as a dash, never zero", () => {
    expect(formatCardValue(null)).toBe("—");
    expect(formatCardValue(undefined, "%")).toBe("—");
    expect(formatCardValue(4.4, "%")).toBe("4.4 %");
  });

  it("prints a missing percentage change as a dash", () => {
    expect(formatPercentPoints(null)).toBe("—");
    expect(formatPercentPoints(2.5)).toBe("+2.5%");
    expect(formatPercentPoints(-1.25, 2)).toBe("−1.25%");
  });
});

describe("saved sets", () => {
  it("drops unnamed and duplicate sets and defaults a bad range to 10Y", () => {
    const raw = JSON.stringify([
      {
        name: " Rates ",
        range: "5Y",
        series: [{ provider: "fred", seriesId: "DGS10", label: "10y" }],
      },
      { name: "Rates", range: "1Y", series: [] },
      { name: "  ", series: [] },
      { name: "Odd", range: "7Y", series: [{ provider: "fred", seriesId: "DGS2" }] },
      "junk",
    ]);
    const sets = parseSavedSets(raw);
    expect(sets.map((s) => s.name)).toEqual(["Rates", "Odd"]);
    expect(sets[0].range).toBe("5Y");
    expect(sets[1].range).toBe("10Y");
    expect(sets[1].series[0].seriesId).toBe("DGS2");
  });

  it("returns no sets for unreadable storage", () => {
    expect(parseSavedSets("[")).toEqual([]);
    expect(parseSavedSets(null)).toEqual([]);
  });
});

describe("axis plan by unit", () => {
  it("puts the first unit left and the second unit right, and lists a third unit as shared", () => {
    const plan = planAxes(
      [
        { key: "a", unit: "%" },
        { key: "b", unit: "US$" },
        { key: "c", unit: "EUR" },
        { key: "d", unit: "%" },
        { key: "e", unit: "US$" },
      ],
      true,
    );
    expect(plan.axes).toEqual({ a: "left", b: "right", c: "right", d: "left", e: "right" });
    expect(plan.sharedUnits).toEqual(["EUR"]);
    expect(plan.rightUnit).toBe("US$");
  });

  it("shares no unit when only two units exist", () => {
    const plan = planAxes(
      [
        { key: "a", unit: "%" },
        { key: "b", unit: "US$" },
      ],
      true,
    );
    expect(plan.sharedUnits).toEqual([]);
    expect(plan.rightUnit).toBe("US$");
  });

  it("keeps everything left with dual off and reports no shared unit", () => {
    const plan = planAxes(
      [
        { key: "a", unit: "%" },
        { key: "b", unit: "US$" },
        { key: "c", unit: "EUR" },
      ],
      false,
    );
    expect(Object.values(plan.axes)).toEqual(["left", "left", "left"]);
    expect(plan.sharedUnits).toEqual([]);
    expect(plan.rightUnit).toBeNull();
  });
});

// ---------------------------------------------------------------- macro05: Eurostat filters and preset targets

describe("withEurostatSelection", () => {
  it("adds geo and freq and keeps the dimensions the user typed in order", () => {
    expect(withEurostatSelection("unit=PC_ACT", { geo: "DE", freq: "M" })).toBe(
      "unit=PC_ACT,geo=DE,freq=M",
    );
  });

  it("replaces an existing geo but leaves other dimensions alone", () => {
    expect(withEurostatSelection("geo=EA20,coicop=CP00", { geo: "FR" })).toBe("geo=FR,coicop=CP00");
  });

  it("keeps the text as it was when the selection is empty", () => {
    expect(withEurostatSelection("geo=DE, unit=PC_ACT ;", { geo: "", freq: null })).toBe(
      "geo=DE,unit=PC_ACT",
    );
    expect(withEurostatSelection(undefined, {})).toBe("");
  });

  it("keeps a bare word as written instead of dropping it", () => {
    expect(withEurostatSelection("geo", { freq: "A" })).toBe("geo,freq=A");
  });
});

describe("resolvePresetTarget", () => {
  it("uses the preset's own series and filters when no selector is set", () => {
    const target = resolvePresetTarget({
      provider: "eurostat",
      series_id: "demo_pjan",
      label: "Population",
      options: { filters: "freq=A,geo=EU27_2020" },
    });
    expect(target).toEqual({
      seriesId: "demo_pjan",
      label: "Population",
      country: null,
      filters: "freq=A,geo=EU27_2020",
    });
  });

  it("replaces the Eurostat geo and labels the country when it differs from the preset", () => {
    const target = resolvePresetTarget(
      {
        provider: "eurostat",
        series_id: "demo_pjan",
        label: "Population",
        options: { filters: "freq=A,geo=EU27_2020" },
      },
      { eurostatGeo: "SE" },
    );
    expect(target?.filters).toBe("freq=A,geo=SE");
    expect(target?.label).toBe("Population · SE");
  });

  it("swaps the StatCan vector for the chosen region and returns null for a missing one", () => {
    const preset = {
      provider: "statcan",
      series_id: "v52300157",
      label: "Housing starts",
      options: { province_vectors: { Canada: "v52300157", Quebec: "v52300163" } },
    };
    expect(resolvePresetTarget(preset, { statcanRegion: "Quebec" })?.seriesId).toBe("v52300163");
    expect(resolvePresetTarget(preset, { statcanRegion: "Canada" })?.label).toBe("Housing starts");
    expect(resolvePresetTarget(preset, { statcanRegion: "Nunavut" })).toBeNull();
  });

  it("does not add a national-only StatCan preset under another region", () => {
    const national = { provider: "statcan", series_id: "v41690973", label: "Canada CPI, all-items" };
    expect(resolvePresetTarget(national, { statcanRegion: "Ontario" })).toBeNull();
    expect(resolvePresetTarget(national, { statcanRegion: "Canada" })?.seriesId).toBe("v41690973");
    expect(resolvePresetTarget(national, {})?.label).toBe("Canada CPI, all-items");
  });

  it("keeps World Bank country options on the target", () => {
    const target = resolvePresetTarget({
      provider: "worldbank",
      series_id: "NY.GDP.MKTP.CD",
      label: "GDP",
      options: { country: "DEU" },
    });
    expect(target?.country).toBe("DEU");
  });
});
