/**
 * MICRO imbalance history panel tests: honest empty state, stats from real
 * samples, the time-stamped signal log, threshold switching and the
 * heuristic disclaimer.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MicroImbalancePanel } from "./MICRO-imbalance";
import type { ImbalanceSample } from "./MICRO-model";

const T0 = Date.parse("2026-11-29T12:00:00.000Z");

const SAMPLES: ImbalanceSample[] = [
  { t: T0, v: 0.05 },
  { t: T0 + 5_000, v: 0.4 },
  { t: T0 + 10_000, v: 0.5 },
  { t: T0 + 15_000, v: -0.45 },
  { t: T0 + 20_000, v: 0.1 },
];

afterEach(() => {
  cleanup();
});

function renderPanel(overrides: Partial<Parameters<typeof MicroImbalancePanel>[0]> = {}) {
  const onThresholdChange = vi.fn();
  const props = {
    history: SAMPLES,
    threshold: "0.3" as const,
    onThresholdChange,
    symbol: "BTCUSDT",
    asOf: new Date(T0 + 20_000).toISOString(),
    source: "Binance spot L2 top of book (sampled per book poll)",
    ...overrides,
  };
  render(<MicroImbalancePanel {...props} />);
  return { onThresholdChange };
}

describe("MicroImbalancePanel", () => {
  it("collects honestly before any sample exists", () => {
    renderPanel({ history: [] });
    expect(screen.getByText("Collecting samples")).toBeInTheDocument();
    expect(
      screen.getByText(/History starts now and holds the last 30 min/),
    ).toBeInTheDocument();
    expect(screen.getByText(/0 samples/)).toBeInTheDocument();
  });

  it("shows current, mean and regime shares computed from the samples", () => {
    renderPanel();
    const stats = screen.getByRole("region", { name: "Imbalance statistics" });
    expect(within(stats).getByText("+10.0%")).toBeInTheDocument(); // current 0.1
    expect(within(stats).getByText("NEUTRAL")).toBeInTheDocument();
    // mean = (0.05 + 0.4 + 0.5 - 0.45 + 0.1) / 5 = 0.12
    expect(within(stats).getByText("+12.0%")).toBeInTheDocument();
    // 2 of 5 bid-heavy at 0.3, 1 of 5 ask-heavy
    expect(within(stats).getByText("40%")).toBeInTheDocument();
    expect(within(stats).getByText("20%")).toBeInTheDocument();
  });

  it("logs each signal change with a UTC time, newest first", () => {
    renderPanel();
    const log = screen.getByRole("region", { name: "Imbalance signal log" });
    const rows = within(log).getAllByRole("row");
    // header row + 4 transitions: neutral -> bid -> ask -> neutral
    expect(rows).toHaveLength(5);
    expect(within(rows[1]).getByText("NEUTRAL")).toBeInTheDocument();
    expect(within(rows[1]).getByText("12:00:20")).toBeInTheDocument();
    expect(within(rows[2]).getByText("ASK-HEAVY")).toBeInTheDocument();
    expect(within(rows[3]).getByText("BID-HEAVY")).toBeInTheDocument();
    expect(within(rows[4]).getByText("NEUTRAL")).toBeInTheDocument();
    expect(within(rows[3]).getByText("+40.0%")).toBeInTheDocument();
  });

  it("changes the threshold through the segmented control", () => {
    const { onThresholdChange } = renderPanel();
    fireEvent.click(screen.getByRole("radio", { name: "±0.50" }));
    expect(onThresholdChange).toHaveBeenCalledWith("0.5");
  });

  it("states the heuristic nature and the session-only window", () => {
    renderPanel();
    expect(screen.getByText(/Not a trading signal/)).toBeInTheDocument();
    expect(screen.getByText(/reset on reload/)).toBeInTheDocument();
  });
});
