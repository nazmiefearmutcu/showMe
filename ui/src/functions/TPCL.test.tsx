/**
 * TPCL pane — blank inputs are omitted (never defaulted in the UI), a missing input is named, and an
 * ok payload shows the formulas and the assumption label for pass-through.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TPCLPane, buildTpclParams } from "./TPCL";
import type { TpclPayload } from "./TPCL";

const mock: { data?: { data?: TpclPayload } | undefined; state: "ok" | "idle" } = {
  data: undefined,
  state: "idle",
};
let lastParams: Record<string, unknown> | undefined;

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown> }) => {
    lastParams = args.params;
    return { state: mock.state, data: mock.data, error: undefined, refetch: vi.fn() };
  },
}));

afterEach(() => {
  cleanup();
  mock.data = undefined;
  mock.state = "idle";
  lastParams = undefined;
});

describe("buildTpclParams", () => {
  it("omits blank fields so the server names what is missing instead of a default", () => {
    expect(
      buildTpclParams({
        importValue: "1000000",
        tariff: "10",
        elasticity: "",
        passThrough: "",
      }),
    ).toEqual({
      import_value_usd: 1000000,
      tariff_pct: 10,
    });
  });

  it("passes numeric pass-through through", () => {
    expect(
      buildTpclParams({
        importValue: "1",
        tariff: "2",
        elasticity: "1.5",
        passThrough: "0.8",
      }).pass_through,
    ).toBe(0.8);
  });
});

describe("TPCLPane", () => {
  it("states the as-of time of the calculation in the footer, and an em dash when unknown", () => {
    mock.state = "ok";
    mock.data = {
      data: {
        status: "needs_input",
        as_of_fetch: "2026-11-29T12:00:00+00:00",
        reason: "Set elasticity.",
        missing: ["elasticity"],
      },
    };
    const { unmount } = render(<TPCLPane code="TPCL" />);
    expect(screen.getByText(/2026-11-29 12:00 UTC/)).toBeTruthy();
    unmount();
    mock.data = undefined;
    render(<TPCLPane code="TPCL" />);
    expect(screen.getByText("as of").closest("div")?.textContent).toContain("—");
  });

  it("names the missing elasticity and shows no result", () => {
    mock.state = "ok";
    mock.data = {
      data: {
        status: "needs_input",
        reason: "Set elasticity. No default value is assumed for these inputs.",
        missing: ["elasticity"],
      },
    };
    render(<TPCLPane code="TPCL" />);
    expect(screen.getByRole("status").textContent).toContain("elasticity");
    expect(screen.queryByLabelText("Tariff results")).toBeNull();
  });

  it("shows the revenue, the loss, the assumption label and the formulas for an ok payload", () => {
    mock.state = "ok";
    mock.data = {
      data: {
        status: "ok",
        inputs: [
          { key: "import_value_usd", value: 1000000, source: "user" },
          { key: "pass_through", value: 1, source: "assumption" },
        ],
        scenario: {
          tariff_pct: 10,
          imports_before_usd: 1000000,
          imports_after_usd: 850000,
          import_change_pct: -15,
          domestic_price_rise_pct: 10,
          tariff_revenue_usd: 85000,
          deadweight_loss_usd: 7500,
          clamped: false,
        },
        removal: {
          tariff_pct: 0,
          imports_before_usd: 1000000,
          imports_after_usd: 1000000,
          import_change_pct: 0,
          domestic_price_rise_pct: 0,
          tariff_revenue_usd: 0,
          deadweight_loss_usd: 0,
          clamped: false,
        },
        barrier_removal_efficiency_gain_usd: 7500,
        grid: [],
        grid_axes: { tariff_pct: [10], elasticity: [1.5] },
        formulas: ["Deadweight loss: DWL = 0.5 * t * (M0 - M1)"],
      },
    };
    render(<TPCLPane code="TPCL" />);
    const results = screen.getByLabelText("Tariff results");
    expect(results.textContent).toContain("$85,000");
    expect(results.textContent).toContain("$7,500");
    expect(screen.getByText("assumption")).toBeTruthy();
    expect(screen.getByText(/DWL = 0.5/)).toBeTruthy();
  });

  it("rejects a non-numeric import value before the request", () => {
    render(<TPCLPane code="TPCL" />);
    fireEvent.change(screen.getByLabelText("Import value (USD)"), {
      target: { value: "abc" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Calculate" }));
    expect(screen.getByRole("alert").textContent).toMatch(/Import value must be a number/);
    expect(lastParams).toEqual({});
  });
});
