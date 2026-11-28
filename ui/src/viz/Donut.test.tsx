import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { Donut, OTHER_ID, type DonutSlice } from "./Donut";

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
