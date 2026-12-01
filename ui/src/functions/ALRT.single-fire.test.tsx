/**
 * ALRT — one server copy per rule and one notification per trigger.
 *
 * Indicator monitors are synced only as monitors (never written to the ALRT
 * server store); level and cross rules get an ALRT server copy. When a running
 * sidecar evaluator checks a rule's enabled server copy, the pane keeps the live
 * status but does not fire it again. The live feed is an in-test stand-in.
 */
import { render, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const live = vi.hoisted(() => ({
  price: null as number | null,
  at: 0,
  listeners: new Set<() => void>(),
}));
const server = vi.hoisted(() => ({
  list: {
    evaluatorStatus: "not_running" as "running" | "not_running" | "unknown",
    evaluatorNote: null as string | null,
    rows: [] as { id: string; condition: string; enabled: boolean; cooldown_seconds: number; last_fired: string | null }[],
  },
}));

vi.mock("@/lib/quotes", () => ({ fetchQuote: vi.fn(async () => { throw new Error("offline"); }) }));
vi.mock("@/lib/alert-monitors", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/alert-monitors")>()),
  syncAlertMonitors: vi.fn(async () => ({ synced: 0, active: 0, rejected: [], armed: false, evaluator: { running: false, interval_seconds: null, ticks: 0 }, as_of: "" })),
}));
vi.mock("@/lib/alerts-server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/alerts-server")>()),
  fetchServerAlerts: vi.fn(async () => server.list),
  syncRuleOnce: vi.fn(async () => ({ status: "client_only", reason: "test" })),
  setServerAlertEnabled: vi.fn(async () => true),
  removeServerAlert: vi.fn(async () => true),
  testFireServerAlert: vi.fn(async () => true),
}));
vi.mock("@/lib/tauri", () => ({ invoke: vi.fn(async () => undefined), isInTauri: vi.fn(() => false) }));
vi.mock("@/lib/toast", () => {
  const toast = { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { toast, toastFor: () => toast, onToastPushed: () => () => {} };
});
vi.mock("@/lib/confirm", () => ({ confirmAction: vi.fn(async () => true) }));
vi.mock("@/lib/market-data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/market-data")>();
  const React = await import("react");
  return {
    ...actual,
    useLiveQuote: (symbol: string) => {
      const [, force] = React.useReducer((n: number) => n + 1, 0);
      React.useEffect(() => {
        live.listeners.add(force);
        return () => {
          live.listeners.delete(force);
        };
      }, []);
      const price = live.price;
      return {
        symbol,
        snapshot: null,
        lastTick: price != null ? { symbol, price, changePct: null, volume: null, bid: null, ask: null, ts: live.at, source: "live-test" } : null,
        price,
        changePct: null,
        source: price == null ? null : "live-test",
        sourceKind: price != null ? "tick" : "none",
        fetchedAt: null,
        freshnessMs: null,
        stale: false,
        loading: false,
        refreshing: false,
        error: null,
        transportState: "idle",
        lastTickAt: price != null ? live.at : null,
        refetch: () => undefined,
      } as unknown as import("@/lib/market-data").QuoteView;
    },
  };
});

import { ALRTPane } from "./ALRT";
import { toast } from "@/lib/toast";
import { syncRuleOnce } from "@/lib/alerts-server";
import { addAlert, clearAlerts } from "@/lib/alerts";

async function flush() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

async function tick(price: number) {
  live.price = price;
  live.at = Math.max(Date.now(), live.at + 1);
  await act(async () => {
    for (const fn of Array.from(live.listeners)) fn();
  });
  await flush();
}

async function mountPane() {
  await act(async () => {
    render(<ALRTPane code="ALRT" />);
  });
  await flush();
}

beforeEach(async () => {
  await clearAlerts();
  live.price = null;
  live.at = 0;
  live.listeners.clear();
  server.list = { evaluatorStatus: "not_running", evaluatorNote: null, rows: [] };
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("ALRT single fire per trigger", () => {
  it("leaves the notification to the server while its evaluator checks the rule's enabled copy", async () => {
    server.list = {
      evaluatorStatus: "running",
      evaluatorNote: null,
      rows: [{ id: "s1", condition: "AAPL.price > 200", enabled: true, cooldown_seconds: 300, last_fired: null }],
    };
    await addAlert({ symbol: "AAPL", field: "price", direction: "above", threshold: 200, server_id: "s1" });
    await mountPane();
    await tick(195);
    await tick(201); // a real edge, but the running server evaluator owns the fire
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("fires from the pane when the evaluator is not running", async () => {
    server.list = {
      evaluatorStatus: "not_running",
      evaluatorNote: null,
      rows: [{ id: "s1", condition: "AAPL.price > 200", enabled: true, cooldown_seconds: 300, last_fired: null }],
    };
    await addAlert({ symbol: "AAPL", field: "price", direction: "above", threshold: 200, server_id: "s1" });
    await mountPane();
    await tick(195);
    await tick(201);
    expect(toast.info).toHaveBeenCalledTimes(1);
  });

  it("fires from the pane when the server copy is disabled", async () => {
    server.list = {
      evaluatorStatus: "running",
      evaluatorNote: null,
      rows: [{ id: "s1", condition: "AAPL.price > 200", enabled: false, cooldown_seconds: 300, last_fired: null }],
    };
    await addAlert({ symbol: "AAPL", field: "price", direction: "above", threshold: 200, server_id: "s1" });
    await mountPane();
    await tick(195);
    await tick(201);
    expect(toast.info).toHaveBeenCalledTimes(1);
  });
});

describe("ALRT server copy per rule", () => {
  it("writes a level rule to the ALRT store and never an indicator monitor", async () => {
    await addAlert({ symbol: "MSFT", field: "price", direction: "below", threshold: 300 });
    await addAlert({
      symbol: "BTC",
      field: "price",
      direction: "below",
      threshold: 30,
      condition: "BTC.RSI(1h) < 30",
      interval_seconds: 60,
    });
    await mountPane();
    await flush();
    const synced = vi.mocked(syncRuleOnce).mock.calls.map(([row]) => row.symbol);
    expect(synced).toEqual(["MSFT"]);
  });
});
