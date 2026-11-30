/**
 * Sparkline geometry: number-only series draw one continuous line, and a null
 * entry is a gap that breaks the line and its area instead of joining the points.
 */
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { Sparkline, sparklinePaths } from "./Sparkline";

function moveCount(path: string): number {
  return (path.match(/M/g) ?? []).length;
}

describe("sparklinePaths", () => {
  it("draws one segment for an unbroken series", () => {
    const { line, area } = sparklinePaths([1, 2, 3], 60, 20);
    expect(moveCount(line)).toBe(1);
    expect(moveCount(area)).toBe(1);
  });

  it("starts a new segment after a gap instead of joining across it", () => {
    const joined = sparklinePaths([1, 2, 3], 60, 20).line;
    const gapped = sparklinePaths([1, 2, null, 3, 4], 60, 20).line;
    expect(moveCount(gapped)).toBe(2);
    // The gap adds a break: the connected version would have a segment from point 2 to point 3.
    expect(moveCount(joined)).toBe(1);
  });

  it("never plots a gap as zero", () => {
    const { line } = sparklinePaths([10, null, 12], 60, 20);
    // Two single points: each segment has one point, so the line is two moves and no line segment.
    expect(moveCount(line)).toBe(2);
    expect(line.includes("L")).toBe(false);
  });

  it("reports the count and the first and last finite values in its summary", () => {
    const { summary } = sparklinePaths([5, null, 7.5], 60, 20);
    expect(summary).toBe("2 points, first 5.00, last 7.50");
  });

  it("is empty when every entry is a gap", () => {
    expect(sparklinePaths([null, null], 60, 20)).toEqual({
      line: "",
      area: "",
      summary: "",
    });
  });
});

describe("Sparkline", () => {
  it("renders an empty placeholder with no path when there is nothing to draw", () => {
    const { container } = render(<Sparkline values={[null]} width={40} height={10} />);
    expect(container.querySelector("svg")).toBeNull();
  });

  it("renders the gap-aware path inside an labelled image", () => {
    const { getByRole } = render(
      <Sparkline values={[1, 2, null, 3]} width={40} height={10} ariaLabel="Alpha trend" />,
    );
    const svg = getByRole("img", { name: "Alpha trend" });
    const paths = svg.querySelectorAll("path");
    expect(paths.length).toBe(2);
    expect(moveCount(paths[1].getAttribute("d") ?? "")).toBe(2);
  });
});
