/**
 * IVOL strip read from the seed manifest: the IV method choices and the
 * strike-window default come from `iv_method` options and `strike_window_pct`
 * default in the IVOL seed. Without a manifest the local presets stand in.
 */
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FunctionManifest } from "@/manifest/types";

const mockManifest: { value: FunctionManifest | null } = { value: null };

const EXPIRY = "2026-06-19";

/** A minimal live surface so the pane renders its control strip. */
const payload = {
  data: {
    status: "ok",
    symbol: "AAPL",
    spot: 190,
    source_mode: "live_yfinance",
    surface: [
      { expiry: EXPIRY, strike: 180, moneyness: 0.95, vol: 0.35, option_type: "CALL" },
      { expiry: EXPIRY, strike: 190, moneyness: 1.0, vol: 0.31, option_type: "CALL" },
      { expiry: EXPIRY, strike: 190, moneyness: 1.0, vol: 0.33, option_type: "PUT" },
      { expiry: EXPIRY, strike: 200, moneyness: 1.05, vol: 0.36, option_type: "CALL" },
    ],
    series: [],
    summary: { contracts: 4, expiries: 1, calls: 3, puts: 1, source_mode: "live_yfinance" },
  },
  status: "ok",
  sources: ["yfinance"],
  elapsed_ms: 12,
};

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: "ok",
    data: payload,
    error: null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/manifest/registry", () => ({
  useManifest: () => mockManifest.value,
}));

import { IVOLPane } from "./IVOL";

function seedWith(options: string[], strikeDefault: number): FunctionManifest {
  return {
    code: "IVOL",
    name: "Implied Vol Surface",
    category: "options",
    intent: "test",
    asset_classes: ["option"],
    inputs: [
      {
        name: "iv_method",
        label: "IV method",
        control: "select",
        required: false,
        description: "help",
        options,
        depends_on: [],
      },
    ],
    defaults: { strike_window_pct: strikeDefault, iv_method: "provider" },
  } as unknown as FunctionManifest;
}

afterEach(() => {
  cleanup();
  mockManifest.value = null;
  window.localStorage.clear();
});

describe("IVOL strip from the seed manifest", () => {
  it("offers exactly the IV methods the seed declares", () => {
    mockManifest.value = seedWith(["provider", "newton"], 30);
    render(<IVOLPane code="IVOL" symbol="SPY" />);
    const select = screen.getByLabelText("IV method") as HTMLSelectElement;
    const values = within(select)
      .getAllByRole("option")
      .map((o) => (o as HTMLOptionElement).value);
    expect(values).toEqual(["provider", "newton"]);
  });

  it("uses the local presets when no manifest is loaded", () => {
    mockManifest.value = null;
    render(<IVOLPane code="IVOL" symbol="SPY" />);
    const select = screen.getByLabelText("IV method") as HTMLSelectElement;
    expect(within(select).getAllByRole("option")).toHaveLength(4);
  });
});

describe("IVOL expiry presets and strike windows from the seed", () => {
  const DTE_STORAGE = "showme.ivol.dte-range";

  function withExpiryPresets(): FunctionManifest {
    const base = seedWith(["provider"], 30);
    const dteMax = {
      name: "dte_max",
      label: "DTE max",
      control: "number",
      required: false,
      description: "DTE max",
      options: [30, 90, 365],
      depends_on: [],
    } as unknown as FunctionManifest["inputs"][number];
    return { ...base, inputs: [...base.inputs, dteMax] };
  }

  beforeEach(() => {
    localStorage.removeItem(DTE_STORAGE);
  });

  it("offers All plus the presets the seed's dte_max options imply", () => {
    mockManifest.value = withExpiryPresets();
    render(<IVOLPane code="IVOL" symbol="SPY" />);
    const group = screen.getByLabelText("Expiry range");
    const options = within(group)
      .getAllByRole("radio", { hidden: true })
      .map((o) => o.textContent);
    expect(options).toEqual(["All expiries", "1-30 days", "31-90 days", "91-365 days"]);
  });

  it("keeps a stored preset when the manifest arrives after mount, then selects it", () => {
    localStorage.setItem(DTE_STORAGE, "30");
    mockManifest.value = null;
    const { rerender } = render(<IVOLPane code="IVOL" symbol="SPY" />);
    // Before the seed loads the stored preset is not offered, but it is not overwritten either.
    expect(localStorage.getItem(DTE_STORAGE)).toBe("30");
    mockManifest.value = withExpiryPresets();
    rerender(<IVOLPane code="IVOL" symbol="SPY" />);
    const chosen = within(screen.getByLabelText("Expiry range")).getByText("1-30 days");
    expect(chosen.getAttribute("aria-checked")).toBe("true");
    expect(localStorage.getItem(DTE_STORAGE)).toBe("30");
  });
});
