import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { DepthChart } from "./DepthChart";
import * as exportModule from "./export";

vi.mock("./export", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./export")>();
  return {
    ...mod,
    downloadCsv: vi.fn(() => true),
    downloadCanvasPng: vi.fn(() => true),
  };
});

/**
 * Legend chips are buttons exposed as listitems, whose accessible name falls
 * back to the title; find them by their visible label instead.
 */
function chip(container: HTMLElement, label: string): HTMLElement {
  const button = within(container).getByText(label).closest("button");
  if (!button) throw new Error(`legend chip "${label}" not found`);
  return button;
}

const BIDS: [number, number][] = [
  [99.9, 1],
  [99.8, 2],
  [99.5, 3],
];
const ASKS: [number, number][] = [
  [100.1, 2],
  [100.2, 1],
  [100.6, 4],
];

describe("DepthChart", () => {
  beforeEach(() => {
    vi.mocked(exportModule.downloadCsv).mockClear();
    vi.mocked(exportModule.downloadCanvasPng).mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders the frame, a labelled image and the two legend series", () => {
    render(<DepthChart bids={BIDS} asks={ASKS} title="BTC depth" subtitle="Binance" testId="depth" />);
    expect(screen.getByTestId("depth").textContent).toContain("BTC depth");
    expect(screen.getByText("Binance")).toBeTruthy();
    const img = screen.getByRole("img", { name: /Order book depth\. Best bid 99\.90, best ask 100\.10/ });
    expect(img.className).toContain("viz-host");
    const legend = screen.getByRole("list", { name: "Series" });
    expect(chip(legend, "Bids").getAttribute("aria-pressed")).toBe("true");
    expect(chip(legend, "Asks").getAttribute("aria-pressed")).toBe("true");
  });

  it("shows the spread, imbalance and depth table in the footer", () => {
    render(<DepthChart bids={BIDS} asks={ASKS} />);
    // spread 0.2 on mid 100 = 20 bp
    expect(screen.getByText(/Spread 0\.20/).textContent).toContain("(20.00 bp)");
    expect(screen.getByText("±10bp")).toBeTruthy();
    expect(screen.getByText("±100bp")).toBeTruthy();
    expect(screen.getByText("Imb ±1%")).toBeTruthy();
  });

  it("switches the range and size mode with accessible radio controls", () => {
    render(<DepthChart bids={BIDS} asks={ASKS} rangePct={2} />);
    const range = screen.getByRole("radiogroup", { name: "Depth range" });
    expect(within(range).getByRole("radio", { name: "2%" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(range).getByRole("radio", { name: "All" }));
    expect(within(range).getByRole("radio", { name: "All" }).getAttribute("aria-checked")).toBe("true");
    expect(within(range).getByRole("radio", { name: "2%" }).getAttribute("aria-checked")).toBe("false");

    const mode = screen.getByRole("radiogroup", { name: "Size mode" });
    expect(within(mode).getByRole("radio", { name: "Base" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(mode).getByRole("radio", { name: "Quote" }));
    expect(within(mode).getByRole("radio", { name: "Quote" }).getAttribute("aria-checked")).toBe("true");
  });

  it("honours a sizeMode prop as the initial choice", () => {
    render(<DepthChart bids={BIDS} asks={ASKS} sizeMode="quote" />);
    const mode = screen.getByRole("radiogroup", { name: "Size mode" });
    expect(within(mode).getByRole("radio", { name: "Quote" }).getAttribute("aria-checked")).toBe("true");
  });

  it("shows an honest empty state when the book has no levels", () => {
    const { container } = render(<DepthChart bids={[]} asks={[]} />);
    expect(screen.getByRole("status").textContent).toBe("No order-book levels to draw yet.");
    expect(container.querySelector("canvas")).toBeNull();
  });

  it("keeps a custom numeric range instead of silently using auto", () => {
    render(<DepthChart bids={BIDS} asks={ASKS} rangePct={1.5} />);
    const range = screen.getByRole("radiogroup", { name: "Depth range" });
    expect(within(range).getByRole("radio", { name: "±1.5%" }).getAttribute("aria-checked")).toBe("true");
    expect(within(range).getByRole("radio", { name: "Auto" }).getAttribute("aria-checked")).toBe("false");
  });

  it("does not offer a custom segment for preset or auto ranges", () => {
    render(<DepthChart bids={BIDS} asks={ASKS} rangePct={5} />);
    const range = screen.getByRole("radiogroup", { name: "Depth range" });
    expect(within(range).getAllByRole("radio")).toHaveLength(6);
    expect(within(range).getByRole("radio", { name: "5%" }).getAttribute("aria-checked")).toBe("true");
  });

  it("does not draw a crossed book and says why", () => {
    const { container } = render(<DepthChart bids={[[100.2, 1]]} asks={[[100.1, 1]]} />);
    expect(screen.getByRole("status").textContent).toContain("crossed book");
    expect(container.querySelector("canvas")).toBeNull();
    expect(container.querySelector(".depth-foot__spread")?.textContent).toContain("Crossed book");
    expect(container.textContent).not.toContain("Spread -");
  });

  it("explains a one-sided book instead of inventing a mid", () => {
    render(<DepthChart bids={BIDS} asks={[]} />);
    expect(screen.getByRole("status").textContent).toContain("Needs both bids and asks");
  });

  it("explains an empty range and lets emptyText override the reason", () => {
    const far: [number, number][] = [[90, 1]];
    const farAsks: [number, number][] = [[110, 1]];
    const { unmount } = render(<DepthChart bids={far} asks={farAsks} rangePct={0.5} />);
    expect(screen.getByRole("status").textContent).toContain("No levels within ±0.5% of mid");
    unmount();
    render(<DepthChart bids={far} asks={farAsks} rangePct={0.5} emptyText="Feed paused" />);
    expect(screen.getByRole("status").textContent).toBe("Feed paused");
  });

  it("hides a series from the legend and reports when both are hidden", () => {
    render(<DepthChart bids={BIDS} asks={ASKS} />);
    const legend = screen.getByRole("list", { name: "Series" });
    fireEvent.click(chip(legend, "Bids"));
    expect(chip(legend, "Bids").getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(chip(legend, "Asks"));
    expect(screen.getByRole("status").textContent).toBe("Both series are hidden.");
  });

  it("offers CSV and PNG export only when exportName is set", () => {
    const { unmount } = render(<DepthChart bids={BIDS} asks={ASKS} />);
    expect(screen.queryByRole("button", { name: "CSV" })).toBeNull();
    unmount();

    render(<DepthChart bids={BIDS} asks={ASKS} exportName="BTC USDT" source="Exchange" asOf="2026-11-29" />);
    fireEvent.click(screen.getByRole("button", { name: "CSV" }));
    expect(exportModule.downloadCsv).toHaveBeenCalledTimes(1);
    const call = vi.mocked(exportModule.downloadCsv).mock.calls[0];
    expect(call[0]).toBe("depth-btc-usdt-auto");
    expect(call[1]).toEqual(["side", "price", "level_size", "cum_size", "cum_notional", "distance_bps"]);
    expect(call[2]).toHaveLength(6);
    expect(call[3]).toMatchObject({ source: "Exchange", asOf: "2026-11-29" });

    fireEvent.click(screen.getByRole("button", { name: "PNG" }));
    expect(exportModule.downloadCanvasPng).toHaveBeenCalledTimes(1);
  });
});
