import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NewsSidePanels } from "./NewsSidePanels";

vi.mock("./PredictionMarkets", () => ({
  PredictionMarketsPanel: ({ headlines }: { headlines: string[] }) => (
    <div>markets for {headlines.length} headlines</div>
  ),
}));

vi.mock("./SourcesDrawer", () => ({
  SourcesDrawer: () => <div>sources drawer</div>,
}));

afterEach(() => {
  cleanup();
});

describe("NewsSidePanels", () => {
  it("keeps both panels closed until a click, so nothing appears unasked", () => {
    render(<NewsSidePanels headlines={["a", "b"]} />);
    expect(screen.getByRole("button", { name: "Prediction markets" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByRole("button", { name: "Sources" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByText(/markets for/)).toBeNull();
    expect(screen.queryByText("sources drawer")).toBeNull();
  });

  it("opens the prediction markets panel with the visible headlines", () => {
    render(<NewsSidePanels headlines={["a", "b"]} />);
    fireEvent.click(screen.getByRole("button", { name: "Prediction markets" }));
    expect(screen.getByRole("button", { name: "Prediction markets" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getByText("markets for 2 headlines")).toBeInTheDocument();
  });

  it("opens one panel at a time and collapses the open one on a second click", () => {
    render(<NewsSidePanels headlines={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "Sources" }));
    expect(screen.getByText("sources drawer")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Prediction markets" }));
    expect(screen.queryByText("sources drawer")).toBeNull();
    expect(screen.getByText("markets for 0 headlines")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Prediction markets" }));
    expect(screen.queryByText("markets for 0 headlines")).toBeNull();
  });
});
