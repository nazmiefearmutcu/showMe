import { describe, expect, it } from "vitest";
import {
  breadth,
  formatNetBreadth,
  netBreadthPct,
  usVenueRow,
  type SessionRow,
} from "./widget-math";

describe("netBreadthPct", () => {
  it("is (advancers − decliners) over the priced members, from −100 to +100", () => {
    const b = breadth([
      { symbol: "A", changePct: 1 },
      { symbol: "B", changePct: 2 },
      { symbol: "C", changePct: -1 },
      { symbol: "D", changePct: 0 },
    ]);
    // 2 up, 1 down, 4 priced: (2 − 1) / 4 = 25.
    expect(netBreadthPct(b)).toBeCloseTo(25, 10);
  });

  it("reaches +100 when every priced name rose and −100 when every name fell", () => {
    expect(netBreadthPct(breadth([{ symbol: "A", changePct: 3 }]))).toBe(100);
    expect(netBreadthPct(breadth([{ symbol: "A", changePct: -3 }]))).toBe(-100);
  });

  it("is a gap, never zero, when nothing is priced", () => {
    expect(netBreadthPct(breadth([{ symbol: "A", changePct: null }]))).toBeNull();
    expect(netBreadthPct(breadth([]))).toBeNull();
  });

  it("ignores unpriced members in the denominator", () => {
    const b = breadth([
      { symbol: "A", changePct: 1 },
      { symbol: "B", changePct: null },
      { symbol: "C", changePct: null },
    ]);
    expect(netBreadthPct(b)).toBe(100);
  });
});

describe("formatNetBreadth", () => {
  it("prints a signed whole number and a dash for a gap", () => {
    expect(formatNetBreadth(33.3)).toBe("+33");
    expect(formatNetBreadth(-4)).toBe("−4");
    expect(formatNetBreadth(0.2)).toBe("0");
    expect(formatNetBreadth(null)).toBe("—");
    expect(formatNetBreadth(Number.NaN)).toBe("—");
  });
});

describe("usVenueRow", () => {
  const calendarOpen: SessionRow = {
    mic: "XNYS",
    label: "NYSE",
    state: "open",
    nextChangeUtc: "2026-12-01T21:00:00Z",
    nextChangeKind: "closes",
  };

  it("takes OPEN, PRE and CLOSED from the local clock and the next change from the calendar", () => {
    expect(usVenueRow("XNYS", "NYSE", "open", calendarOpen)).toMatchObject({
      state: "open",
      nextChangeUtc: "2026-12-01T21:00:00Z",
      nextChangeKind: "closes",
    });
    expect(usVenueRow("XNYS", "NYSE", "pre-open", calendarOpen).state).toBe("pre-open");
    expect(usVenueRow("XNAS", "Nasdaq", "closed", calendarOpen).state).toBe("closed");
  });

  it("keeps the local state and leaves the next change a gap when the calendar row is missing", () => {
    const row = usVenueRow("XNAS", "Nasdaq", "open", undefined);
    expect(row.state).toBe("open");
    expect(row.nextChangeUtc).toBeNull();
    expect(row.nextChangeKind).toBeNull();
  });

  it("reports an unknown calendar state instead of a confident open", () => {
    expect(usVenueRow("XNYS", "NYSE", "unknown", calendarOpen).state).toBe("unknown");
  });
});
