import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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

function bulk(count: number, size = 1): TapeTrade[] {
  return Array.from({ length: count }, (_, i) => ({
    t: T0 + i * 1000,
    price: 0.5,
    size,
    side: "buy" as const,
    id: `bulk-${i}`,
  }));
}

describe("TradeTape: minimum size, pause, cap, windowing and source", () => {
  afterEach(() => {
    cleanup();
  });

  it("filters prints below the selected minimum size", () => {
    render(<TradeTape trades={TRADES} showMinSizeControl testId="tape" />);
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(5);
    fireEvent.change(screen.getByLabelText("Minimum trade size"), { target: { value: "10" } });
    // only the 30-lot print survives a minimum of 10
    expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(2);
    expect(screen.getByTestId("tape-count").textContent).toBe("1");
  });

  it("reports the minimum-size choice to the caller when controlled", () => {
    const onChange = vi.fn();
    render(
      <TradeTape trades={TRADES} minSize={0} onMinSizeChange={onChange} showMinSizeControl />,
    );
    fireEvent.change(screen.getByLabelText("Minimum trade size"), { target: { value: "100" } });
    expect(onChange).toHaveBeenCalledWith(100);
  });

  it("says why nothing is shown when the filter removes every print", () => {
    render(<TradeTape trades={TRADES} minSize={1000} />);
    expect(screen.getByRole("status").textContent).toMatch(/^No print is at least .+ in size\.$/);
  });

  it("freezes the rows while hovered and applies the buffered prints on leave", () => {
    const { rerender } = render(<TradeTape trades={TRADES} testId="tape" />);
    const section = screen.getByTestId("tape");
    fireEvent.mouseEnter(section);
    rerender(
      <TradeTape
        trades={[...TRADES, { t: T0 + 9_000, price: 102, size: 4, side: "buy", id: "late" }]}
        testId="tape"
      />,
    );
    expect(screen.getByTestId("tape-count").textContent).toBe("4");
    expect(screen.getByTestId("tape-paused").textContent).toContain("1 new");
    expect(screen.getByTestId("tape-paused")).toBeTruthy();

    fireEvent.mouseLeave(section);
    expect(screen.getByTestId("tape-count").textContent).toBe("5");
    expect(screen.queryByTestId("tape-paused")).toBeNull();
  });

  it("caps the list at 500 rows whatever maxRows asks for", () => {
    render(<TradeTape trades={bulk(600)} maxRows={5000} />);
    expect(screen.getByRole("table").getAttribute("data-total-rows")).toBe("500");
  });

  it("windows the DOM: only rows near the viewport are rendered", () => {
    const { container } = render(<TradeTape trades={bulk(500)} maxRows={500} />);
    const rendered = container.querySelectorAll("tbody tr.tape__row");
    expect(rendered.length).toBeGreaterThan(0);
    expect(rendered.length).toBeLessThan(60);
    // spacer rows carry the full height of the list
    const bottom = container.querySelectorAll("tbody tr[aria-hidden='true']");
    expect(bottom.length).toBeGreaterThan(0);
  });

  it("labels each row with its source and shows the Source column", () => {
    const sourced: TapeTrade[] = [
      { t: T0, price: 0.5, size: 2, side: "buy", source: "Data API" },
      { t: T0 + 1000, price: 0.51, size: 3, side: "sell", source: "CLOB WS" },
    ];
    render(<TradeTape trades={sourced} />);
    const table = screen.getByRole("table");
    expect(within(table).getByRole("columnheader", { name: "Source" })).toBeTruthy();
    expect(table.textContent).toContain("CLOB WS");
    expect(table.textContent).toContain("Data API");
  });

  it("omits the Source column when no print carries a source", () => {
    render(<TradeTape trades={TRADES} />);
    expect(screen.queryByRole("columnheader", { name: "Source" })).toBeNull();
  });
});

describe("TradeTape: review fixes", () => {
  afterEach(() => {
    cleanup();
  });

  it("counts buffered prints by identity when the parent list is already at its cap", () => {
    const window = (from: number) =>
      Array.from({ length: 500 }, (_, i) => ({
        t: T0 + (from + i) * 1000,
        price: 100,
        size: 1,
        side: "buy" as const,
        id: `p${from + i}`,
      }));
    const { rerender } = render(<TradeTape trades={window(0)} testId="tape" />);
    fireEvent.mouseEnter(screen.getByTestId("tape"));
    // Two new prints arrive and the oldest two fall off the capped list: the length stays 500.
    rerender(<TradeTape trades={window(2)} testId="tape" />);
    expect(screen.getByTestId("tape-paused").textContent).toContain("2 new");
    fireEvent.mouseLeave(screen.getByTestId("tape"));
    expect(screen.queryByTestId("tape-paused")).toBeNull();
  });

  it("stays paused after the pointer leaves while keyboard focus is inside the tape", () => {
    render(<TradeTape trades={TRADES} testId="tape" showMinSizeControl />);
    const section = screen.getByTestId("tape");
    const select = screen.getByRole("combobox", { name: "Minimum trade size" });
    fireEvent.mouseEnter(section);
    act(() => select.focus());
    fireEvent.mouseLeave(section);
    expect(screen.getByTestId("tape-paused")).toBeTruthy();
    act(() => select.blur());
    expect(screen.queryByTestId("tape-paused")).toBeNull();
  });
});
