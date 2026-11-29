import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { cumulateLadder, DepthLadder, ladderDecimals, sanitizeLadder } from "./DepthLadder";

const BIDS = [
  { price: 0.47, size: 50 },
  { price: 0.48, size: 100 },
];
const ASKS = [
  { price: 0.53, size: 20 },
  { price: 0.52, size: 30 },
];

function rowsOf(container: HTMLElement, side: "asks" | "bids") {
  return Array.from(container.querySelectorAll(`tbody.depth-ladder__${side} tr`));
}

describe("DepthLadder pure helpers", () => {
  it("derives price decimals from the tick size and falls back when unknown", () => {
    expect(ladderDecimals(0.01)).toBe(2);
    expect(ladderDecimals(0.001)).toBe(3);
    expect(ladderDecimals(1)).toBe(0);
    expect(ladderDecimals(null)).toBe(4);
    expect(ladderDecimals(0)).toBe(4);
    expect(ladderDecimals(2)).toBe(4);
  });

  it("drops invalid levels instead of repairing them and sorts best first", () => {
    const out = sanitizeLadder(
      [
        { price: 0.4, size: 1 },
        { price: Number.NaN, size: 1 },
        { price: 0.45, size: 0 },
        { price: 0.5, size: 2 },
      ],
      "bid",
    );
    expect(out).toEqual([
      { price: 0.5, size: 2 },
      { price: 0.4, size: 1 },
    ]);
    expect(
      sanitizeLadder(
        [
          { price: 0.5, size: 1 },
          { price: 0.4, size: 1 },
        ],
        "ask",
      )[0].price,
    ).toBe(0.4);
  });

  it("accumulates size outward from the best level", () => {
    expect(
      cumulateLadder([
        { price: 0.5, size: 2 },
        { price: 0.4, size: 3 },
      ]),
    ).toEqual([
      { price: 0.5, size: 2, cum: 2 },
      { price: 0.4, size: 3, cum: 5 },
    ]);
  });
});

describe("DepthLadder", () => {
  afterEach(() => {
    cleanup();
  });

  it("puts asks above the spread row and bids below it, with cumulative totals", () => {
    const { container } = render(
      <DepthLadder
        bids={BIDS}
        asks={ASKS}
        tickSize={0.01}
        mid={0.5}
        spread={0.04}
        testId="ladder"
      />,
    );
    const asks = rowsOf(container, "asks");
    const bids = rowsOf(container, "bids");
    expect(asks).toHaveLength(2);
    expect(bids).toHaveLength(2);
    // asks render high to low so the best ask sits next to the spread row
    expect(asks[0].textContent).toContain("0.53");
    expect(asks[1].textContent).toContain("0.52");
    // the 0.53 ask is 20 deep, cumulative 50 once the 0.52 level above it is counted
    expect(asks[0].textContent).toContain("50");
    expect(asks[1].textContent).toContain("30");
    // bids render best first: 0.48 with cumulative 100, then 0.47 with 150
    expect(bids[0].textContent).toContain("0.48");
    expect(bids[0].textContent).toContain("100");
    expect(bids[1].textContent).toContain("150");
    expect(screen.getByText("mid")).toBeTruthy();
  });

  it("formats prices with the tick decimals", () => {
    const { container } = render(
      <DepthLadder bids={[{ price: 0.5, size: 1 }]} asks={[]} tickSize={0.001} />,
    );
    expect(rowsOf(container, "bids")[0].textContent).toContain("0.500");
  });

  it("scales depth bars to the deepest cumulative side", () => {
    const { container } = render(<DepthLadder bids={BIDS} asks={ASKS} tickSize={0.01} />);
    const bidBars = rowsOf(container, "bids").map(
      (r) => r.querySelector(".depth-ladder__bar") as HTMLElement,
    );
    // bid side totals 150, ask side totals 50: the best bid bar fills the row
    expect(bidBars[1].getAttribute("style")).toContain("width: 100");
    expect(bidBars[0].getAttribute("style")).toContain("width: 66.");
    const askBars = rowsOf(container, "asks").map(
      (r) => r.querySelector(".depth-ladder__bar") as HTMLElement,
    );
    // the 0.52 ask has cumulative 30 of the deepest side 150 -> 20%
    expect(askBars[1].getAttribute("style")).toContain("width: 20");
  });

  it("states the spread and mid, and shows a dash for a missing value", () => {
    const { container } = render(
      <DepthLadder bids={BIDS} asks={ASKS} tickSize={0.01} mid={null} spread={null} />,
    );
    expect(screen.getByText("spread —")).toBeTruthy();
    expect(container.querySelector(".depth-ladder__mid")?.textContent).toContain("—");
  });

  it("renders an explicit empty state with no fabricated levels", () => {
    const { container } = render(<DepthLadder bids={[]} asks={[]} testId="empty" />);
    expect(screen.getByRole("status").textContent).toContain("order book is empty");
    expect(container.querySelectorAll("tr")).toHaveLength(0);
  });

  it("makes prices pickable only when onPickPrice is given", () => {
    const { unmount } = render(<DepthLadder bids={BIDS} asks={ASKS} />);
    expect(screen.queryByRole("button", { name: /Use bid price/ })).toBeNull();
    unmount();

    const onPick = vi.fn();
    render(<DepthLadder bids={BIDS} asks={ASKS} tickSize={0.01} onPickPrice={onPick} />);
    fireEvent.click(screen.getByRole("button", { name: "Use bid price 0.48" }));
    expect(onPick).toHaveBeenCalledWith(0.48, "bid");
    fireEvent.click(screen.getByRole("button", { name: "Use ask price 0.52" }));
    expect(onPick).toHaveBeenLastCalledWith(0.52, "ask");
  });

  it("limits each side to the requested number of levels nearest the spread", () => {
    const { container } = render(<DepthLadder bids={BIDS} asks={ASKS} levels={1} />);
    expect(rowsOf(container, "asks")).toHaveLength(1);
    expect(rowsOf(container, "asks")[0].textContent).toContain("0.52");
    expect(rowsOf(container, "bids")[0].textContent).toContain("0.48");
  });

  it("reflects a fresh book when the props change", () => {
    const { container, rerender } = render(
      <DepthLadder bids={BIDS} asks={ASKS} tickSize={0.01} />,
    );
    rerender(
      <DepthLadder bids={[{ price: 0.49, size: 10 }]} asks={ASKS} tickSize={0.01} />,
    );
    expect(rowsOf(container, "bids")).toHaveLength(1);
    expect(rowsOf(container, "bids")[0].textContent).toContain("0.49");
    expect(within(container).getByRole("table")).toBeTruthy();
  });
});

describe("DepthLadder review fixes", () => {
  afterEach(() => {
    cleanup();
  });

  it("omits an unparseable as-of time instead of printing Invalid Date", () => {
    const { container } = render(
      <DepthLadder bids={BIDS} asks={ASKS} tickSize={0.01} asOf="not-a-time" />,
    );
    expect(container.textContent).not.toContain("Invalid Date");
    expect(container.textContent).not.toContain("as of");
  });

  it("keeps rows with equal prices distinct (no duplicate-key collapse)", () => {
    const { container } = render(
      <DepthLadder
        bids={[{ price: 0.48, size: 1 }, { price: 0.48, size: 2 }]}
        asks={ASKS}
        tickSize={0.01}
      />,
    );
    expect(rowsOf(container, "bids")).toHaveLength(2);
  });
});
