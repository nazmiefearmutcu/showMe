import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

// The donut's own folding is the viz kit's job; this test pins what PORT asks for:
// every sector on the book is drawn (no "Other" tail hiding sectors from the blotter).
const donutCalls: { maxSlices?: number; slices: { id: string }[] }[] = [];
vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    Treemap: () => <div data-testid="captured-treemap" />,
    Donut: (props: { maxSlices?: number; slices: { id: string }[] }) => {
      donutCalls.push({ maxSlices: props.maxSlices, slices: props.slices });
      return <div data-testid="captured-donut" />;
    },
  };
});

import { HoldingsPanel } from "./PORT.holdings-panel";

const sectors = [
  "Technology",
  "Energy",
  "Health",
  "Utilities",
  "Materials",
  "Financials",
  "Industrials",
  "Staples",
  "Telecom",
  "Real Estate",
];
const positions = sectors.map((sector, i) => ({
  symbol: `S${i}`,
  quantity: 1,
  market_value: 100 + i,
  unrealized_pnl: 0,
  day_change_pct: 0,
  sector,
}));

afterEach(() => {
  cleanup();
  donutCalls.length = 0;
});

describe("PORT sector donut", () => {
  it("draws every sector instead of the top seven plus Other", () => {
    render(
      <HoldingsPanel
        positions={positions}
        selectedSymbol={null}
        selectedSector={null}
        onSelectSymbol={() => {}}
        onSelectSector={() => {}}
        asOf="now"
      />,
    );
    fireEvent.click(screen.getByText("Sectors"));
    const last = donutCalls[donutCalls.length - 1];
    expect(last.slices).toHaveLength(sectors.length);
    expect(last.maxSlices).toBeGreaterThanOrEqual(sectors.length);
  });

  it("shows concentration badges for the holdings", () => {
    render(
      <HoldingsPanel
        positions={positions.slice(0, 2)}
        selectedSymbol={null}
        selectedSector={null}
        onSelectSymbol={() => {}}
        onSelectSector={() => {}}
        asOf="now"
      />,
    );
    const group = screen.getByLabelText("Concentration");
    expect(group.textContent).toContain("HHI");
    expect(group.textContent).toContain("Effective N");
    expect(group.textContent).toContain("Top-3");
  });
});
