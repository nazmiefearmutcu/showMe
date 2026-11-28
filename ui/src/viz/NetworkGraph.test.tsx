import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as exportModule from "./export";
import { NetworkGraph, type NetworkEdge, type NetworkNode } from "./NetworkGraph";

vi.mock("./export", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./export")>();
  return {
    ...actual,
    downloadCsv: vi.fn(() => true),
    downloadCanvasPng: vi.fn(() => true),
  };
});

const NODES: NetworkNode[] = [
  { id: "AAPL", label: "Apple", type: "company", weight: 9, sublabel: "Issuer" },
  { id: "VANG", label: "Vanguard", type: "holder", weight: 6 },
  { id: "BLK", label: "BlackRock", type: "holder", weight: 4 },
  { id: "TIM", label: "Tim Cook", type: "officer" },
];

const EDGES: NetworkEdge[] = [
  { source: "VANG", target: "AAPL", weight: 8, label: "7.4%", type: "holds" },
  { source: "BLK", target: "AAPL", weight: 4, type: "holds" },
  { source: "TIM", target: "AAPL", type: "officer" },
  { source: "AAPL", target: "GHOST", weight: 1 },
];

beforeEach(() => {
  vi.mocked(exportModule.downloadCsv).mockClear();
  vi.mocked(exportModule.downloadCanvasPng).mockClear();
});

describe("NetworkGraph", () => {
  it("renders the frame title, subtitle and provenance footer", () => {
    render(
      <NetworkGraph
        nodes={NODES}
        edges={EDGES}
        title="Holders of AAPL"
        subtitle="Top 13F filers"
        source="13F filings"
        asOf="2026-09-30"
        testId="holders-map"
      />,
    );
    expect(screen.getByTestId("holders-map")).toBeTruthy();
    expect(screen.getByText("Holders of AAPL")).toBeTruthy();
    expect(screen.getByText("Top 13F filers")).toBeTruthy();
    expect(screen.getByText("Source: 13F filings")).toBeTruthy();
    expect(screen.getByText("As of 2026-09-30")).toBeTruthy();
  });

  it("describes the map to assistive tech and makes the host focusable", () => {
    render(<NetworkGraph nodes={NODES} edges={EDGES} />);
    const host = screen.getByRole("img", { name: "Relationship map: 4 nodes, 3 links" });
    expect(host.getAttribute("tabindex")).toBe("0");
    expect(host.querySelector("canvas")).not.toBeNull();
  });

  it("lists node types in the legend with their counts", () => {
    render(<NetworkGraph nodes={NODES} edges={EDGES} />);
    const legend = screen.getByRole("list", { name: "Series" });
    const items = legend.querySelectorAll("[role='listitem']");
    expect(items).toHaveLength(3);
    expect(screen.getByText("holder")).toBeTruthy();
    const holderItem = Array.from(items).find((el) => el.textContent?.includes("holder"));
    expect(holderItem?.textContent).toContain("2");
  });

  it("honours typeColors for legend swatches", () => {
    const { container } = render(
      <NetworkGraph nodes={NODES} edges={EDGES} typeColors={{ holder: "#123456" }} />,
    );
    const swatches = Array.from(container.querySelectorAll<HTMLElement>(".viz-legend__swatch"));
    const colours = swatches.map((s) => s.getAttribute("style") ?? "");
    expect(colours.some((c) => /#123456|rgb\(18, 52, 86\)/.test(c))).toBe(true);
  });

  it("shows the empty state with a specific reason when there are no nodes", () => {
    render(<NetworkGraph nodes={[]} edges={[]} />);
    expect(screen.getByRole("status").textContent).toBe("No nodes to map: the relationship data is empty.");
    expect(screen.queryByRole("img")?.querySelector("canvas")).toBeFalsy();
  });

  it("uses emptyText in place of the default reason", () => {
    render(<NetworkGraph nodes={[]} edges={[]} emptyText="No 13F holders disclosed for this issuer." />);
    expect(screen.getByRole("status").textContent).toBe("No 13F holders disclosed for this issuer.");
  });

  it("offers no export buttons without exportName", () => {
    render(<NetworkGraph nodes={NODES} edges={EDGES} />);
    expect(screen.queryByRole("button", { name: "CSV" })).toBeNull();
    expect(screen.queryByRole("button", { name: "PNG" })).toBeNull();
  });

  it("exports the plotted edge list as CSV with provenance", () => {
    render(
      <NetworkGraph
        nodes={NODES}
        edges={EDGES}
        exportName="Holders AAPL"
        source="13F"
        asOf="2026-09-30"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "CSV" }));
    expect(exportModule.downloadCsv).toHaveBeenCalledTimes(1);
    const [filename, header, rows, provenance] = vi.mocked(exportModule.downloadCsv).mock.calls[0];
    expect(filename).toBe("holders-aapl");
    expect(header).toEqual(["source", "target", "type", "weight", "label"]);
    // The edge to GHOST is not plotted, so only three rows are exported.
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual(["VANG", "AAPL", "holds", 8, "7.4%"]);
    expect(provenance).toEqual({ source: "13F", asOf: "2026-09-30", note: null });
  });

  it("exports the canvas as PNG under the export name", () => {
    render(<NetworkGraph nodes={NODES} edges={EDGES} exportName="Holders AAPL" />);
    fireEvent.click(screen.getByRole("button", { name: "PNG" }));
    expect(exportModule.downloadCanvasPng).toHaveBeenCalledWith(expect.anything(), "holders-aapl");
  });

  it("does not select on Enter when no node is hovered", () => {
    const onSelect = vi.fn();
    render(<NetworkGraph nodes={NODES} edges={EDGES} onSelect={onSelect} />);
    fireEvent.keyDown(screen.getByRole("img"), { key: "Enter" });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("walks nodes heaviest first with the arrow keys, hovering the one reached", () => {
    render(<NetworkGraph nodes={NODES} edges={EDGES} />);
    const host = screen.getByRole("img");
    fireEvent.keyDown(host, { key: "ArrowRight" });
    expect(screen.getByRole("tooltip").textContent).toContain("Apple");
    fireEvent.keyDown(host, { key: "ArrowDown" });
    expect(screen.getByRole("tooltip").textContent).toContain("Vanguard");
    fireEvent.keyDown(host, { key: "ArrowLeft" });
    expect(screen.getByRole("tooltip").textContent).toContain("Apple");
  });

  it("wraps the arrow walk and selects the reached node with Enter", () => {
    const onSelect = vi.fn();
    render(<NetworkGraph nodes={NODES} edges={EDGES} onSelect={onSelect} />);
    const host = screen.getByRole("img");
    // From nothing hovered, Left starts at the lightest node (TIM has no weight).
    fireEvent.keyDown(host, { key: "ArrowLeft" });
    expect(screen.getByRole("tooltip").textContent).toContain("Tim Cook");
    fireEvent.keyDown(host, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith("TIM");
  });

  it("clears the hover tooltip on Escape", () => {
    render(<NetworkGraph nodes={NODES} edges={EDGES} />);
    const host = screen.getByRole("img");
    fireEvent.keyDown(host, { key: "ArrowRight" });
    expect(screen.queryByRole("tooltip")).not.toBeNull();
    fireEvent.keyDown(host, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("drops a hover left over from the previous layout when the data changes", () => {
    const { rerender } = render(<NetworkGraph nodes={NODES} edges={EDGES} />);
    fireEvent.keyDown(screen.getByRole("img"), { key: "ArrowRight" });
    expect(screen.getByRole("tooltip").textContent).toContain("Apple");
    rerender(
      <NetworkGraph nodes={[...NODES, { id: "NEW", label: "New holder", type: "holder" }]} edges={EDGES} />,
    );
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});
