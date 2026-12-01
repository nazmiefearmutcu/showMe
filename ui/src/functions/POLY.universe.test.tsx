/**
 * POLY full-universe state notice: scanning, ready (complete and capped), stale and failed.
 * The notice names the as-of time and never shows a fabricated count.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { POLYPane } from "./POLY";

const { mockState } = vi.hoisted(() => ({
  mockState: {
    state: "ok" as "idle" | "loading" | "ok" | "error",
    data: undefined as unknown,
    error: null as Error | null,
  },
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockState.state,
    data: mockState.data,
    error: mockState.error,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => 0,
}));

function payload(
  universe: Record<string, unknown> | null,
  extra: Record<string, unknown> = {},
) {
  return {
    data: {
      status: "ok",
      data_mode: "delayed_reference",
      exchange: "polymarket",
      mode: "markets",
      sort: "volume",
      offset: 0,
      limit: 20,
      total: 250,
      total_is_lower_bound: false,
      has_more: false,
      liquidity_floor_removed: 0,
      min_liquidity_usd: 0,
      tags: [],
      rows: [],
      markets: [],
      universe,
      as_of: "2026-11-29T10:00:00+00:00",
      ...extra,
    },
    sources: ["polymarket"],
    warnings: [],
  };
}

function setPayload(
  universe: Record<string, unknown> | null,
  extra: Record<string, unknown> = {},
) {
  mockState.state = "ok";
  mockState.data = payload(universe, extra);
}

beforeEach(() => {
  window.localStorage.clear();
  mockState.error = null;
});

afterEach(() => {
  cleanup();
});

describe("POLY full-universe notice", () => {
  it("says the scan is in progress and that totals read the window", () => {
    setPayload({ state: "scanning", as_of: null, complete: false, rows: 0, ttl_s: 900 });
    render(<POLYPane code="POLY" />);
    const notice = screen.getByTestId("poly-universe");
    expect(notice.textContent).toMatch(/Full-universe scan in progress/);
    expect(notice.textContent).toMatch(/scan window/);
  });

  it("states the market count, as-of time and 15-minute cadence once complete", () => {
    setPayload({
      state: "ready",
      as_of: "2026-11-29T09:30:00+00:00",
      complete: true,
      rows: 250,
      ttl_s: 900,
      pages: 3,
    });
    render(<POLYPane code="POLY" />);
    const text = screen.getByTestId("poly-universe").textContent ?? "";
    expect(text).toMatch(/Full universe: 250 markets as of 2026-11-29 09:30 UTC/);
    expect(text).toMatch(/refreshed every 15 minutes/);
  });

  it("marks a capped universe as a lower bound", () => {
    setPayload({
      state: "ready",
      as_of: "2026-11-29T09:30:00+00:00",
      complete: false,
      rows: 10000,
      ttl_s: 900,
    });
    render(<POLYPane code="POLY" />);
    expect(screen.getByTestId("poly-universe").textContent).toMatch(
      /capped at 10,000 markets/,
    );
  });

  it("keeps the last snapshot and names the error when a refresh failed", () => {
    setPayload({
      state: "stale",
      as_of: "2026-11-29T09:30:00+00:00",
      complete: true,
      rows: 250,
      error: "gamma: 503",
      ttl_s: 900,
    });
    render(<POLYPane code="POLY" />);
    const text = screen.getByTestId("poly-universe").textContent ?? "";
    expect(text).toMatch(/Refresh failed \(gamma: 503\)/);
    expect(text).toMatch(/as of 2026-11-29 09:30 UTC/);
  });

  it("names a failed first pass and falls back to the window", () => {
    setPayload({
      state: "failed",
      as_of: null,
      complete: false,
      rows: 0,
      error: "timeout",
      ttl_s: 900,
    });
    render(<POLYPane code="POLY" />);
    expect(screen.getByTestId("poly-universe").textContent).toMatch(
      /Full-universe scan failed \(timeout\)/,
    );
  });

  it("shows no universe notice for topic, events or Kalshi payloads", () => {
    setPayload(null);
    render(<POLYPane code="POLY" />);
    expect(screen.queryByTestId("poly-universe")).toBeNull();
  });
});
