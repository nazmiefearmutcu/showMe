/**
 * CRVF spread-vs-reference track: each curve minus the reference (today) per
 * tenor, in bp. A missing leg is a gap, never zero.
 */
import { describe, expect, it } from "vitest";
import { spreadTrack } from "./CRVF";

const curves = [
  {
    id: "today",
    label: "Today",
    points: [
      { tenor: "2Y", tenor_years: 2, yield: 4.0 },
      { tenor: "10Y", tenor_years: 10, yield: 4.5 },
    ],
  },
  {
    id: "m1",
    label: "1M ago",
    points: [
      { tenor: "2Y", tenor_years: 2, yield: 4.1 },
      { tenor: "10Y", tenor_years: 10, yield: null },
    ],
  },
];

describe("spreadTrack", () => {
  it("draws each non-reference curve minus the reference in bp, with gaps kept", () => {
    const track = spreadTrack(curves);
    expect(track?.yTickLabels).toEqual(["1M ago"]);
    expect(track?.xTickLabels).toEqual(["2Y", "10Y"]);
    expect(track?.z[0][0]).toBeCloseTo(10, 6);
    expect(track?.z[0][1]).toBeNull();
  });

  it("returns null when there is no reference pair", () => {
    expect(spreadTrack([curves[0]])).toBeNull();
  });
});

describe("reference for the vs-today tracks", () => {
  it("is never a curve that is not today: no today curve means no spread track", () => {
    const withoutToday = [
      { id: "us-latest", label: "United States latest", points: curves[0].points },
      { id: "ea-latest", label: "Euro area AAA (ECB) latest", points: curves[1].points },
    ];
    expect(spreadTrack(withoutToday)).toBeNull();
  });
});
