/**
 * One server copy per rule and one fire per trigger (ALRT monitors + ALRT server store).
 */
import { describe, expect, it } from "vitest";
import type { AlertRow } from "./alerts";
import type { ServerAlertList } from "./alerts-server";
import { isClientOnlyRule, serverFiresRule, syncsToAlertServer } from "./alert-sync-policy";

function row(over: Partial<AlertRow> = {}): AlertRow {
  return {
    id: "r1",
    symbol: "AAPL",
    field: "price",
    direction: "above",
    threshold: 200,
    created_at: "2026-11-30T00:00:00Z",
    fired_count: 0,
    active: true,
    ...over,
  };
}

function list(over: Partial<ServerAlertList> = {}): ServerAlertList {
  return {
    evaluatorStatus: "running",
    evaluatorNote: null,
    rows: [{ id: "s1", condition: "AAPL.price > 200", enabled: true, cooldown_seconds: 300, last_fired: null }],
    ...over,
  };
}

describe("which server copy owns a rule", () => {
  it("writes a price level rule to the ALRT server store", () => {
    expect(syncsToAlertServer(row())).toBe(true);
    expect(syncsToAlertServer(row({ direction: "cross_down" }))).toBe(true);
    expect(isClientOnlyRule(row())).toBe(false);
  });

  it("never writes an indicator monitor to the ALRT store: it is synced as a monitor", () => {
    const monitor = row({ symbol: "BTC", condition: "BTC.RSI(1h) < 30", direction: "below", threshold: 30 });
    expect(syncsToAlertServer(monitor)).toBe(false);
    expect(isClientOnlyRule(monitor)).toBe(false);
  });

  it("counts a level the server cannot express as client-only", () => {
    const bad = row({ threshold: Number.NaN });
    expect(syncsToAlertServer(bad)).toBe(false);
    expect(isClientOnlyRule(bad)).toBe(true);
  });
});

describe("who fires a triggered rule", () => {
  it("leaves the fire to the server while its enabled copy is evaluated by a running evaluator", () => {
    expect(serverFiresRule(row({ server_id: "s1" }), list())).toBe(true);
  });

  it("fires from the pane when the rule has no server copy", () => {
    expect(serverFiresRule(row(), list())).toBe(false);
  });

  it("fires from the pane when the evaluator is not running or its state is unknown", () => {
    expect(serverFiresRule(row({ server_id: "s1" }), list({ evaluatorStatus: "not_running" }))).toBe(false);
    expect(serverFiresRule(row({ server_id: "s1" }), list({ evaluatorStatus: "unknown" }))).toBe(false);
    expect(serverFiresRule(row({ server_id: "s1" }), null)).toBe(false);
  });

  it("fires from the pane when the server copy is disabled or missing from the server list", () => {
    const disabled = list({ rows: [{ id: "s1", condition: "x", enabled: false, cooldown_seconds: 300, last_fired: null }] });
    expect(serverFiresRule(row({ server_id: "s1" }), disabled)).toBe(false);
    expect(serverFiresRule(row({ server_id: "s9" }), list())).toBe(false);
  });
});
