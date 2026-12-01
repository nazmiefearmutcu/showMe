/**
 * QLAB signal-table links (wave 6): the factor-IC link opens QLAB on the factor tool for that row's
 * symbol, not the default labels tool. The Model detail link opens without a mode.
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const openFunctionTarget = vi.fn();
vi.mock("@/lib/palette-actions", () => ({
  openFunctionTarget: (...args: unknown[]) => openFunctionTarget(...args),
}));

let mockPayload: unknown;
vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: "ready",
    data: { data: mockPayload },
    error: undefined,
    refetch: vi.fn(),
  }),
}));

import { FUNCTION_MODE_HANDOFF_KEY, queueFunctionMode } from "@/lib/function-mode-handoff";
import { QLABPane } from "./QLAB";

const signalsPayload = {
  mode: "signals",
  status: "ok",
  source: "yfinance",
  as_of: "2026-11-29T00:00:00+00:00",
  interval: "1d",
  signal_horizon: 1,
  universe_size: 1,
  scored: 1,
  rows: [
    {
      symbol: "AAA",
      status: "ok",
      score: 0.2,
      rank: 1,
      oos_hit_rate: 0.5,
      oos_hit_rate_ci95: [0.4, 0.6],
      oos_scored: 40,
      last_bar: "2026-11-28T00:00:00+00:00",
      age_seconds: 3600,
      stale: false,
      links: [
        { code: "MLSIG", label: "Model detail", symbol: "AAA" },
        { code: "QLAB", label: "Factor IC", symbol: "AAA", mode: "factor" },
      ],
    },
  ],
};

beforeEach(() => {
  window.sessionStorage.clear();
  openFunctionTarget.mockReset();
  mockPayload = signalsPayload;
});
afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
});

describe("QLAB signal links", () => {
  it("passes the factor link's mode through to openFunctionTarget", () => {
    render(<QLABPane code="QLAB" symbol="AAA" />);
    fireEvent.click(screen.getByRole("radio", { name: "Signals" }));
    const table = screen.getByRole("table", { name: "Ranked signals" });
    fireEvent.click(within(table).getByRole("button", { name: "Factor IC" }));
    expect(openFunctionTarget).toHaveBeenCalledWith("QLAB", "AAA", "factor");
  });

  it("opens Model detail without a mode", () => {
    render(<QLABPane code="QLAB" symbol="AAA" />);
    fireEvent.click(screen.getByRole("radio", { name: "Signals" }));
    const table = screen.getByRole("table", { name: "Ranked signals" });
    fireEvent.click(within(table).getByRole("button", { name: "Model detail" }));
    expect(openFunctionTarget).toHaveBeenCalledWith("MLSIG", "AAA", undefined);
  });

  it("opens on the factor tool when a factor hand-off is waiting for it", () => {
    queueFunctionMode("QLAB", "factor", "BBB");
    render(<QLABPane code="QLAB" symbol="BBB" />);
    expect(
      screen.getByRole("radio", { name: "Factors" }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(window.sessionStorage.getItem(FUNCTION_MODE_HANDOFF_KEY)).toBeNull();
  });
});
