import { describe, expect, it } from "vitest";
import type { FunctionManifest } from "@/manifest/types";
import {
  isIsoDay,
  ovdvAppliedPeriodCaption,
  ovdvLookbackFromSeed,
  ovdvPeriodCaption,
  ovdvPeriodRequestParams,
} from "./ovdv-controls";

/** Test-only cast: the fixtures carry the fields the helper reads, not a full manifest. */
function asManifest(value: unknown): Pick<FunctionManifest, "inputs" | "defaults"> {
  return value as Pick<FunctionManifest, "inputs" | "defaults">;
}

const SEED_DEFAULTS = { lookback: "1Y" };
const SEED_INPUTS = [
  {
    name: "lookback",
    label: "Lookback",
    control: "select",
    required: false,
    description: "Lookback",
    options: ["1D", "5D", "1M", "3M", "1Y"],
    depends_on: [],
  },
];

describe("ovdvLookbackFromSeed", () => {
  it("reads the lookback presets and seed default from the OVDV seed", () => {
    expect(
      ovdvLookbackFromSeed(asManifest({ inputs: SEED_INPUTS, defaults: SEED_DEFAULTS })),
    ).toEqual({
      options: ["1D", "5D", "1M", "3M", "1Y"],
      seedDefault: "1Y",
    });
  });

  it("offers nothing until the manifest loads", () => {
    expect(ovdvLookbackFromSeed(null)).toEqual({ options: [], seedDefault: null });
  });

  it("drops a seed default that is not one of its own options", () => {
    expect(
      ovdvLookbackFromSeed(
        asManifest({ inputs: SEED_INPUTS, defaults: { lookback: "10Y" } }),
      ).seedDefault,
    ).toBeNull();
  });
});

describe("isIsoDay", () => {
  it("accepts a complete calendar date and rejects partial or impossible ones", () => {
    expect(isIsoDay("2026-06-01")).toBe(true);
    expect(isIsoDay(" 2026-06-01 ")).toBe(true);
    expect(isIsoDay("")).toBe(false);
    expect(isIsoDay("2026-06")).toBe(false);
    expect(isIsoDay("2026-02-30")).toBe(false);
    expect(isIsoDay("01/06/2026")).toBe(false);
  });
});

describe("ovdvPeriodRequestParams", () => {
  it("sends nothing when the lookback is the seed default and no dates are typed", () => {
    expect(ovdvPeriodRequestParams({ lookback: "1Y", start: "", end: "" }, "1Y")).toEqual(
      {},
    );
  });

  it("sends a lookback the user chose, when no start date overrides it", () => {
    expect(ovdvPeriodRequestParams({ lookback: "3M", start: "", end: "" }, "1Y")).toEqual({
      lookback: "3M",
    });
  });

  it("sends the start and end dates and drops the lookback that they override", () => {
    expect(
      ovdvPeriodRequestParams(
        { lookback: "3M", start: "2026-06-01", end: "2026-06-30" },
        "1Y",
      ),
    ).toEqual({ start_date: "2026-06-01", end_date: "2026-06-30" });
  });

  it("keeps the lookback when only an end date is set, since it counts back from that date", () => {
    expect(
      ovdvPeriodRequestParams({ lookback: "1M", start: "", end: "2026-09-30" }, "1Y"),
    ).toEqual({ lookback: "1M", end_date: "2026-09-30" });
  });

  it("does not send an incomplete date", () => {
    expect(
      ovdvPeriodRequestParams({ lookback: "1Y", start: "2026-06", end: "" }, "1Y"),
    ).toEqual({});
  });
});

describe("ovdvPeriodCaption", () => {
  it("names the seed default when the lookback is the default", () => {
    expect(ovdvPeriodCaption({ lookback: "1Y", start: "", end: "" }, "1Y")).toBe(
      "default 1 year (seed)",
    );
  });

  it("names the user's lookback next to the seed default it replaced", () => {
    expect(ovdvPeriodCaption({ lookback: "3M", start: "", end: "" }, "1Y")).toBe(
      "3 months (you); seed default 1 year",
    );
  });

  it("says the dates override the lookback", () => {
    expect(
      ovdvPeriodCaption({ lookback: "3M", start: "2026-06-01", end: "2026-06-30" }, "1Y"),
    ).toBe("From 2026-06-01 to 2026-06-30 (dates override the lookback)");
    expect(ovdvPeriodCaption({ lookback: "3M", start: "2026-06-01", end: "" }, "1Y")).toBe(
      "From 2026-06-01 to the latest close (dates override the lookback)",
    );
  });

  it("says the lookback counts back from an end date alone", () => {
    expect(ovdvPeriodCaption({ lookback: "1M", start: "", end: "2026-09-30" }, "1Y")).toBe(
      "1 month of history back from 2026-09-30",
    );
  });
});

describe("ovdvAppliedPeriodCaption", () => {
  it("states an applied date range and says it overrides the lookback", () => {
    expect(
      ovdvAppliedPeriodCaption({
        source: "date_range",
        lookback: null,
        start_date: "2026-06-01",
        end_date: "2026-06-30",
      }),
    ).toBe("From 2026-06-01 to 2026-06-30 (dates override the lookback)");
    expect(
      ovdvAppliedPeriodCaption({ source: "date_range", start_date: "2026-06-01", end_date: null }),
    ).toBe("From 2026-06-01 to the latest close (dates override the lookback)");
  });

  it("names the seed default lookback when nothing was requested", () => {
    expect(
      ovdvAppliedPeriodCaption({ source: "default", lookback: "1Y", lookback_source: "seed_default" }),
    ).toBe("1 year of history (seed default)");
  });

  it("names a user lookback and the end date it counts back from", () => {
    expect(
      ovdvAppliedPeriodCaption({
        source: "lookback",
        lookback: "1M",
        lookback_source: "user",
        end_date: "2026-09-30",
      }),
    ).toBe("1 month of history back from 2026-09-30");
  });

  it("does not claim a window when the backend reports none", () => {
    expect(ovdvAppliedPeriodCaption({ source: "lookback", lookback: null })).toBe(
      "History window not reported",
    );
  });
});
