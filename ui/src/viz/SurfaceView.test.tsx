import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SurfaceView } from "./SurfaceView";
import type { SurfaceData } from "./surface-math";

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const originalGetContext = HTMLCanvasElement.prototype.getContext;

beforeEach(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
});

afterEach(() => {
  cleanup();
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});

const GRID: SurfaceData = {
  x: [90, 100, 110],
  y: [30, 60],
  z: [
    [0.21, 0.2, null],
    [0.25, 0.23, 0.27],
  ],
  xLabel: "Strike",
  yLabel: "Expiry",
  zLabel: "Implied vol",
  yTickLabels: ["1M", "2M"],
  zFormat: { multiplier: 100, suffix: "%", decimals: 1 },
};

function switchOf(): HTMLElement {
  return screen.getByRole("radiogroup", { name: "Surface view" });
}

describe("SurfaceView switch", () => {
  it("offers 3D, Heat, Lines and Table and opens on 3D", () => {
    render(<SurfaceView data={GRID} title="Vol surface" />);
    const sw = within(switchOf());
    expect(sw.getAllByRole("radio").map((r) => r.textContent)).toEqual(["3D", "Heat", "Lines", "Table"]);
    expect(sw.getByRole("radio", { name: "3D" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText("Vol surface")).toBeInTheDocument();
  });

  it("limits the views to those asked for and honours a valid default", () => {
    render(<SurfaceView data={GRID} views={["heat", "table"]} defaultView="table" />);
    const sw = within(switchOf());
    expect(sw.getAllByRole("radio").map((r) => r.textContent)).toEqual(["Heat", "Table"]);
    expect(sw.getByRole("radio", { name: "Table" })).toHaveAttribute("aria-checked", "true");
  });

  it("falls back to the first offered view when the default is not offered", () => {
    render(<SurfaceView data={GRID} views={["lines", "table"]} defaultView="3d" />);
    expect(within(switchOf()).getByRole("radio", { name: "Lines" })).toHaveAttribute("aria-checked", "true");
  });

  it("switches between views", () => {
    render(<SurfaceView data={GRID} />);
    fireEvent.click(within(switchOf()).getByRole("radio", { name: "Table" }));
    expect(screen.getByRole("table")).toBeInTheDocument();
    fireEvent.click(within(switchOf()).getByRole("radio", { name: "Heat" }));
    expect(screen.getByRole("img", { name: /Heat grid of Implied vol/ })).toBeInTheDocument();
  });
});

describe("SurfaceView table", () => {
  it("lists formatted values with sticky headers and a dash for each gap", () => {
    render(<SurfaceView data={GRID} defaultView="table" />);
    const table = screen.getByRole("table");
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((h) => h.textContent),
    ).toEqual(["Expiry \\ Strike", "90", "100", "110"]);
    expect(within(table).getByRole("rowheader", { name: "1M" })).toBeInTheDocument();
    expect(within(table).getByText("21.0%")).toBeInTheDocument();
    const gap = within(table).getByRole("cell", { name: "no value" });
    expect(gap).toHaveTextContent("—");
    expect(gap).toHaveClass("is-gap");
  });

  it("uses tick labels for the column headers when they are given", () => {
    render(<SurfaceView data={{ ...GRID, xTickLabels: ["ATM-10", "ATM", "ATM+10"] }} defaultView="table" />);
    expect(screen.getByRole("columnheader", { name: "ATM" })).toBeInTheDocument();
  });
});

describe("SurfaceView lines", () => {
  it("draws one series per row by default and lists them in a legend", () => {
    render(<SurfaceView data={GRID} defaultView="lines" />);
    const legend = screen.getByRole("list", { name: "Series" });
    const items = within(legend).getAllByRole("listitem");
    expect(items.map((i) => i.textContent)).toEqual(["1M", "2M"]);
    expect(screen.getByRole("radio", { name: "By row" })).toHaveAttribute("aria-checked", "true");
  });

  it("switches to one series per column and hides a series from the legend", () => {
    render(<SurfaceView data={GRID} defaultView="lines" />);
    fireEvent.click(screen.getByRole("radio", { name: "By column" }));
    const legend = screen.getByRole("list", { name: "Series" });
    expect(within(legend).getAllByRole("listitem")).toHaveLength(3);
    const first = within(legend).getAllByRole("listitem")[0];
    fireEvent.click(first);
    expect(first).toHaveAttribute("aria-pressed", "false");
    expect(first).toHaveClass("is-hidden");
  });
});

describe("SurfaceView heat", () => {
  it("names the grid for assistive tech and shows the z range on the colour bar", () => {
    render(<SurfaceView data={GRID} defaultView="heat" />);
    expect(
      screen.getByRole("img", { name: /Heat grid of Implied vol by Expiry and Strike, 3 by 2/ }),
    ).toBeInTheDocument();
    expect(screen.getByText("27.0%")).toBeInTheDocument();
    expect(screen.getByText("20.0%")).toBeInTheDocument();
  });
});

describe("SurfaceView empty and export", () => {
  const EMPTY: SurfaceData = {
    ...GRID,
    z: [
      [null, null, null],
      [null, null, null],
    ],
  };

  it("explains why each view has nothing to draw", () => {
    render(<SurfaceView data={EMPTY} defaultView="lines" />);
    expect(screen.getByRole("status")).toHaveTextContent(/No finite values/);
  });

  it("uses the caller's emptyText in the table view", () => {
    render(<SurfaceView data={EMPTY} defaultView="table" emptyText="No quotes for this expiry" />);
    expect(screen.getByRole("status")).toHaveTextContent("No quotes for this expiry");
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("offers CSV only when an export name is given and data can be drawn", () => {
    const { unmount } = render(<SurfaceView data={GRID} defaultView="table" exportName="SPX vol" />);
    expect(screen.getByRole("button", { name: "CSV" })).toBeInTheDocument();
    unmount();
    render(<SurfaceView data={EMPTY} defaultView="table" exportName="SPX vol" />);
    expect(screen.queryByRole("button", { name: "CSV" })).toBeNull();
  });
});

describe("SurfaceView partly filled grids", () => {
  it("lists the values of a grid with no complete cell in the table", () => {
    render(
      <SurfaceView
        data={{
          ...GRID,
          z: [
            [0.21, 0.2, null],
            [null, null, null],
          ],
        }}
        defaultView="table"
      />,
    );
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("21.0%")).toBeInTheDocument();
  });

  it("treats a single-row grid as a curve: 3D and heat stay listed but disabled, lines opens", () => {
    render(
      <SurfaceView
        data={{ ...GRID, y: [30], z: [[0.21, 0.2, null]], yTickLabels: ["1M"] }}
        defaultView="heat"
      />,
    );
    const views = screen.getByRole("radiogroup", { name: "Surface view" });
    const heat = within(views).getByRole("radio", { name: "Heat" });
    expect(heat).toBeDisabled();
    expect(heat).toHaveAttribute("title", expect.stringMatching(/single curve/));
    expect(within(views).getByRole("radio", { name: "3D" })).toBeDisabled();
    expect(within(views).getByRole("radio", { name: "Lines" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByRole("status")).toBeNull();
  });
});

describe("SurfaceView hover after a data change", () => {
  it("forgets a hovered point when the series under the pointer disappear", () => {
    const { rerender } = render(<SurfaceView data={GRID} defaultView="lines" />);
    const host = screen.getByRole("img", { name: /Lines of/ });
    /* With no measured box the plot is 10 px square; (8, 11) sits on the second row's first point. */
    fireEvent(host, new MouseEvent("pointermove", { bubbles: true, clientX: 8, clientY: 11 }));
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    rerender(
      <SurfaceView
        data={{ ...GRID, y: [30], z: [[0.21, 0.2, null]], yTickLabels: ["1M"] }}
        defaultView="lines"
      />,
    );
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});

describe("SurfaceView capability fallback", () => {
  it("keeps an unsupported view in the switch, disabled, with the reason as its title", () => {
    render(
      <SurfaceView
        data={GRID}
        views={["3d", "lines", "table"]}
        unsupported={{ "3d": "Needs the full 3D grid." }}
        defaultView="3d"
      />,
    );
    const views = within(switchOf());
    expect(views.getAllByRole("radio").map((r) => r.textContent)).toEqual(["3D", "Lines", "Table"]);
    expect(views.getByRole("radio", { name: "3D" })).toBeDisabled();
    expect(views.getByRole("radio", { name: "3D" })).toHaveAttribute("title", "Needs the full 3D grid.");
    /* The default is disabled, so the first enabled view opens instead. */
    expect(views.getByRole("radio", { name: "Lines" })).toHaveAttribute("aria-checked", "true");
  });

  it("states that no view can draw when every offered view is unsupported", () => {
    render(
      <SurfaceView data={GRID} views={["heat", "3d"]} unsupported={{ heat: "No heat here.", "3d": "No 3D here." }} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("No heat here.");
    expect(screen.getByRole("status")).toHaveTextContent("No 3D here.");
  });
});

describe("SurfaceView shared selection", () => {
  it("picks a table cell, shows it in the note, and clears it when picked again", () => {
    render(<SurfaceView data={GRID} defaultView="table" exportName="vol" source="Test" />);
    const cell = screen.getByRole("cell", { name: /^21\.0%/ });
    fireEvent.click(cell);
    expect(cell).toHaveAttribute("aria-current", "true");
    expect(screen.getByText(/Selected: Expiry 1M, Strike/)).toBeInTheDocument();
    fireEvent.click(cell);
    expect(cell).not.toHaveAttribute("aria-current");
    expect(screen.queryByText(/Selected:/)).toBeNull();
  });

  it("keeps the picked cell when the view changes", () => {
    render(<SurfaceView data={GRID} views={["table", "lines"]} defaultView="table" />);
    fireEvent.click(screen.getByRole("cell", { name: /^21\.0%/ }));
    fireEvent.click(within(switchOf()).getByRole("radio", { name: "Lines" }));
    expect(screen.getByText(/Selected: Expiry 1M, Strike/)).toBeInTheDocument();
  });

  it("the table cell selection and the readout use the same grid value", () => {
    render(<SurfaceView data={GRID} views={["table"]} defaultView="table" />);
    fireEvent.click(screen.getByRole("cell", { name: "no value" }));
    expect(screen.getByText(/Selected: Expiry 1M, Strike 110 = —/)).toBeInTheDocument();
  });
});

