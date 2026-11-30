/**
 * SURF pane — FX forward points grid control (surfac01).
 *
 * The pane asks the backend for the pair x tenor grid by default, switches to the
 * pair x date 3M history on request, and names the keyless rate series per leg.
 * useFunction is mocked; no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

const calls: Array<Record<string, unknown> | undefined> = [];
const byKey: Record<string, { state: string; data: unknown; error: unknown }> = {};

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown>; enabled?: boolean }) => {
    calls.push(args.params);
    if (args.enabled === false)
      return { state: "idle", data: undefined, error: null, refetch: vi.fn() };
    const key = String(args.params?.surface ?? "catalogue");
    const hit = byKey[key] ?? { state: "idle", data: undefined, error: null };
    return { ...hit, refetch: vi.fn() };
  },
}));

vi.mock("@/lib/palette-actions", () => ({
  openFunctionTarget: vi.fn(),
}));

import { SURFPane } from "./SURF";

const FX_ENTRY = {
  id: "fx_forward_points",
  title: "FX forward points (pair x tenor)",
  category: "FX",
  description: "CIP-derived forward points by pair and tenor.",
  views: ["heat", "lines", "table"],
  tier: "computed",
  source: "FRED spot and rates (keyless)",
  function: "SURF",
  needs: null,
};

const FX_PAYLOAD = {
  status: "ok",
  surface: "fx_forward_points",
  title: "CIP forward points (pips, pair x tenor, latest date)",
  unit: "pips",
  surface_grid: {
    x: [0, 1],
    y: [0],
    x_labels: ["1M", "3M"],
    y_labels: ["EURUSD"],
    z: [[null, 1.5]],
  },
  leg_rates: {
    USD: { "1M": { series: "DGS1MO" }, "3M": { series: "DGS3MO" } },
    EUR: { "1M": { series: null }, "3M": { series: "IR3TIB01EZM156N" } },
  },
  summary: { source_mode: "fred", as_of: "2026-11-25", points: 1, cells: 2 },
  missing: [],
};

beforeEach(() => {
  window.localStorage.clear();
  calls.length = 0;
  for (const k of Object.keys(byKey)) delete byKey[k];
  byKey.catalogue = {
    state: "ok",
    data: { data: { summary: {}, methodology: "", surfaces: [FX_ENTRY] } },
    error: null,
  };
  byKey.fx_forward_points = {
    state: "ok",
    data: { data: FX_PAYLOAD, sources: ["fred"] },
    error: null,
  };
});

afterEach(() => {
  cleanup();
});

describe("SURF FX forward points controls", () => {
  it("asks for the pair x tenor grid by default", () => {
    localStorage.setItem("showme.surf.surface", "fx_forward_points");
    render(<SURFPane code="SURF" />);
    expect(calls.filter((c) => c?.surface === "fx_forward_points").at(-1)).toMatchObject({
      surface: "fx_forward_points",
      grid: "tenor",
    });
  });

  it("switches to the pair x date 3M grid from the GRID control", () => {
    localStorage.setItem("showme.surf.surface", "fx_forward_points");
    render(<SURFPane code="SURF" />);
    fireEvent.click(screen.getByText("Pair x date (3M)"));
    expect(calls.filter((c) => c?.surface === "fx_forward_points").at(-1)).toMatchObject({
      grid: "date",
    });
  });

  it("names the FRED series for each leg, with none where a tenor has no keyless rate", () => {
    localStorage.setItem("showme.surf.surface", "fx_forward_points");
    render(<SURFPane code="SURF" />);
    expect(screen.getByText("USD: 1M DGS1MO, 3M DGS3MO")).toBeInTheDocument();
    expect(screen.getByText("EUR: 1M none, 3M IR3TIB01EZM156N")).toBeInTheDocument();
  });
});
