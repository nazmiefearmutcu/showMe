import { describe, expect, it } from "vitest";
import { ovdvSurfaceData } from "./ovdv-surface";

describe("ovdvSurfaceData", () => {
  const rows = [
    { tenor: "1W", delta: "10P", vol: 6.9 },
    { tenor: "1W", delta: "ATM", vol: 6.45 },
    { tenor: "1M", delta: "ATM", vol: 7.1 },
    { tenor: "1M", delta: "25C", vol: 0 },
  ];

  it("shapes tenor rows by delta columns in percent, keeping the payload unit", () => {
    const data = ovdvSurfaceData({
      rows,
      tenors: ["1W", "1M"],
      deltas: ["10P", "ATM", "25C"],
      basis: "realized",
    });
    expect(data?.z).toEqual([
      [6.9, 6.45, null],
      [null, 7.1, 0],
    ]);
    expect(data?.xTickLabels).toEqual(["10P", "ATM", "25C"]);
    expect(data?.yTickLabels).toEqual(["1W", "1M"]);
    expect(data?.zFormat).toEqual({ suffix: "%", decimals: 2 });
    expect(data?.zLabel).toBe("Vol (realized)");
  });

  it("keeps a real zero quote as zero and a missing quote as null", () => {
    const data = ovdvSurfaceData({
      rows,
      tenors: ["1M"],
      deltas: ["ATM", "25C"],
      basis: "x",
    });
    expect(data?.z).toEqual([[7.1, 0]]);
  });

  it("returns null when there is no tenor, no delta, or no quote at all", () => {
    expect(ovdvSurfaceData({ rows, tenors: [], deltas: ["ATM"], basis: "x" })).toBeNull();
    expect(ovdvSurfaceData({ rows, tenors: ["1W"], deltas: [], basis: "x" })).toBeNull();
    expect(
      ovdvSurfaceData({ rows: [], tenors: ["1W"], deltas: ["ATM"], basis: "x" }),
    ).toBeNull();
  });

  it("ignores rows with a non-finite vol instead of drawing them", () => {
    const data = ovdvSurfaceData({
      rows: [
        { tenor: "1W", delta: "ATM", vol: Number.NaN },
        { tenor: "1W", delta: "10P", vol: 5 },
      ],
      tenors: ["1W"],
      deltas: ["10P", "ATM"],
      basis: "x",
    });
    expect(data?.z).toEqual([[5, null]]);
  });
});
