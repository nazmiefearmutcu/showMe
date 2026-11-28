import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { TradeTape } from "./TradeTape";
import type { TapeTrade } from "./depth";

const T0 = new Date(2026, 10, 29, 14, 5, 7, 45).getTime();

const TRADES: TapeTrade[] = [
  { t: T0, price: 100, size: 1, side: "buy", id: "a" },
  { t: T0 + 1_000, price: 101, size: 1, side: "buy", id: "b" },
  { t: T0 + 2_000, price: 100.5, size: 1, side: null, id: "c" },
  { t: T0 + 3_000, price: 100.5, size: 30, side: "sell", id: "d" },
];

describe("TradeTape", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders a table with a sticky header, newest print first and local times", () => {
    render(<TradeTape trades={TRADES} title="BTC tape" testId="tape" />);
    const table = screen.getByRole("table", { name: "BTC tape" });
    const rows = within(table).getAllByRole("row");
    // header row plus four trades
    expect(rows).toHaveLength(5);
    expect(rows[1].textContent).toContain("14:05:10.045");
    expect(rows[4].textContent).toContain("14:05:07.045");
    expect(within(table).getByRole("columnheader", { name: "Notional" })).toBeTruthy();
    expect(screen.getByTestId("tape").textContent).toContain("BTC tape");
  });

  it("shows up and down arrows against the previous print", () => {
    render(<TradeTape trades={TRADES} />);
    const table = screen.getByRole("table");
    const bodyRows = within(table).getAllByRole("row").slice(1);
    // newest first: 100.5 sell (flat vs prev 100.5), 100.5 unknown (down vs 101),
    // 101 (up vs 100), 100 (no previous print)
    expect(bodyRows[0].textContent).not.toMatch(/[↑↓]/);
    expect(bodyRows[1].textContent).toContain("↓");
    expect(bodyRows[2].textContent).toContain("↑");
    expect(bodyRows[3].textContent).not.toMatch(/[↑↓]/);
  });

  it("reports count, VWAP and the buy / sell split in the header", () => {
    render(<TradeTape trades={TRADES} />);
    expect(screen.getByTestId("tape-count").textContent).toBe("4");
    // VWAP = (100 + 101 + 100.5 + 100.5 * 30) / 33 = 100.5
    expect(screen.getByTestId("tape-vwap").textContent).toBe("100.50");
    // the 100.5 print resolves to a sell (downtick vs 101): buy 2 of 33 classified
    expect(screen.getByRole("img", { name: "Buy 6% of classified volume, sell 94%" })).toBeTruthy();
  });

  it("flags large trades relative to the median size", () => {
    render(<TradeTape trades={TRADES} largeTradeMultiple={5} />);
    expect(screen.getByText("LRG")).toBeTruthy();
  });

  it("disables the large-trade flag with a multiple of 0", () => {
    render(<TradeTape trades={TRADES} largeTradeMultiple={0} />);
    expect(screen.queryByText("LRG")).toBeNull();
  });

  it("merges same-side same-price prints when aggregate is on", () => {
    const burst: TapeTrade[] = [
      { t: T0, price: 10, size: 1, side: "buy" },
      { t: T0 + 20, price: 10, size: 2, side: "buy" },
      { t: T0 + 40, price: 10, size: 3, side: "buy" },
    ];
    const { unmount } = render(<TradeTape trades={burst} aggregate={false} />);
    expect(screen.queryByText("×3")).toBeNull();
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(4);
    unmount();

    render(<TradeTape trades={burst} aggregate />);
    expect(screen.getByText("×3")).toBeTruthy();
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(2);
  });

  it("hides the notional column when showNotional is false", () => {
    render(<TradeTape trades={TRADES} showNotional={false} />);
    expect(screen.queryByRole("columnheader", { name: "Notional" })).toBeNull();
  });

  it("limits the rows to maxRows, keeping the newest", () => {
    render(<TradeTape trades={TRADES} maxRows={2} />);
    const rows = within(screen.getByRole("table")).getAllByRole("row");
    expect(rows).toHaveLength(3);
    expect(rows[1].textContent).toContain("14:05:10.045");
  });

  it("draws no buy/sell split when nothing is classified", () => {
    const { container } = render(
      <TradeTape trades={[{ t: T0, price: 1, size: 2, side: null }]} />,
    );
    expect(screen.getByRole("img", { name: "No classified volume" })).toBeTruthy();
    expect(container.querySelector(".tape__flow-buy")?.getAttribute("style")).toContain("width: 0%");
  });

  it("shows an honest empty state with a specific reason", () => {
    render(<TradeTape trades={[]} />);
    expect(screen.getByRole("status").textContent).toBe("No trades yet.");
    cleanup();
    render(<TradeTape trades={[{ t: Number.NaN, price: 1, size: 1, side: null }]} />);
    expect(screen.getByRole("status").textContent).toBe("No trade had a valid time, price and size.");
    cleanup();
    render(<TradeTape trades={[]} emptyText="Waiting for prints" />);
    expect(screen.getByRole("status").textContent).toBe("Waiting for prints");
  });
});
