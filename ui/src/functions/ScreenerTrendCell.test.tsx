import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ScreenerTrendCell } from "./ScreenerTrendCell";

afterEach(() => cleanup());

describe("ScreenerTrendCell", () => {
  it("draws a sparkline from real closes", () => {
    render(<ScreenerTrendCell symbol="AAPL" closes={[1, 2, 3, 4]} loaded />);
    expect(
      screen.getByRole("img", { name: "AAPL 30-day close trend" }),
    ).toBeInTheDocument();
  });

  it("shows a dash (a gap) when there is no series", () => {
    render(<ScreenerTrendCell symbol="MSFT" loaded />);
    expect(screen.getByLabelText("MSFT: no 30-day trend")).toHaveTextContent("—");
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("treats a single close as no trend", () => {
    render(<ScreenerTrendCell symbol="NVDA" closes={[5]} loaded />);
    expect(screen.getByLabelText("NVDA: no 30-day trend")).toBeInTheDocument();
  });

  it("explains a pending load in the tooltip", () => {
    render(<ScreenerTrendCell symbol="TSLA" loaded={false} />);
    expect(screen.getByLabelText("TSLA: no 30-day trend")).toHaveAttribute(
      "title",
      "Trend loading",
    );
  });
});
