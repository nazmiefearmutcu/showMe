import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
// Explicit extension: on case-insensitive file systems "./Treemap" resolves to treemap.ts first.
import { Treemap } from "./Treemap.tsx";
import type { TreemapNode } from "./treemap-layout";

const HOLDINGS: TreemapNode[] = [
  { id: "aapl", label: "AAPL", value: 4000, change: 0.012, group: "Tech", sublabel: "Apple" },
  { id: "msft", label: "MSFT", value: 3500, change: -0.004, group: "Tech" },
  { id: "xom", label: "XOM", value: 2500, change: 0.031, group: "Energy" },
  { id: "bad", label: "Broken", value: Number.NaN, change: 0.01 },
];

describe("Treemap", () => {
  it("renders the frame with title, subtitle and testId", () => {
    render(
      <Treemap
        nodes={HOLDINGS}
        title="Holdings map"
        subtitle="Sized by market value"
        testId="holdings-map"
      />,
    );
    const figure = screen.getByTestId("holdings-map");
    expect(figure.tagName).toBe("FIGURE");
    expect(screen.getByText("Holdings map")).toBeTruthy();
    expect(screen.getByText("Sized by market value")).toBeTruthy();
  });

  it("exposes the map as an image with a summary of the largest tile", () => {
    render(<Treemap nodes={HOLDINGS} />);
    const host = screen.getByRole("img", { name: /^Treemap of/ });
    const label = host.getAttribute("aria-label") ?? "";
    expect(label).toContain("Treemap of 3 items");
    expect(label).toContain("largest AAPL");
  });

  it("shows the colour scale with the configured domain and format", () => {
    render(<Treemap nodes={HOLDINGS} colorDomain={0.05} colorFormat={{ decimals: 1 }} />);
    expect(screen.getByLabelText("Colour scale from -5.0% to +5.0%")).toBeTruthy();
  });

  it("reports dropped nodes honestly in the footer", () => {
    render(<Treemap nodes={HOLDINGS} source="Broker" asOf="2026-11-29" />);
    expect(screen.getByText(/1 position without a positive size left out/)).toBeTruthy();
    expect(screen.getByText("Source: Broker")).toBeTruthy();
    expect(screen.getByText("As of 2026-11-29")).toBeTruthy();
  });

  it("renders an honest empty state when nothing can be sized", () => {
    render(<Treemap nodes={[{ id: "x", label: "X", value: 0 }]} />);
    expect(screen.queryByRole("img")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("No position has a positive size");
  });

  it("uses the caller's empty text and no-data text when there are no nodes", () => {
    const { unmount } = render(<Treemap nodes={[]} emptyText="Connect a broker to see holdings." />);
    expect(screen.getByRole("status").textContent).toBe("Connect a broker to see holdings.");
    unmount();
    render(<Treemap nodes={[]} />);
    expect(screen.getByRole("status").textContent).toBe("No positions to map yet.");
  });

  it("lists every tile as text and calls onSelect from the list", () => {
    const onSelect = vi.fn();
    render(<Treemap nodes={HOLDINGS} onSelect={onSelect} />);
    const button = screen.getByRole("button", { name: /XOM — 25\.0%, \+3\.10%/ });
    fireEvent.click(button);
    expect(onSelect).toHaveBeenCalledWith("xom");
  });

  it("does not offer export buttons without an exportName", () => {
    render(<Treemap nodes={HOLDINGS} />);
    expect(screen.queryByRole("button", { name: "CSV" })).toBeNull();
    expect(screen.queryByRole("button", { name: "PNG" })).toBeNull();
  });

  it("offers CSV and PNG export when an exportName is set", () => {
    render(<Treemap nodes={HOLDINGS} exportName="holdings" />);
    expect(screen.getByRole("button", { name: "CSV" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "PNG" })).toBeTruthy();
  });

  it("renders no tooltip until the pointer is over a tile", () => {
    render(<Treemap nodes={HOLDINGS} />);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});

describe("Treemap keyboard and scale", () => {
  it("makes the tile list reachable by keyboard and labels the colour scale as an image", () => {
    render(<Treemap nodes={HOLDINGS} />);
    const region = screen.getByRole("region", { name: "Tile list" });
    expect(region.getAttribute("tabindex")).toBe("0");
    expect(screen.getByRole("img", { name: "Colour scale from -3.00% to +3.00%" })).toBeTruthy();
  });

  it("lists tiles in size order, largest first", () => {
    render(<Treemap nodes={HOLDINGS} />);
    const items = within(screen.getByRole("list", { name: "Tiles" })).getAllByRole("listitem");
    expect(items[0]?.textContent).toContain("AAPL");
    expect(items[items.length - 1]?.textContent).toContain("XOM");
  });
});
