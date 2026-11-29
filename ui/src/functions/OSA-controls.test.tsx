/**
 * OSA controls: the target-day curve is requested only when the user turns the
 * slider on, the template inputs fill strikes from the entered spot and width,
 * and the local strategy library saves and loads a named strategy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { OSAPane } from "./OSA";
import { LIBRARY_KEY } from "./OSA-model";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown } | undefined;
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };
const mockCalls: { params?: Record<string, unknown> } = {};

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args?: { params?: Record<string, unknown> }) => {
    mockCalls.params = args?.params;
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error,
      refetch: vi.fn(),
    };
  },
}));

const ENTERED_CALL_SPREAD = [
  { qty: 1, strike: 100, type: "CALL", expiry: 0.25, vol: 0.25 },
  { qty: -1, strike: 110, type: "CALL", expiry: 0.25, vol: 0.25 },
];

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("showme.osa.legs", JSON.stringify(ENTERED_CALL_SPREAD));
  mockFn.state = "idle";
  mockFn.data = undefined;
  mockFn.error = null;
  mockCalls.params = undefined;
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const okPayload = {
  data: {
    status: "ok",
    spot: 100,
    spot_source: "user_override",
    strategy: "CALL SPREAD",
    rows: [],
    curve: [
      { spot: 80, pnl: -3, payoff: 0 },
      { spot: 100, pnl: -3, payoff: 0 },
      { spot: 120, pnl: 7, payoff: 10 },
    ],
    summary: {
      net_debit: 3,
      max_gain_visible: 7,
      max_loss_visible: -3,
      breakeven_count_visible: 1,
    },
    analytics: {
      as_of: "2026-11-29T10:00:00.000Z",
      source: "black_scholes_formula",
      target_day: { days: null, curve: null, reason: "target day not requested" },
    },
  },
  sources: ["black_scholes_formula"],
  elapsed_ms: 5,
};

describe("OSA target-day control", () => {
  beforeEach(() => {
    mockFn.state = "ok";
    mockFn.data = okPayload;
  });

  it("does not send target_days until the user turns the slider on", () => {
    render(<OSAPane code="OSA" symbol="SPY" />);
    expect(mockCalls.params).not.toHaveProperty("target_days");
    expect(screen.getByText("off")).toBeInTheDocument();
  });

  it("sends the target day once the user turns it on", () => {
    render(<OSAPane code="OSA" symbol="SPY" />);
    fireEvent.click(screen.getByRole("button", { name: "On" }));
    expect(mockCalls.params?.target_days).toBe(0);
  });
});

describe("OSA templates", () => {
  it("refills strikes from the entered spot and width", () => {
    localStorage.setItem("showme.osa.spot_entered", "100");
    localStorage.setItem("showme.osa.width", "5");
    localStorage.setItem("showme.osa.preset", "bullCall");
    render(<OSAPane code="OSA" symbol="SPY" />);
    fireEvent.click(screen.getByRole("button", { name: "Refill strikes" }));
    const legs = JSON.parse(localStorage.getItem("showme.osa.legs") ?? "[]");
    expect(legs.map((l: { strike: number }) => l.strike)).toEqual([100, 105]);
    expect(legs.map((l: { expiry: unknown }) => l.expiry)).toEqual([null, null]);
  });

  it("disables the refill when no width is entered (no strike is invented)", () => {
    localStorage.setItem("showme.osa.spot_entered", "100");
    localStorage.setItem("showme.osa.preset", "bullCall");
    render(<OSAPane code="OSA" symbol="SPY" />);
    expect(screen.getByRole("button", { name: "Refill strikes" })).toBeDisabled();
  });
});

describe("OSA strategy library", () => {
  it("saves the current legs under a name and lists it", () => {
    render(<OSAPane code="OSA" symbol="SPY" />);
    fireEvent.change(screen.getByLabelText("Name for the strategy to save"), {
      target: { value: "My spread" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save strategy" }));
    const stored = JSON.parse(localStorage.getItem(LIBRARY_KEY) ?? "[]");
    expect(stored[0].name).toBe("My spread");
    expect(stored[0].legs).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Load My spread" })).toBeInTheDocument();
  });

  it("deletes a saved strategy", () => {
    localStorage.setItem(
      LIBRARY_KEY,
      JSON.stringify([
        {
          name: "Keep",
          savedAt: "",
          preset: "custom",
          legs: [{ qty: 1, strike: 100, type: "CALL", expiry: null, vol: null }],
        },
      ]),
    );
    render(<OSAPane code="OSA" symbol="SPY" />);
    fireEvent.click(screen.getByRole("button", { name: "Delete Keep" }));
    expect(JSON.parse(localStorage.getItem(LIBRARY_KEY) ?? "[]")).toEqual([]);
  });

  it("loads a saved strategy's legs back into the editor", () => {
    localStorage.setItem(
      LIBRARY_KEY,
      JSON.stringify([
        {
          name: "Straddle A",
          savedAt: "",
          preset: "straddle",
          legs: [{ qty: 1, strike: 50, type: "PUT", expiry: 0.5, vol: 0.4 }],
        },
      ]),
    );
    render(<OSAPane code="OSA" symbol="SPY" />);
    fireEvent.click(screen.getByRole("button", { name: "Load Straddle A" }));
    const legs = JSON.parse(localStorage.getItem("showme.osa.legs") ?? "[]");
    expect(legs).toEqual([{ qty: 1, strike: 50, type: "PUT", expiry: 0.5, vol: 0.4 }]);
  });

  it("says a delete is session-only when browser storage refuses the write", () => {
    localStorage.setItem(
      LIBRARY_KEY,
      JSON.stringify([
        {
          name: "Keep",
          savedAt: "",
          preset: "custom",
          legs: [{ qty: 1, strike: 100, type: "CALL", expiry: null, vol: null }],
        },
      ]),
    );
    // Only the library key fails; the page's own persisted controls still write.
    const realSetItem = window.localStorage.setItem.bind(window.localStorage);
    const setItem = vi.spyOn(window.localStorage, "setItem").mockImplementation((k, v) => {
      if (k === LIBRARY_KEY) throw new Error("quota");
      realSetItem(k, v);
    });
    try {
      render(<OSAPane code="OSA" symbol="SPY" />);
      fireEvent.click(screen.getByRole("button", { name: "Delete Keep" }));
      expect(screen.getByRole("status").textContent).toMatch(/session only/);
      expect(screen.queryByRole("button", { name: "Load Keep" })).toBeNull();
    } finally {
      setItem.mockRestore();
    }
  });
});
