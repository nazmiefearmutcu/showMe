/**
 * BGAS and NGAS — Basis and EIA views (macro06).
 *
 * Pins, for both panes (they share one body):
 *  - the Spot tab stays the default and the Basis and EIA tabs appear beside it;
 *  - the basis query runs only on the Basis tab and, without EIA_API_KEY, the view names
 *    the missing key and draws no chart;
 *  - with a key the basis view shows the latest basis and its chart;
 *  - the EIA tab reads a DEXP preset, selects Henry Hub, WTI or storage, shows the last
 *    update line, and states a missing key.
 *
 * useFunction is mocked per code and per view, so each query keeps its own state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

interface Slot {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; elapsed_ms?: number };
  error?: Error | null;
}

const slots: { spot: Slot; basis: Slot; eia: Slot } = {
  spot: { state: "idle" },
  basis: { state: "idle" },
  eia: { state: "idle" },
};
const calls: { code: string; params?: Record<string, unknown>; enabled?: boolean }[] = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: {
    code: string;
    params?: Record<string, unknown>;
    enabled?: boolean;
  }) => {
    calls.push(args);
    const slot =
      args.code === "DEXP"
        ? slots.eia
        : args.params?.view === "basis"
          ? slots.basis
          : slots.spot;
    return {
      state: slot.state,
      data: slot.data,
      error: slot.error ?? null,
      refetch: vi.fn(),
    };
  },
}));

import { BGASPane } from "./BGAS";
import { NGASPane } from "./NGAS";

const SPOT_OK: Slot = {
  state: "ok",
  data: {
    data: {
      status: "ok",
      source_mode: "live_yfinance",
      rows: [
        {
          symbol: "NG=F",
          name: "Henry Hub Natural Gas",
          unit: "USD/MMBtu",
          last: 3.1,
          prev: 3.0,
          change: 0.1,
          change_pct: 3.33,
          as_of: "2026-11-27",
        },
      ],
      history: [],
    },
    sources: ["yfinance"],
  },
};

function lastCall(code: string, predicate: (c: (typeof calls)[number]) => boolean) {
  const found = calls.filter((c) => c.code === code && predicate(c));
  return found[found.length - 1];
}

beforeEach(() => {
  window.localStorage.clear();
  calls.length = 0;
  slots.spot = SPOT_OK;
  slots.basis = { state: "idle" };
  slots.eia = { state: "idle" };
});

afterEach(() => cleanup());

describe.each([
  ["BGAS", BGASPane],
  ["NGAS", NGASPane],
] as const)("%s natural gas views", (code, Pane) => {
  it("keeps Spot as the default tab and adds Basis and EIA beside it", () => {
    render(<Pane code={code} symbol="NG=F" />);
    expect(screen.getByRole("tab", { name: "Spot" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(screen.getByRole("tab", { name: "Basis" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "EIA" })).toBeTruthy();
    expect(screen.getAllByText("NG=F").length).toBeGreaterThan(0);
    // The basis and EIA queries stay off until their tab is open.
    expect(lastCall(code, (c) => c.params?.view === "basis")?.enabled).toBe(false);
    expect(lastCall("DEXP", () => true)?.enabled).toBe(false);
  });

  it("names the missing EIA_API_KEY on the basis tab and draws no chart", () => {
    slots.basis = {
      state: "ok",
      data: {
        data: {
          status: "needs_eia_key",
          reason: "EIA_API_KEY is not set. The basis needs the EIA Henry Hub spot series.",
          basis_rows: [],
        },
        sources: [],
      },
    };
    render(<Pane code={code} symbol="NG=F" />);
    fireEvent.click(screen.getByRole("tab", { name: "Basis" }));
    expect(screen.getByText("Needs EIA_API_KEY")).toBeTruthy();
    expect(screen.getByText(/The basis needs the EIA Henry Hub spot series/)).toBeTruthy();
    expect(screen.queryByTestId(`${code.toLowerCase()}-basis-view`)).toBeNull();
    expect(lastCall(code, (c) => c.params?.view === "basis")?.enabled).toBe(true);
  });

  it("shows the latest basis and its chart when the EIA key is set", () => {
    slots.basis = {
      state: "ok",
      data: {
        data: {
          status: "ok",
          basis_rows: [
            { date: "2026-11-24", futures: 3.5, spot: 3.0, basis: 0.5 },
            { date: "2026-11-25", futures: 3.6, spot: 3.2, basis: 0.4 },
            { date: "2026-11-26", futures: 3.7, spot: 3.1, basis: 0.6 },
          ],
          basis_as_of: "2026-11-26",
          futures_as_of: "2026-11-26",
          spot_as_of: "2026-11-26",
        },
        sources: ["yfinance", "eia"],
      },
    };
    render(<Pane code={code} symbol="NG=F" />);
    fireEvent.click(screen.getByRole("tab", { name: "Basis" }));
    const view = screen.getByTestId(`${code.toLowerCase()}-basis-view`);
    expect(view.textContent).toContain("Latest basis");
    expect(view.textContent).toContain("+0.6");
    expect(view.textContent).toContain("NG=F minus Henry Hub spot");
  });

  it("says the basis is unavailable when the providers fail", () => {
    slots.basis = {
      state: "ok",
      data: {
        data: { status: "provider_unavailable", reason: "eia: timeout", basis_rows: [] },
        sources: [],
      },
    };
    render(<Pane code={code} symbol="NG=F" />);
    fireEvent.click(screen.getByRole("tab", { name: "Basis" }));
    expect(screen.getByText("Basis unavailable")).toBeTruthy();
    expect(screen.getByText("eia: timeout")).toBeTruthy();
  });

  it("reads the EIA Henry Hub preset by default and states a missing key", () => {
    slots.eia = {
      state: "ok",
      data: {
        data: {
          // The real DEXP envelope for a missing key (dexp.py _state): the status is
          // provider_unavailable and the finer reason is data_state.
          status: "provider_unavailable",
          data_state: "key_missing",
          reason: "EIA needs a free API key in EIA_API_KEY",
        },
        sources: [],
      },
    };
    render(<Pane code={code} symbol="NG=F" />);
    fireEvent.click(screen.getByRole("tab", { name: "EIA" }));
    expect(lastCall("DEXP", () => true)?.params).toMatchObject({
      mode: "fetch",
      preset: "eia-henry-hub",
    });
    expect(screen.getByText("Needs EIA_API_KEY")).toBeTruthy();
    expect(screen.getByText("EIA needs a free API key in EIA_API_KEY")).toBeTruthy();
  });

  it("switches to the storage series and shows its last update", () => {
    slots.eia = {
      state: "ok",
      data: {
        data: {
          status: "ok",
          as_of: "2026-11-14",
          source: "EIA",
          window_start: "2021-11-27",
          series: {
            title: "Working gas in storage, Lower 48",
            unit: "Bcf",
            observations: [
              { date: "2026-11-07", value: 3900 },
              { date: "2026-11-14", value: 3950 },
            ],
          },
        },
        sources: ["eia"],
      },
    };
    render(<Pane code={code} symbol="NG=F" />);
    fireEvent.click(screen.getByRole("tab", { name: "EIA" }));
    fireEvent.click(screen.getByRole("button", { name: "Storage" }));
    expect(lastCall("DEXP", () => true)?.params).toMatchObject({
      preset: "eia-gas-storage",
    });
    const view = screen.getByTestId("gas-eia-view");
    expect(view.textContent).toContain("Last update: 2026-11-14");
    expect(view.textContent).toContain("Working gas in storage, Lower 48");
  });
});

describe("BGAS basis is NG=F only", () => {
  it("does not query the NG=F basis for another BGAS contract", () => {
    render(<BGASPane code="BGAS" symbol="CL=F" />);
    fireEvent.click(screen.getByRole("tab", { name: "Basis" }));
    // The basis is NG=F minus Henry Hub spot; labelling it with CL=F would be wrong.
    expect(lastCall("BGAS", (c) => c.params?.view === "basis")?.enabled).toBe(false);
    expect(screen.queryByTestId("gas-basis-loading")).toBeNull();
  });
});
