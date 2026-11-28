import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import {
  Donut,
  OTHER_ID,
  aggregateOther,
  donutArcs,
  donutGeometry,
  hhi,
  hitArc,
  topShare,
  type DonutSlice,
} from "./Donut";

const SLICES: DonutSlice[] = [
  { id: "eq", label: "Equities", value: 60 },
  { id: "bd", label: "Bonds", value: 30 },
  { id: "cs", label: "Cash", value: 10 },
];

describe("Donut", () => {
  it("renders the frame, a legend with each slice and its share", () => {
    render(<Donut slices={SLICES} title="Allocation" testId="alloc" />);
    expect(screen.getByTestId("alloc").tagName).toBe("FIGURE");
    expect(screen.getByText("Allocation")).toBeTruthy();
    const legend = screen.getByRole("list", { name: "Allocation slices" });
    const rows = within(legend).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[0]?.textContent).toContain("Equities");
    expect(rows[0]?.textContent).toContain("60.0%");
    expect(rows[2]?.textContent).toContain("10.0%");
  });

  it("describes the ring for assistive technology with the largest slice", () => {
    render(<Donut slices={SLICES} />);
    const img = screen.getByRole("img");
    expect(img.getAttribute("aria-label")).toBe("Allocation donut of 3 slices; largest Equities at 60.0%");
  });

  it("reports concentration (HHI, effective N, top-3 share) in the footer", () => {
    render(<Donut slices={SLICES} />);
    // shares 0.6, 0.3, 0.1 -> HHI = 3600 + 900 + 100 = 4600; effective N = 2.2; top-3 = 100%
    expect(screen.getByText(/HHI 4,600 \(0–10,000\) · effective N 2\.2 · top-3 100\.0%/)).toBeTruthy();
  });

  it("folds slices past maxSlices into Other and says so", () => {
    const many: DonutSlice[] = [
      { id: "a", label: "A", value: 50 },
      { id: "b", label: "B", value: 20 },
      { id: "c", label: "C", value: 15 },
      { id: "d", label: "D", value: 10 },
      { id: "e", label: "E", value: 5 },
    ];
    render(<Donut slices={many} maxSlices={3} />);
    const legend = screen.getByRole("list", { name: "Allocation slices" });
    expect(within(legend).getAllByRole("listitem")).toHaveLength(3);
    expect(legend.textContent).toContain("Other");
    expect(screen.getByText(/3 smaller slices grouped as Other\./)).toBeTruthy();
    expect(OTHER_ID).toBe("__other__");
  });

  it("renders an honest empty state when no slice has a positive value", () => {
    render(<Donut slices={[{ id: "z", label: "Zero", value: 0 }]} />);
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("No slice has a positive value");
  });

  it("uses the caller's empty text when provided", () => {
    render(<Donut slices={[]} emptyText="No holdings yet." />);
    expect(screen.getByRole("status").textContent).toBe("No holdings yet.");
  });

  it("selects a slice from its legend button", () => {
    const onSelect = vi.fn();
    render(<Donut slices={SLICES} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("button", { name: /Bonds/ }));
    expect(onSelect).toHaveBeenCalledWith("bd");
  });

  it("notes slices that have no positive value and are left out", () => {
    render(<Donut slices={[...SLICES, { id: "bad", label: "Bad", value: Number.NaN }]} source="Custodian" />);
    expect(screen.getByText(/1 without a positive value left out\./)).toBeTruthy();
    expect(screen.getByText("Source: Custodian")).toBeTruthy();
  });

  it("offers export only when exportName is set", () => {
    const { unmount } = render(<Donut slices={SLICES} />);
    expect(screen.queryByRole("button", { name: "CSV" })).toBeNull();
    unmount();
    render(<Donut slices={SLICES} exportName="allocation" />);
    expect(screen.getByRole("button", { name: "CSV" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "PNG" })).toBeTruthy();
  });
});

describe("donut helpers", () => {
  it("donutArcs runs clockwise from 12 o'clock and closes the full circle", () => {
    const arcs = donutArcs(SLICES);
    expect(arcs).toHaveLength(3);
    expect(arcs[0]?.start).toBeCloseTo(-Math.PI / 2, 9);
    const last = arcs[arcs.length - 1];
    expect(last?.end).toBeCloseTo(-Math.PI / 2 + Math.PI * 2, 9);
    for (let i = 1; i < arcs.length; i++) expect(arcs[i]?.start).toBeCloseTo(arcs[i - 1]?.end ?? NaN, 9);
    expect(arcs[0]?.share).toBeCloseTo(0.6, 9);
    expect((arcs[0]?.end ?? 0) - (arcs[0]?.start ?? 0)).toBeCloseTo(Math.PI * 2 * 0.6, 9);
  });

  it("donutArcs keeps input order when sort is false and drops unsizeable slices", () => {
    const arcs = donutArcs(
      [
        { id: "small", label: "S", value: 1 },
        { id: "bad", label: "B", value: Number.POSITIVE_INFINITY },
        { id: "big", label: "L", value: 3 },
      ],
      false,
    );
    expect(arcs.map((a) => a.id)).toEqual(["small", "big"]);
    expect(arcs.reduce((acc, a) => acc + a.share, 0)).toBeCloseTo(1, 9);
  });

  it("donutArcs returns nothing when there is no positive total", () => {
    expect(donutArcs([])).toEqual([]);
    expect(donutArcs([{ id: "z", label: "Z", value: 0 }])).toEqual([]);
  });

  it("aggregateOther folds the tail into one slice that always comes last", () => {
    const slices: DonutSlice[] = [
      { id: "a", label: "A", value: 10 },
      { id: "b", label: "B", value: 10 },
      { id: "c", label: "C", value: 10 },
      { id: "d", label: "D", value: 10 },
    ];
    const kept = aggregateOther(slices, 3);
    expect(kept.map((s) => s.id)).toEqual(["a", "b", OTHER_ID]);
    expect(kept[2]?.value).toBe(20);
    // Other is not the largest here, and still sits last in the arcs.
    const big: DonutSlice[] = [
      { id: "x", label: "X", value: 1 },
      { id: "y", label: "Y", value: 1 },
      { id: "z", label: "Z", value: 98 },
    ];
    expect(aggregateOther(big, 2).map((s) => s.id)).toEqual(["z", OTHER_ID]);
    expect(aggregateOther(SLICES, 8)).toHaveLength(3);
  });

  it("hhi and topShare use the Herfindahl index and top-k share, skipping unsizeable weights", () => {
    expect(hhi([1])).toBeCloseTo(10000, 9);
    expect(hhi([1, 1, 1, 1])).toBeCloseTo(2500, 9);
    expect(hhi([0, Number.NaN, 2, 2])).toBeCloseTo(5000, 9);
    expect(hhi([])).toBeNull();
    expect(hhi([0, -1])).toBeNull();
    expect(topShare([5, 3, 1, 1], 2)).toBeCloseTo(0.8, 9);
    expect(topShare([5, 3, 1, 1])).toBeCloseTo(0.9, 9);
    expect(topShare([], 3)).toBeNull();
  });

  it("hitArc finds the slice under a point and ignores the hole and the outside", () => {
    const arcs = donutArcs(SLICES);
    const geo = donutGeometry({ width: 200, height: 200 });
    // 12 o'clock, just inside the outer edge: first slice (Equities, 60%).
    expect(hitArc(arcs, geo, geo.cx, geo.cy - (geo.inner + geo.R) / 2)).toBe(0);
    // 9 o'clock, same radius: Bonds (126 to 234 degrees, clockwise from 12 o'clock).
    expect(hitArc(arcs, geo, geo.cx - (geo.inner + geo.R) / 2, geo.cy)).toBe(1);
    // 6 o'clock falls inside Equities, which runs from 12 o'clock through 6 to about 126 degrees.
    expect(hitArc(arcs, geo, geo.cx, geo.cy + (geo.inner + geo.R) / 2)).toBe(0);
    expect(hitArc(arcs, geo, geo.cx, geo.cy)).toBe(-1);
    expect(hitArc(arcs, geo, geo.cx + geo.R + 50, geo.cy)).toBe(-1);
  });

  it("donutGeometry keeps the hole at 55% of the outer radius and never goes negative", () => {
    const geo = donutGeometry({ width: 200, height: 200 });
    expect(geo.inner / geo.R).toBeCloseTo(0.55, 9);
    expect(donutGeometry({ width: 4, height: 4 }).R).toBe(0);
  });

  it("puts Other last in the legend when slices are folded", () => {
    const many: DonutSlice[] = [
      { id: "a", label: "Alpha", value: 10 },
      { id: "b", label: "Beta", value: 10 },
      { id: "c", label: "Gamma", value: 10 },
      { id: "d", label: "Delta", value: 10 },
    ];
    render(<Donut slices={many} maxSlices={3} />);
    const rows = within(screen.getByRole("list", { name: "Allocation slices" })).getAllByRole("listitem");
    expect(rows[rows.length - 1]?.textContent).toContain("Other");
    // Alpha and Beta are 25% each; Gamma and Delta fold into Other at 50%.
    expect(rows[rows.length - 1]?.textContent).toContain("50.0%");
  });

  it("legend rows are keyboard reachable even without onSelect", () => {
    render(<Donut slices={SLICES} />);
    const rows = within(screen.getByRole("list", { name: "Allocation slices" })).getAllByRole("listitem");
    expect(rows[0]?.querySelector("[tabindex='0']")).not.toBeNull();
  });
});
