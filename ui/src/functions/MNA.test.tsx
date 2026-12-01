/**
 * MNA pane — calculator contract tests.
 *
 * Pins: the LBO defaults go to the backend as a valid payload (fractions for
 * percentages); a non-numeric input is named and blocks the request; each tab
 * sends its own analysis; the scanner sends query parameters and shows an
 * honest provider-down state; results render from the backend envelope and the
 * CSV button follows the data.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MNAPane } from "./MNA";

interface MockFn {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown } | undefined;
  error?: Error | null;
}

const mockFn: MockFn = { state: "ok", data: undefined, error: null };
const calls: {
  params?: Record<string, unknown>;
  enabled?: boolean;
  autoRefreshMs?: unknown;
}[] = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: {
    params?: Record<string, unknown>;
    enabled?: boolean;
    autoRefreshMs?: unknown;
  }) => {
    calls.push({
      params: args.params,
      enabled: args.enabled,
      autoRefreshMs: args.autoRefreshMs,
    });
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error ?? null,
      refetch: () => undefined,
    };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    BarChart: () => null,
    Heatmap: () => null,
    TimeSeriesChart: () => null,
  };
});

function lastCall() {
  return calls[calls.length - 1];
}

function lastPayload(): Record<string, unknown> {
  const raw = lastCall().params?.payload;
  return JSON.parse(String(raw)) as Record<string, unknown>;
}

beforeEach(() => {
  calls.length = 0;
  mockFn.state = "ok";
  mockFn.data = undefined;
  mockFn.error = null;
});

afterEach(() => {
  cleanup();
});

describe("MNAPane", () => {
  it("sends the LBO defaults as a valid payload with fractional rates", () => {
    render(<MNAPane code="MNA" />);
    expect(screen.getByText("M&A Toolkit")).toBeTruthy();
    const params = lastCall().params;
    expect(params?.analysis).toBe("lbo");
    const payload = lastPayload();
    expect(payload.entry_ebitda).toBe(100);
    expect(payload.tax_rate).toBeCloseTo(0.25);
    const tranches = payload.tranches as { name: string; rate: number }[];
    expect(tranches[0]).toMatchObject({ name: "Term loan B", rate: 0.08 });
    expect(lastCall().autoRefreshMs).toBe(false);
  });

  it("names a non-numeric input and does not call the backend with it", () => {
    render(<MNAPane code="MNA" />);
    const entry = screen.getByLabelText(/Entry EBITDA/);
    fireEvent.change(entry, { target: { value: "abc" } });
    expect(screen.getByRole("status", { name: "Input problems" }).textContent).toContain(
      "Entry EBITDA: must be a number",
    );
    expect(lastCall().enabled).toBe(false);
  });

  it("switches to the accretion analysis when its tab is chosen", async () => {
    render(<MNAPane code="MNA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Accretion / dilution" }));
    await waitFor(() => expect(lastCall().params?.analysis).toBe("accretion"));
    expect(lastPayload().acquirer_price).toBe(50);
  });

  it("renders LBO returns from the backend envelope and enables CSV", () => {
    mockFn.data = {
      data: {
        status: "ok",
        analysis: "lbo",
        as_of: "2026-11-29T00:00:00+00:00",
        result: {
          sponsor_equity: 60,
          exit: { exit_equity_value: 150, exit_enterprise_value: 160 },
          returns: { moic_x: 2.5, irr: 0.2, hold_years: 5 },
          sources: { sponsor_equity: 60 },
          uses: { purchase_enterprise_value: 800 },
          schedule: [],
          warnings: [],
        },
      },
    };
    render(<MNAPane code="MNA" />);
    expect(screen.getByText("20.0%")).toBeTruthy();
    expect(screen.getByText("2.50x")).toBeTruthy();
    const csv = screen.getByRole("button", {
      name: "Download the table as CSV",
    }) as HTMLButtonElement;
    expect(csv.disabled).toBe(false);
  });

  it("shows the backend reason when an analysis input is invalid", () => {
    mockFn.data = {
      data: {
        status: "input_error",
        analysis: "lbo",
        reason: "tranche 'Senior notes' needs 'amount' or 'x_ebitda'.",
      },
    };
    render(<MNAPane code="MNA" />);
    expect(screen.getByText(/needs 'amount' or 'x_ebitda'/)).toBeTruthy();
  });

  it("sends scanner parameters and shows an honest state when EDGAR is down", async () => {
    mockFn.data = {
      data: {
        status: "provider_unavailable",
        analysis: "deal_scan",
        reason: "sec down",
        rows: [],
      },
    };
    render(<MNAPane code="MNA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Deal scanner" }));
    await waitFor(
      () =>
        expect(lastCall().params).toMatchObject({
          analysis: "deal_scan",
          query: '"merger agreement"',
          limit: 50,
        }),
      { timeout: 2000 },
    );
    expect(lastCall().autoRefreshMs).toBeUndefined();
    expect(screen.getByText("SEC EDGAR is unavailable: sec down")).toBeTruthy();
  });

  it("offers the premium views inside the premium tab", async () => {
    render(<MNAPane code="MNA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Premium & football field" }));
    const views = screen.getByRole("tablist", { name: "Premium views" });
    fireEvent.click(within(views).getByRole("tab", { name: "Simulation" }));
    await waitFor(() => expect(lastCall().params?.analysis).toBe("monte_carlo"));
    expect(lastPayload().seed).toBe(42);
  });
});
