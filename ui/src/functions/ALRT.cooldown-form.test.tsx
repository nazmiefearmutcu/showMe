/**
 * ALRT cooldown setting on the add form: the minutes input defaults to 5, a
 * chosen value is stored on the new row, and an out-of-range value blocks Add.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/quotes", () => ({
  fetchQuote: vi.fn(),
}));
vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(async () => undefined),
  isInTauri: vi.fn(() => false),
}));
vi.mock("@/lib/toast", async (importOriginal) => ({
  // Keep the real listener API (the notification centre subscribes to it).
  ...(await importOriginal<typeof import("@/lib/toast")>()),
  toast: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// Background monitor sync is a network call; this spec drives the pane only.
vi.mock("@/lib/alert-monitors", () => ({
  syncAlertMonitors: vi.fn(async () => ({ synced: 0, active: 0, rejected: [], armed: false, evaluator: { running: false, interval_seconds: null, ticks: 0 }, as_of: "" })),
  monitorRules: () => [],
  isPaneOnly: () => true,
  monitorCondition: () => null,
}));
// The ALRT server copy is a sidecar call; this spec drives the pane only.
vi.mock("@/lib/alerts-server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/alerts-server")>()),
  fetchServerAlerts: vi.fn(async () => ({ evaluatorStatus: "not_running", evaluatorNote: null, rows: [] })),
  syncRuleOnce: vi.fn(async () => ({ status: "client_only", reason: "test" })),
  setServerAlertEnabled: vi.fn(async () => true),
  removeServerAlert: vi.fn(async () => true),
  testFireServerAlert: vi.fn(async () => true),
}));
vi.mock("@/lib/confirm", () => ({ confirmAction: vi.fn(async () => true) }));
vi.mock("@/lib/market-data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/market-data")>();
  return { ...actual, useLiveQuote: vi.fn() };
});

import { ALRTPane } from "./ALRT";
import { useLiveQuote } from "@/lib/market-data";
import { clearAlerts, loadAlerts } from "@/lib/alerts";

const mockedUseLiveQuote = vi.mocked(useLiveQuote);

async function mountPane() {
  await act(async () => {
    render(<ALRTPane code="ALRT" symbol="AAPL" />);
  });
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

function cooldownInput(): HTMLInputElement {
  return screen.getByLabelText(/cooldown \(min\)/i) as HTMLInputElement;
}

function addButton(): HTMLButtonElement {
  return screen.getByTestId("alrt-add-btn") as HTMLButtonElement;
}

beforeEach(async () => {
  await clearAlerts();
  mockedUseLiveQuote.mockReset();
  mockedUseLiveQuote.mockReturnValue({
    symbol: "AAPL",
    snapshot: null,
    lastTick: null,
    price: 200,
    changePct: null,
    source: "yahoo",
    sourceKind: "snapshot",
    fetchedAt: null,
    freshnessMs: null,
    stale: false,
    loading: false,
    refreshing: false,
    error: null,
    transportState: "idle",
    lastTickAt: null,
    refetch: () => undefined,
  } as unknown as ReturnType<typeof useLiveQuote>);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("ALRT cooldown setting on the add form", () => {
  it("defaults the cooldown to 5 minutes", async () => {
    await mountPane();
    expect(cooldownInput().value).toBe("5");
    expect(addButton().disabled).toBe(false);
  });

  it("stores the chosen cooldown on the new alert row", async () => {
    await mountPane();
    fireEvent.change(cooldownInput(), { target: { value: "15" } });
    await act(async () => {
      fireEvent.click(addButton());
    });
    await waitFor(async () => {
      const rows = await loadAlerts();
      expect(rows.length).toBe(1);
      expect(rows[0].cooldown_minutes).toBe(15);
    });
  });

  it("blocks Add for a value outside whole minutes 1 to 1440", async () => {
    await mountPane();
    fireEvent.change(cooldownInput(), { target: { value: "0" } });
    expect(cooldownInput().getAttribute("aria-invalid")).toBe("true");
    expect(addButton().disabled).toBe(true);

    fireEvent.change(cooldownInput(), { target: { value: "2.5" } });
    expect(addButton().disabled).toBe(true);

    fireEvent.change(cooldownInput(), { target: { value: "1440" } });
    expect(addButton().disabled).toBe(false);
  });
});
