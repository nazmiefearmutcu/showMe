/**
 * SWQ pane: read-only swap quote honesty states.
 *
 * Pins:
 *  - the default SOL to USDC preview is requested on open, with the slippage in bps;
 *  - a pair with no route is "No route", never a zero-output quote;
 *  - a non-positive amount is rejected in the form before any request;
 *  - the pane states that nothing is signed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SWQPane } from "./SWQ";

const { mockState, useFunctionSpy } = vi.hoisted(() => ({
  mockState: {
    state: "ok" as "idle" | "loading" | "ok" | "error",
    data: undefined as unknown,
    error: null as Error | null,
  },
  useFunctionSpy: vi.fn(),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: unknown) => {
    useFunctionSpy(args);
    return {
      state: mockState.state,
      data: mockState.data,
      error: mockState.error,
      refetch: vi.fn(),
    };
  },
}));

function quotePayload() {
  return {
    data: {
      status: "ok",
      data_mode: "delayed_reference",
      as_of: "2026-11-29T10:00:00+00:00",
      source: "jupiter_lite_api",
      slippage_bps: 50,
      read_only: true,
      quote: {
        out_amount: 2.5,
        min_received: 2.4875,
        implied_rate: 2.5,
        price_impact_pct: 0.02,
        route: [
          { label: "Venue A", percent: 70, in_amount: 0.7, out_amount: 1.75 },
          { label: "Venue B", percent: 30, in_amount: 0.3, out_amount: 0.75 },
        ],
      },
    },
    sources: ["jupiter_lite_api"],
    warnings: [],
  };
}

describe("SWQ pane", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockState.state = "ok";
    mockState.data = quotePayload();
    mockState.error = null;
    useFunctionSpy.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("requests the default preview on open with the slippage in basis points", () => {
    render(<SWQPane code="SWQ" />);
    const first = useFunctionSpy.mock.calls[0][0] as {
      params: Record<string, unknown>;
      enabled: boolean;
    };
    expect(first.enabled).toBe(true);
    expect(first.params).toMatchObject({ amount: 1, slippage_bps: "50" });
    expect(first.params.from_mint).toBeTypeOf("string");
  });

  it("shows the estimate, the minimum received and the route legs", () => {
    render(<SWQPane code="SWQ" />);
    expect(screen.getByText("You receive (est.)")).toBeTruthy();
    expect(screen.getAllByText("2.5").length).toBeGreaterThan(0);
    expect(screen.getAllByText("2.4875").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Venue A").length).toBeGreaterThan(0);
    expect(screen.getAllByText("70%").length).toBeGreaterThan(0);
  });

  it("re-runs the applied preview at once when the slippage changes", () => {
    render(<SWQPane code="SWQ" />);
    fireEvent.click(screen.getByText("1%"));
    const last = useFunctionSpy.mock.calls.at(-1)?.[0] as { params: Record<string, unknown> };
    expect(last.params).toMatchObject({ amount: 1, slippage_bps: "100" });
  });

  it("says that nothing is signed", () => {
    render(<SWQPane code="SWQ" />);
    expect(screen.getAllByText(/Nothing is signed/).length).toBeGreaterThan(0);
  });

  it("reports a pair with no route as no route, not as a quote", () => {
    mockState.data = {
      data: {
        status: "empty",
        reason: "No swap route: COULD_NOT_FIND_ANY_ROUTE",
        quote: null,
      },
      sources: [],
      warnings: [],
    };
    render(<SWQPane code="SWQ" />);
    expect(screen.getByText("No route")).toBeTruthy();
    expect(screen.queryByText("You receive (est.)")).toBeNull();
  });

  it("rejects a non-positive amount before requesting a quote", () => {
    render(<SWQPane code="SWQ" />);
    const before = useFunctionSpy.mock.calls.length;
    fireEvent.change(screen.getByLabelText("Amount"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview quote" }));
    expect(screen.getByRole("alert").textContent).toContain("positive amount");
    const lastParams = useFunctionSpy.mock.calls[
      useFunctionSpy.mock.calls.length - 1
    ][0] as {
      params: Record<string, unknown>;
    };
    expect(useFunctionSpy.mock.calls.length).toBeGreaterThanOrEqual(before);
    expect(lastParams.params.amount).toBe(1);
  });
});

describe("SWQ token picker", () => {
  it("picks common tokens by symbol and still accepts a custom mint", () => {
    render(<SWQPane code="SWQ" />);
    const pay = screen.getByRole("combobox", { name: "You pay token" });
    expect((pay as HTMLSelectElement).value).toBe("So11111111111111111111111111111111111111112");
    fireEvent.change(pay, { target: { value: "__custom__" } });
    const custom = screen.getByRole("textbox", { name: "You pay mint" });
    fireEvent.change(custom, { target: { value: "MyMint111" } });
    expect((custom as HTMLInputElement).value).toBe("MyMint111");
  });
});

