import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sidecarFetch } from "@/lib/sidecar";
import { StrategyBacktestPanel } from "./StrategyBacktestPanel";

vi.mock("@/lib/sidecar", () => ({ sidecarFetch: vi.fn() }));

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const originalGetContext = HTMLCanvasElement.prototype.getContext;

beforeEach(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof originalGetContext;
  vi.mocked(sidecarFetch).mockReset();
});

afterEach(() => {
  cleanup();
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});

describe("StrategyBacktestPanel", () => {
  it("will not run an unsaved draft and says why", () => {
    render(<StrategyBacktestPanel strategyId="s1" dirty />);
    const run = screen.getByTestId("stra-backtest-run") as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    expect(screen.getByText(/Save the strategy first/)).toBeTruthy();
    expect(sidecarFetch).not.toHaveBeenCalled();
  });

  it("asks for a saved strategy before anything else", () => {
    render(<StrategyBacktestPanel strategyId={undefined} dirty={false} />);
    expect((screen.getByTestId("stra-backtest-run") as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByText(/Save the strategy before running/)).toBeTruthy();
  });

  it("sends the saved rules over real bars with the chosen symbol and interval", async () => {
    vi.mocked(sidecarFetch).mockResolvedValue({
      status: "no_data",
      reason: "yahoo fetch failed: offline",
    });
    render(<StrategyBacktestPanel strategyId="s1" dirty={false} />);
    fireEvent.change(screen.getByTestId("stra-backtest-symbol"), {
      target: { value: " msft " },
    });
    fireEvent.change(screen.getByTestId("stra-backtest-interval"), {
      target: { value: "1w" },
    });
    fireEvent.click(screen.getByTestId("stra-backtest-run"));
    await waitFor(() =>
      expect(screen.getByText("yahoo fetch failed: offline")).toBeTruthy(),
    );
    expect(sidecarFetch).toHaveBeenCalledWith(
      "/api/strategies/s1/backtest?symbol=msft&interval=1w&limit=500",
      { method: "POST" },
    );
  });

  it("shows a named error instead of results when the call fails", async () => {
    vi.mocked(sidecarFetch).mockRejectedValue(new Error("sidecar unreachable"));
    render(<StrategyBacktestPanel strategyId="s1" dirty={false} />);
    fireEvent.click(screen.getByTestId("stra-backtest-run"));
    const alert = await screen.findByTestId("stra-backtest-error");
    expect(alert.textContent).toContain("sidecar unreachable");
    expect(screen.queryByTestId("backtest-results")).toBeNull();
  });
});
