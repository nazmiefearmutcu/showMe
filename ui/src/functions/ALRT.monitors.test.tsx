/**
 * ALRT monitors: indicator rules are checked only by the server, the pane syncs
 * every server-checkable rule, and the form adds an indicator monitor with its
 * own check interval. No network: the sync client and quotes are mocked.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const syncMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/alert-monitors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/alert-monitors")>();
  return { ...actual, syncAlertMonitors: syncMock };
});
vi.mock("@/lib/quotes", () => ({ fetchQuote: vi.fn() }));
vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(async () => undefined),
  isInTauri: vi.fn(() => false),
}));
vi.mock("@/lib/toast", () => {
  const toast = { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { toast, toastFor: () => toast, onToastPushed: () => () => {} };
});
vi.mock("@/lib/confirm", () => ({ confirmAction: vi.fn(async () => true) }));
vi.mock("@/lib/market-data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/market-data")>();
  return {
    ...actual,
    useLiveQuote: (symbol: string) =>
      ({
        symbol,
        snapshot: null,
        lastTick: null,
        price: null,
        changePct: null,
        source: null,
        sourceKind: "none",
        fetchedAt: null,
        freshnessMs: null,
        stale: false,
        loading: false,
        refreshing: false,
        error: null,
        transportState: "idle",
        lastTickAt: null,
        refetch: () => undefined,
      }) as unknown as import("@/lib/market-data").QuoteView,
  };
});

import { ALRTPane } from "./ALRT";
import { fetchQuote } from "@/lib/quotes";
import { clearAlerts, loadAlerts, saveAlerts, type AlertRow } from "@/lib/alerts";

const INDICATOR_ROW: AlertRow = {
  id: "m-1",
  symbol: "BTC",
  field: "price",
  direction: "below",
  threshold: 30,
  condition: "BTC.RSI(1h) < 30",
  interval_seconds: 300,
  created_at: "2026-11-28T09:00:00.000Z",
  fired_count: 0,
  active: true,
};

beforeEach(async () => {
  await clearAlerts();
  (fetchQuote as ReturnType<typeof vi.fn>).mockReset();
  (fetchQuote as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  syncMock.mockReset();
  // The server echoes what it stored; no evaluator runs under test, so nothing is armed.
  syncMock.mockImplementation(async (rules: Array<{ active: boolean }>) => ({
    synced: rules.length,
    active: rules.filter((r) => r.active).length,
    rejected: [],
    armed: false,
    evaluator: { running: false, interval_seconds: null, ticks: 0 },
    as_of: "2026-11-29T10:00:00+00:00",
  }));
});

afterEach(() => cleanup());

async function mountPane() {
  await act(async () => {
    render(<ALRTPane code="ALRT" />);
  });
}

describe("ALRT monitors", () => {
  it("never checks an indicator monitor in the pane: the server owns it", async () => {
    await saveAlerts([INDICATOR_ROW]);
    await mountPane();
    await waitFor(() => expect(screen.getByText("indicator")).toBeInTheDocument());
    const quoted = (fetchQuote as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(quoted).not.toContain("BTC");
    expect(screen.getByText("server")).toBeInTheDocument();
    expect(screen.getByText("BTC.RSI(1h) < 30")).toBeInTheDocument();
  });

  it("syncs every server-checkable rule, including the indicator monitor, with its interval", async () => {
    await saveAlerts([
      INDICATOR_ROW,
      {
        ...INDICATOR_ROW,
        id: "p-1",
        symbol: "AAPL",
        field: "price",
        direction: "above",
        threshold: 200,
        condition: undefined,
        interval_seconds: 60,
      },
      {
        ...INDICATOR_ROW,
        id: "x-1",
        symbol: "AAPL",
        direction: "cross_up",
        threshold: 150,
        condition: undefined,
      },
    ]);
    await mountPane();
    await waitFor(() => expect(syncMock).toHaveBeenCalled());
    const rules = syncMock.mock.calls.at(-1)?.[0] as Array<Record<string, unknown>>;
    expect(rules.map((r) => r.id).sort()).toEqual(["m-1", "p-1"]);
    expect(rules.find((r) => r.id === "m-1")).toMatchObject({
      condition: "BTC.RSI(1h) < 30",
      interval_seconds: 300,
      cooldown_seconds: 300,
      active: true,
    });
    expect(rules.find((r) => r.id === "p-1")).toMatchObject({
      condition: "AAPL.price > 200",
      interval_seconds: 60,
    });
    expect(screen.getByTestId("alrt-monitor-status")).toHaveTextContent(/2 stored/);
  });

  it("says the monitor was not synced when the sidecar cannot be reached", async () => {
    syncMock.mockRejectedValueOnce(new Error("sidecar offline"));
    await saveAlerts([INDICATOR_ROW]);
    await mountPane();
    expect(
      await screen.findByText(/Background monitors not synced: sidecar offline/),
    ).toBeInTheDocument();
  });

  it("adds an indicator monitor from the form with the chosen check interval", async () => {
    await mountPane();
    fireEvent.change(screen.getByLabelText("Alert kind"), {
      target: { value: "indicator" },
    });
    fireEvent.change(screen.getByPlaceholderText("BTC.RSI(1h) < 30"), {
      target: { value: "BTC.RSI(1h) < 30" },
    });
    expect(screen.getByText(/Valid\. The server checks it/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Check interval"), { target: { value: "900" } });
    const add = screen.getByRole("button", { name: "Add alert" });
    await waitFor(() => expect(add).toBeEnabled());
    fireEvent.click(add);
    await waitFor(async () => {
      const rows = await loadAlerts();
      expect(rows.find((r) => r.condition === "BTC.RSI(1h) < 30")).toMatchObject({
        symbol: "BTC",
        direction: "below",
        threshold: 30,
        interval_seconds: 900,
        active: true,
      });
    });
  });

  it("refuses an unsupported timeframe with the reason and keeps Add disabled", async () => {
    await mountPane();
    fireEvent.change(screen.getByLabelText("Alert kind"), {
      target: { value: "indicator" },
    });
    fireEvent.change(screen.getByPlaceholderText("BTC.RSI(1h) < 30"), {
      target: { value: "BTC.RSI(4h) < 30" },
    });
    expect(screen.getByText(/Unsupported timeframe 4h/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add alert" })).toBeDisabled();
  });
});
