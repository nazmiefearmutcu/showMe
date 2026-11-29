/**
 * DepthLadder formatting hooks: a caller can supply its own price formatter and
 * a spread note (for example basis points). Without them the tick-size decimals
 * apply and no note is printed.
 */
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { DepthLadder } from "./DepthLadder";

const bids = [
  { price: 0.5, size: 10 },
  { price: 0.49, size: 5 },
];
const asks = [{ price: 0.51, size: 4 }];

describe("DepthLadder formatting hooks", () => {
  it("uses formatPrice for every price cell when given", () => {
    render(
      <DepthLadder
        bids={bids}
        asks={asks}
        tickSize={0.01}
        formatPrice={(v) => `${(v * 100).toFixed(1)}c`}
        ariaLabel="ladder"
      />,
    );
    expect(screen.getByText("50.0c")).toBeInTheDocument();
    expect(screen.getByText("51.0c")).toBeInTheDocument();
    expect(screen.getByText("49.0c")).toBeInTheDocument();
  });

  it("prints the spread note after the spread value", () => {
    render(
      <DepthLadder
        bids={bids}
        asks={asks}
        tickSize={0.01}
        mid={0.505}
        spread={0.01}
        spreadNote="19.80 bps"
        ariaLabel="ladder"
      />,
    );
    expect(screen.getByText(/0\.01 spread/)).toBeInTheDocument();
    expect(screen.getByText(/19\.80 bps/)).toBeInTheDocument();
  });

  it("keeps tick decimals and prints no note when neither hook is given", () => {
    render(<DepthLadder bids={bids} asks={asks} tickSize={0.01} ariaLabel="ladder" />);
    expect(screen.getByText("0.50")).toBeInTheDocument();
    expect(screen.queryByText(/bps/)).toBeNull();
  });
});
