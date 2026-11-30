import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SparseGridBadge } from "./SparseGridBadge";

describe("SparseGridBadge", () => {
  it("renders as a status message with the warning label and the full sentence", () => {
    const text =
      "Sparse grid: 2 of 8 cells (25%) have no value. The 3D shape is drawn only between quoted points and is not extrapolated.";
    render(<SparseGridBadge text={text} />);
    const badge = screen.getByRole("status");
    expect(badge.getAttribute("data-testid")).toBe("sparse-grid-badge");
    expect(badge.textContent).toContain("Sparse grid");
    expect(badge.textContent).toContain("2 of 8 cells (25%)");
    expect(badge.textContent).toContain("not extrapolated");
  });
});
