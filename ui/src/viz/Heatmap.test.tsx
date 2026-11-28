import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
// Explicit extension: on Windows "./Heatmap" resolves to heatmap.ts (same name, case-insensitive FS).
import { Heatmap } from "./Heatmap.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** Give every element a fixed 400 × 200 box so canvas geometry and pointer maths work in jsdom. */
function mockBox(width = 400, height = 200): void {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect);
}

/** Cell centre for a 400 × 200 box with one row "2024" and two columns (see Heatmap geometry). */
const CELL_00 = { x: 124, y: 106 };
const CELL_01 = { x: 303, y: 106 };

describe("Heatmap empty states", () => {
  it("says why nothing is drawn when there are no rows", () => {
    render(<Heatmap rows={[]} cols={["Jan"]} values={[]} />);
    expect(screen.getByRole("status").textContent).toBe("No rows or columns to plot.");
  });

  it("says every cell is a gap when no value is finite", () => {
    render(<Heatmap rows={["2024"]} cols={["Jan", "Feb"]} values={[[null, Number.NaN]]} />);
    expect(screen.getByRole("status").textContent).toContain("Every cell is a gap");
  });

  it("lets emptyText replace the automatic reason", () => {
    render(<Heatmap rows={[]} cols={[]} values={[]} emptyText="Pick a fund first" />);
    expect(screen.getByRole("status").textContent).toBe("Pick a fund first");
  });
});

describe("Heatmap frame and controls", () => {
  it("renders the title in the frame and passes controls through", () => {
    render(
      <Heatmap
        title="Monthly returns"
        controls={<button type="button">Mode</button>}
        rows={["2024"]}
        cols={["Jan", "Feb"]}
        values={[[0.1, null]]}
        testId="heat"
      />,
    );
    expect(screen.getByText("Monthly returns", { selector: ".viz-frame__title" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Mode" })).toBeTruthy();
    expect(screen.getByTestId("heat").tagName).toBe("FIGURE");
  });

  it("offers CSV and PNG export only when exportName is set", () => {
    const { unmount } = render(<Heatmap rows={["2024"]} cols={["Jan"]} values={[[0.1]]} />);
    expect(screen.queryByRole("button", { name: "CSV" })).toBeNull();
    unmount();
    render(<Heatmap rows={["2024"]} cols={["Jan"]} values={[[0.1]]} exportName="returns" />);
    expect(screen.getByRole("button", { name: "CSV" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "PNG" })).toBeTruthy();
  });

  it("describes the grid size in the host's accessible name", () => {
    render(<Heatmap title="Returns" rows={["2024"]} cols={["Jan", "Feb"]} values={[[0.1, 0.2]]} />);
    expect(screen.getByRole("img", { name: "Returns: 1 rows by 2 columns, 2 values" })).toBeTruthy();
  });
});

describe("Heatmap colour legend", () => {
  it("labels the colour scale with its formatted min and max in the footer", () => {
    render(
      <Heatmap
        rows={["2024"]}
        cols={["Jan", "Feb"]}
        values={[[-0.1, 0.1]]}
        colorLegend
        valueFormat={{ multiplier: 100, suffix: "%", decimals: 1 }}
      />,
    );
    expect(screen.getByRole("img", { name: "Colour scale from -10.0% to 10.0%" })).toBeTruthy();
  });

  it("omits the colour scale when there is nothing to colour", () => {
    render(<Heatmap rows={[]} cols={[]} values={[]} colorLegend />);
    expect(screen.queryByRole("img", { name: /Colour scale/ })).toBeNull();
  });
});

describe("Heatmap screen-reader table", () => {
  it("mirrors every cell, showing gaps as an em dash", () => {
    render(<Heatmap rows={["2024"]} cols={["Jan", "Feb"]} values={[[0.1, null]]} />);
    const table = screen.getByRole("table");
    const cells = table.querySelectorAll("td");
    expect(cells[0].textContent).toBe("0.10");
    expect(cells[1].textContent).toBe("—");
    expect(table.querySelector("th[scope='row']")?.textContent).toBe("2024");
  });
});

describe("Heatmap interaction", () => {
  it("drops a keyboard focus that no longer exists after the data shrinks", () => {
    const { rerender } = render(
      <Heatmap rows={["2023", "2024"]} cols={["Jan", "Feb"]} values={[[0.1, 0.2], [0.3, 0.4]]} />,
    );
    const host = screen.getByRole("img", { name: /2 rows by 2 columns/ });
    fireEvent.keyDown(host, { key: "ArrowDown" });
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe("2024 · Jan: 0.30");
    rerender(<Heatmap rows={["2023"]} cols={["Jan", "Feb"]} values={[[0.1, 0.2]]} />);
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe("");
  });

  it("moves a keyboard focus with the arrows and reports it, then selects with Enter", () => {
    const onSelect = vi.fn();
    render(
      <Heatmap
        title="Returns"
        rows={["2024"]}
        cols={["Jan", "Feb"]}
        values={[[0.1, null]]}
        onSelectCell={onSelect}
      />,
    );
    const host = screen.getByRole("img", { name: /Returns: 1 rows/ });
    expect(host.getAttribute("tabindex")).toBe("0");
    fireEvent.keyDown(host, { key: "ArrowRight" });
    const live = document.querySelector('[aria-live="polite"]');
    expect(live?.textContent).toBe("2024 · Feb: —");
    fireEvent.keyDown(host, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith(0, 1);
  });

  it("selects the clicked cell", () => {
    mockBox();
    const onSelect = vi.fn();
    render(
      <Heatmap
        title="Returns"
        rows={["2024"]}
        cols={["Jan", "Feb"]}
        values={[[0.1, 0.2]]}
        onSelectCell={onSelect}
      />,
    );
    const host = screen.getByRole("img", { name: /Returns: 1 rows/ });
    fireEvent.click(host, { clientX: CELL_00.x, clientY: CELL_00.y });
    expect(onSelect).toHaveBeenCalledWith(0, 0);
  });

  it("shows a tooltip with the row, column and formatted value under the pointer", () => {
    mockBox();
    render(<Heatmap title="Returns" rows={["2024"]} cols={["Jan", "Feb"]} values={[[0.1, 0.2]]} />);
    const host = screen.getByRole("img", { name: /Returns: 1 rows/ });
    fireEvent(host, new MouseEvent("pointermove", { bubbles: true, clientX: CELL_01.x, clientY: CELL_01.y }));
    const tip = screen.getByRole("tooltip");
    expect(tip.textContent).toContain("2024");
    expect(tip.textContent).toContain("Feb");
    expect(tip.textContent).toContain("0.20");
  });

  it("removes the tooltip when the pointer leaves the grid", () => {
    mockBox();
    render(<Heatmap title="Returns" rows={["2024"]} cols={["Jan", "Feb"]} values={[[0.1, 0.2]]} />);
    const host = screen.getByRole("img", { name: /Returns: 1 rows/ });
    fireEvent(host, new MouseEvent("pointermove", { bubbles: true, clientX: CELL_01.x, clientY: CELL_01.y }));
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.pointerOut(host);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});
