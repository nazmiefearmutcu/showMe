import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

// The viz kit draws on canvas, which jsdom does not provide. The stubs keep the
// props contract (nodes, slices, onSelect) so the panel wiring is still tested.
vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    Treemap: (props: {
      nodes: { id: string; change?: number | null }[];
      onSelect?: (id: string) => void;
    }) =>
      createElement(
        "div",
        { "data-testid": "stub-treemap" },
        props.nodes.map((n) =>
          createElement(
            "button",
            {
              key: n.id,
              type: "button",
              onClick: () => props.onSelect?.(n.id),
              "data-change": String(n.change ?? "none"),
            },
            n.id,
          ),
        ),
      ),
    // The real donut folds the long tail into one "Other" slice (id "__other__");
    // the stub mirrors that slice so the panel's click guard is exercised.
    Donut: (props: { slices: { id: string }[]; onSelect?: (id: string) => void }) =>
      createElement(
        "div",
        { "data-testid": "stub-donut" },
        props.slices.map((s) =>
          createElement(
            "button",
            { key: s.id, type: "button", onClick: () => props.onSelect?.(s.id) },
            s.id,
          ),
        ),
        createElement(
          "button",
          { key: "__other__", type: "button", onClick: () => props.onSelect?.("__other__") },
          "Other",
        ),
      ),
  };
});

import { HoldingsPanel } from "./PORT.holdings-panel";

const positions = [
  {
    symbol: "AAPL",
    quantity: 10,
    avg_cost: 100,
    market_value: 1500,
    unrealized_pnl: 500,
    day_change_pct: 2,
    sector: "Technology",
  },
  {
    symbol: "XOM",
    quantity: 20,
    avg_cost: 50,
    market_value: 1000,
    unrealized_pnl: -200,
    day_change_pct: -1.5,
    sector: "Energy",
  },
];

function renderPanel(overrides: Partial<Parameters<typeof HoldingsPanel>[0]> = {}) {
  const props = {
    positions,
    selectedSymbol: null,
    selectedSector: null,
    onSelectSymbol: vi.fn(),
    onSelectSector: vi.fn(),
    asOf: "2026-11-29 10:00",
    ...overrides,
  };
  render(<HoldingsPanel {...props} />);
  return props;
}

afterEach(() => cleanup());

describe("HoldingsPanel", () => {
  it("draws the map by default and reports a tile click as a symbol selection", () => {
    const props = renderPanel();
    const tile = screen.getByRole("button", { name: "AAPL" });
    expect(tile.getAttribute("data-change")).toBe("0.02");
    fireEvent.click(tile);
    expect(props.onSelectSymbol).toHaveBeenCalledWith("AAPL");
  });

  it("switches colour mode and drops colour in weight mode", () => {
    renderPanel();
    fireEvent.click(screen.getByRole("radio", { name: "Weight" }));
    expect(screen.getByRole("button", { name: "AAPL" }).getAttribute("data-change")).toBe(
      "none",
    );
    fireEvent.click(screen.getByRole("radio", { name: "P&L" }));
    expect(screen.getByRole("button", { name: "AAPL" }).getAttribute("data-change")).toBe(
      "0.5",
    );
  });

  it("shows the sector donut and forwards a slice click as a sector filter", () => {
    const props = renderPanel();
    fireEvent.click(screen.getByRole("radio", { name: "Sectors" }));
    fireEvent.click(screen.getByRole("button", { name: "Energy" }));
    expect(props.onSelectSector).toHaveBeenCalledWith("Energy");
  });

  it("does not turn the folded Other slice into a sector filter", () => {
    const props = renderPanel();
    fireEvent.click(screen.getByRole("radio", { name: "Sectors" }));
    fireEvent.click(screen.getByRole("button", { name: "Other" }));
    expect(props.onSelectSector).not.toHaveBeenCalled();
  });

  it("shows n/a for performer slots that have no figure", () => {
    renderPanel({ positions: [{ symbol: "Z", market_value: 10 }] });
    const cards = screen.getAllByText("n/a");
    expect(cards.length).toBe(4);
  });

  it("shows the best day performer when the figure exists", () => {
    renderPanel();
    const card = screen.getByTestId("port-performer-best-day");
    expect(card.textContent).toContain("AAPL");
    expect(card.textContent).toContain("+2.00%");
  });
});
