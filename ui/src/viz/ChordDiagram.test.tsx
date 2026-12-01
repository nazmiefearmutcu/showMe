import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as exportModule from "./export";
import { ChordDiagram } from "./ChordDiagram";

vi.mock("./export", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./export")>();
  return {
    ...actual,
    downloadCsv: vi.fn(() => true),
    downloadCanvasPng: vi.fn(() => true),
  };
});

const LABELS = ["USA", "CHN", "DEU"];
const MATRIX: (number | null)[][] = [
  [null, 120, 30],
  [80, null, 45],
  [10, 0, null],
];

beforeEach(() => {
  vi.mocked(exportModule.downloadCsv).mockClear();
  vi.mocked(exportModule.downloadCanvasPng).mockClear();
});

describe("ChordDiagram", () => {
  it("renders the frame title, subtitle and provenance footer", () => {
    render(
      <ChordDiagram
        labels={LABELS}
        matrix={MATRIX}
        title="Trade flows"
        subtitle="USD, bilateral"
        source="UN Comtrade"
        asOf="2025"
        testId="trade-chord"
      />,
    );
    expect(screen.getByTestId("trade-chord")).toBeTruthy();
    expect(screen.getByText("Trade flows")).toBeTruthy();
    expect(screen.getByText("USD, bilateral")).toBeTruthy();
    expect(screen.getByText("Source: UN Comtrade")).toBeTruthy();
    expect(screen.getByText("As of 2025")).toBeTruthy();
  });

  it("describes the diagram with country count and total flow", () => {
    render(<ChordDiagram labels={LABELS} matrix={MATRIX} />);
    const host = screen.getByRole("img");
    expect(host.getAttribute("aria-label")).toBe("Trade flow chord diagram: 3 countries, total flow 285");
    expect(host.getAttribute("tabindex")).toBe("0");
    expect(host.querySelector("canvas")).not.toBeNull();
  });

  it("says why there is nothing to draw when every flow is missing", () => {
    render(
      <ChordDiagram
        labels={LABELS}
        matrix={[
          [null, null, null],
          [null, null, null],
          [null, null, null],
        ]}
      />,
    );
    expect(screen.getByRole("status").textContent).toBe("No reported flows between these countries.");
  });

  it("says when every reported flow is zero", () => {
    render(
      <ChordDiagram
        labels={LABELS}
        matrix={[
          [0, 0, 0],
          [0, 0, 0],
          [0, 0, 0],
        ]}
      />,
    );
    expect(screen.getByRole("status").textContent).toBe("All reported flows are zero.");
  });

  it("says when there are no countries", () => {
    render(<ChordDiagram labels={[]} matrix={[]} />);
    expect(screen.getByRole("status").textContent).toBe("No countries to chart.");
  });

  it("uses emptyText in place of the default reason", () => {
    render(<ChordDiagram labels={[]} matrix={[]} emptyText="Comtrade returned no partners." />);
    expect(screen.getByRole("status").textContent).toBe("Comtrade returned no partners.");
  });

  it("accepts a focus country without changing the description", () => {
    render(<ChordDiagram labels={LABELS} matrix={MATRIX} focus={1} />);
    expect(screen.getByRole("img").getAttribute("aria-label")).toContain("3 countries");
  });

  it("offers no export buttons without exportName", () => {
    render(<ChordDiagram labels={LABELS} matrix={MATRIX} />);
    expect(screen.queryByRole("button", { name: "CSV" })).toBeNull();
  });

  it("exports the full matrix as CSV, keeping missing cells empty", () => {
    render(
      <ChordDiagram labels={LABELS} matrix={MATRIX} exportName="Trade USD" source="UN" asOf="2025" />,
    );
    fireEvent.click(screen.getByRole("button", { name: "CSV" }));
    const [filename, header, rows, provenance] = vi.mocked(exportModule.downloadCsv).mock.calls[0];
    expect(filename).toBe("trade-usd");
    expect(header).toEqual(["from/to", "USA", "CHN", "DEU"]);
    expect(rows).toEqual([
      ["USA", null, 120, 30],
      ["CHN", 80, null, 45],
      ["DEU", 10, 0, null],
    ]);
    expect(provenance).toEqual({ source: "UN", asOf: "2025", note: null });
  });

  it("exports the canvas as PNG under the export name", () => {
    render(<ChordDiagram labels={LABELS} matrix={MATRIX} exportName="Trade USD" />);
    fireEvent.click(screen.getByRole("button", { name: "PNG" }));
    expect(exportModule.downloadCanvasPng).toHaveBeenCalledWith(expect.anything(), "trade-usd");
  });

  it("does not select on Enter when no group is hovered", () => {
    const onSelect = vi.fn();
    render(<ChordDiagram labels={LABELS} matrix={MATRIX} onSelect={onSelect} />);
    fireEvent.keyDown(screen.getByRole("img"), { key: "Enter" });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("steps round the ring with the arrow keys, tooltip follows, and Enter selects the group", () => {
    const onSelect = vi.fn();
    render(<ChordDiagram labels={LABELS} matrix={MATRIX} onSelect={onSelect} />);
    const host = screen.getByRole("img");
    fireEvent.keyDown(host, { key: "ArrowRight" });
    expect(screen.getByRole("tooltip").textContent).toContain("USA");
    fireEvent.keyDown(host, { key: "ArrowRight" });
    expect(screen.getByRole("tooltip").textContent).toContain("CHN");
    fireEvent.keyDown(host, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith(1);
  });

  it("wraps backwards from nothing hovered to the last group", () => {
    const onSelect = vi.fn();
    render(<ChordDiagram labels={LABELS} matrix={MATRIX} onSelect={onSelect} />);
    const host = screen.getByRole("img");
    fireEvent.keyDown(host, { key: "ArrowUp" });
    expect(screen.getByRole("tooltip").textContent).toContain("DEU");
    fireEvent.keyDown(host, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith(2);
  });

  it("clears the tooltip on Escape", () => {
    render(<ChordDiagram labels={LABELS} matrix={MATRIX} />);
    const host = screen.getByRole("img");
    fireEvent.keyDown(host, { key: "ArrowRight" });
    expect(screen.queryByRole("tooltip")).not.toBeNull();
    fireEvent.keyDown(host, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});
