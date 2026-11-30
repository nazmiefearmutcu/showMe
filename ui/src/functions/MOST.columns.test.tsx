/**
 * MOST — the Columns menu hides optional columns, the choice persists across a
 * remount, required columns have no toggle, and Reset layout shows them again.
 * useFunction and the router are mocked; nothing touches the sidecar.
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mockReturn: { current: unknown } = { current: null };
vi.mock("@/lib/useFunction", () => ({
  useFunction: () => mockReturn.current,
}));
vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => 0,
}));
vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));

import { MOSTPane } from "./MOST";
import { MOST_HIDDEN_COLUMNS_KEY } from "./most-hidden-columns";

function makeRow(over: Record<string, unknown> = {}) {
  return {
    symbol: "NVDA",
    name: "NVIDIA",
    asset_class: "equity",
    exchange: "NASDAQ",
    last: 198.45,
    volume: 310_000_000,
    dollar_volume: 198.45 * 310_000_000,
    change_pct: 2.1,
    quote_state: "live",
    ...over,
  };
}

function mockOk(rows: unknown[]) {
  mockReturn.current = {
    state: "ok",
    data: {
      data: {
        status: "ok",
        rows,
        universe: rows.map((r) => (r as { symbol: string }).symbol),
        universe_size: rows.length,
        live: true,
        as_of: "2026-06-08T10:11:28.250007+00:00",
      },
      metadata: { live: true },
      sources: ["yfinance"],
      elapsed_ms: 120,
    },
    error: undefined,
    refetch: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
  mockReturn.current = null;
  localStorage.clear();
});

function openColumnsMenu() {
  if (!screen.queryByRole("group", { name: "Visible columns" })) {
    fireEvent.click(screen.getByRole("button", { name: "Columns" }));
  }
  return screen.findByRole("group", { name: "Visible columns" });
}

function headerLabels(): string[] {
  return screen
    .getAllByRole("columnheader")
    .map((th) => th.textContent?.replace(/[▲▼⇅]/g, "").trim() ?? "");
}

describe("MOST — hidden columns", () => {
  it("hides an optional column from the grid and the Columns menu keeps its toggle unchecked", async () => {
    mockOk([makeRow()]);
    render(<MOSTPane code="MOST" />);
    await screen.findByRole("button", { name: "Open DES for NVDA" });
    expect(headerLabels()).toContain("Venue");

    const group = await openColumnsMenu();
    fireEvent.click(within(group).getByRole("checkbox", { name: "Venue" }));

    await waitFor(() => expect(headerLabels()).not.toContain("Venue"));
    expect(within(group).getByRole("checkbox", { name: "Venue" })).not.toBeChecked();
    // The hide choice is written after the debounce window, not on the click.
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem(MOST_HIDDEN_COLUMNS_KEY) ?? "[]")).toEqual([
        "exchange",
      ]),
    );
  });

  it("keeps the hidden column hidden after a remount", async () => {
    localStorage.setItem(MOST_HIDDEN_COLUMNS_KEY, JSON.stringify(["name"]));
    mockOk([makeRow()]);
    const first = render(<MOSTPane code="MOST" />);
    await screen.findByRole("button", { name: "Open DES for NVDA" });
    expect(headerLabels()).not.toContain("Name");
    first.unmount();

    mockOk([makeRow()]);
    render(<MOSTPane code="MOST" />);
    await screen.findByRole("button", { name: "Open DES for NVDA" });
    expect(headerLabels()).not.toContain("Name");
  });

  it("gives required columns no visibility toggle", async () => {
    mockOk([makeRow()]);
    render(<MOSTPane code="MOST" />);
    await screen.findByRole("button", { name: "Open DES for NVDA" });
    const group = await openColumnsMenu();
    expect(within(group).queryByRole("checkbox", { name: "Last" })).toBeNull();
    expect(within(group).queryByRole("checkbox", { name: "Vol" })).toBeNull();
  });

  it("Reset layout shows the hidden columns again and clears the stored set", async () => {
    localStorage.setItem(MOST_HIDDEN_COLUMNS_KEY, JSON.stringify(["exchange"]));
    mockOk([makeRow()]);
    render(<MOSTPane code="MOST" />);
    await screen.findByRole("button", { name: "Open DES for NVDA" });
    expect(headerLabels()).not.toContain("Venue");

    fireEvent.click(screen.getByRole("button", { name: "Reset layout" }));
    await waitFor(() => expect(headerLabels()).toContain("Venue"));
    expect(JSON.parse(localStorage.getItem(MOST_HIDDEN_COLUMNS_KEY) ?? "[]")).toEqual([]);
  });
});
