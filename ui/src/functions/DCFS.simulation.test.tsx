/**
 * DCFS seeded simulation band.
 *
 * Pins: the band sends the seed, the draw count and the growth spread with the
 * DCFS call; it shows the seed, the draw count and the percentiles from the backend
 * payload; a band that is not applicable shows its reason, never a fabricated range.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { DCFSPane } from "./DCFS";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; warnings?: string[] } | undefined;
}

const mockFn: MockFnState = { state: "ok", data: undefined };
const lastArgs: { params?: Record<string, unknown> }[] = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown> }) => {
    lastArgs.push(args);
    return { state: mockFn.state, data: mockFn.data, error: null, refetch: vi.fn() };
  },
}));

vi.mock("@/lib/market-data", () => ({
  useLiveQuote: () => ({ price: 250, transportState: "ok", stale: false, loading: false }),
}));

const histogramProps: {
  current: { values: number[]; refLines?: { label: string; value: number }[] } | null;
} = {
  current: null,
};
vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    Histogram: (props: {
      values: number[];
      refLines?: { label: string; value: number }[];
    }) => {
      histogramProps.current = props;
      return <div data-testid="histogram-stub">{`draws ${props.values.length}`}</div>;
    },
  };
});

function lastParams(): Record<string, unknown> {
  return lastArgs[lastArgs.length - 1]?.params ?? {};
}

const SIM_OK = {
  status: "ok",
  label:
    "Seeded Monte Carlo over stage-1 growth; a simulation of the assumption, not a forecast.",
  seed: 42,
  samples: 4,
  growth_sd: 0.02,
  growth_sd_source: "input",
  percentiles: { p5: 80, p25: 95, p50: 110, p75: 125, p95: 150 },
  probability_value_positive: 1,
  samples_per_share: [80, 95, 110, 150],
};

function okPayload(simulation: unknown) {
  return {
    status: "ok",
    base_fair_value: 110,
    wacc_range: [],
    g_range: [],
    grid: [],
    tornado: [],
    simulation,
    assumptions: {},
  };
}

beforeEach(() => {
  lastArgs.length = 0;
  histogramProps.current = null;
  localStorage.clear();
  mockFn.state = "ok";
});

afterEach(() => {
  cleanup();
});

describe("DCFS simulated band", () => {
  it("sends the seed, the draw count and the growth spread with the DCFS call", () => {
    mockFn.data = { data: okPayload(SIM_OK) };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    expect(lastParams()).toMatchObject({
      mc_seed: 42,
      mc_samples: 2000,
      mc_growth_sd: 0.02,
    });
  });

  it("shows the seed, draw count and percentile values from the payload", () => {
    mockFn.data = { data: okPayload(SIM_OK) };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    const band = screen.getByRole("region", { name: "DCFS simulated band" });
    expect(within(band).getByText(/Seed 42 · 4 draws · growth σ 2\.0%/)).toBeTruthy();
    expect(within(band).getByLabelText("P5 value per share").textContent).toContain(
      "$80.00",
    );
    expect(within(band).getByLabelText("P95 value per share").textContent).toContain(
      "$150.00",
    );
    expect(within(band).getByText("100%")).toBeTruthy();
  });

  it("passes the draws to the histogram with the base value and percentile reference lines", () => {
    mockFn.data = { data: okPayload(SIM_OK) };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    expect(histogramProps.current?.values).toEqual([80, 95, 110, 150]);
    const labels = (histogramProps.current?.refLines ?? []).map((r) => r.label);
    expect(labels).toEqual(expect.arrayContaining(["P5", "P50", "P95", "Base"]));
  });

  it("shows the backend reason for a band that is not applicable, with no range", () => {
    mockFn.data = {
      data: okPayload({
        ...SIM_OK,
        status: "not_applicable",
        reason: "The starting FCFE is not positive, so a per-share band is not defined.",
        percentiles: null,
        samples_per_share: null,
      }),
    };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    const band = screen.getByRole("region", { name: "DCFS simulated band" });
    expect(within(band).getByText(/starting FCFE is not positive/)).toBeTruthy();
    expect(within(band).queryByLabelText("P50 value per share")).toBeNull();
    expect(screen.queryByTestId("histogram-stub")).toBeNull();
  });

  it("offers the draw counts and the growth spread control in the band", () => {
    mockFn.data = { data: okPayload(SIM_OK) };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    const band = screen.getByRole("region", { name: "DCFS simulated band" });
    fireEvent.click(
      within(within(band).getByLabelText("Simulation draws")).getByRole("button", {
        name: "5k",
      }),
    );
    expect(lastParams()).toMatchObject({ mc_samples: 5000 });
    expect(
      within(band).getByLabelText("Growth spread for the simulation band"),
    ).toBeTruthy();
  });

  it("sends no margin inputs until a base FCFE margin is set", () => {
    mockFn.data = { data: okPayload(SIM_OK) };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    expect(lastParams()).not.toHaveProperty("margin_base");
    expect(lastParams()).not.toHaveProperty("mc_margin_sd");
  });

  it("sends the base margin and margin spread with the DCFS call when set", () => {
    localStorage.setItem("showme.dcfs.marginBase", "0.25");
    localStorage.setItem("showme.dcfs.mcMarginSd", "0.03");
    mockFn.data = { data: okPayload(SIM_OK) };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    expect(lastParams()).toMatchObject({ margin_base: 0.25, mc_margin_sd: 0.03 });
  });

  it("offers the base margin and margin spread controls in the band", () => {
    mockFn.data = { data: okPayload(SIM_OK) };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    const band = screen.getByRole("region", { name: "DCFS simulated band" });
    expect(
      within(band).getByLabelText("Base FCFE margin for the simulation band"),
    ).toBeTruthy();
    expect(within(band).getByLabelText("Margin spread for the simulation band")).toBeTruthy();
  });

  it("states the margin base and spread with their source when margin is sampled", () => {
    mockFn.data = {
      data: okPayload({
        ...SIM_OK,
        label:
          "Seeded Monte Carlo over stage-1 growth and margin; a simulation of the assumptions, not a forecast.",
        dimensions: ["growth", "margin"],
        margin_sampled: true,
        margin_base: 0.25,
        margin_mean: 0.25,
        margin_sd: 0.03,
        margin_sd_source: "input",
      }),
    };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    const band = screen.getByRole("region", { name: "DCFS simulated band" });
    expect(
      within(band).getByText(/margin base 25\.0% · margin σ 3\.0% \(set here\)/),
    ).toBeTruthy();
    expect(within(band).getByText(/growth and margin assumptions/)).toBeTruthy();
  });

  it("sends the margin mean with the margin band only when it is set", () => {
    localStorage.setItem("showme.dcfs.marginBase", "0.25");
    localStorage.setItem("showme.dcfs.mcMarginMean", "0.2");
    mockFn.data = { data: okPayload(SIM_OK) };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    expect(lastParams()).toMatchObject({ margin_base: 0.25, mc_margin_mean: 0.2 });
  });

  it("omits the margin mean while it is left on the base margin", () => {
    localStorage.setItem("showme.dcfs.marginBase", "0.25");
    mockFn.data = { data: okPayload(SIM_OK) };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    expect(lastParams()).toHaveProperty("margin_base", 0.25);
    expect(lastParams()).not.toHaveProperty("mc_margin_mean");
  });

  it("does not send a margin mean when no base margin is entered", () => {
    localStorage.setItem("showme.dcfs.mcMarginMean", "0.2");
    mockFn.data = { data: okPayload(SIM_OK) };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    expect(lastParams()).not.toHaveProperty("mc_margin_mean");
    expect(lastParams()).not.toHaveProperty("margin_base");
  });

  it("offers a margin mean control that shows the base margin until it is set", () => {
    localStorage.setItem("showme.dcfs.marginBase", "0.25");
    mockFn.data = { data: okPayload(SIM_OK) };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    const band = screen.getByRole("region", { name: "DCFS simulated band" });
    const input = within(band).getByLabelText(
      "Margin mean for the simulation band",
    ) as HTMLInputElement;
    expect(input.value).toBe("0.25");
  });

  it("commits a typed margin mean, persists it and sends it with the next call", () => {
    localStorage.setItem("showme.dcfs.marginBase", "0.25");
    mockFn.data = { data: okPayload(SIM_OK) };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    const band = screen.getByRole("region", { name: "DCFS simulated band" });
    const input = within(band).getByLabelText("Margin mean for the simulation band");
    fireEvent.change(input, { target: { value: "0.18" } });
    fireEvent.blur(input);
    expect(lastParams()).toMatchObject({ margin_base: 0.25, mc_margin_mean: 0.18 });
    expect(localStorage.getItem("showme.dcfs.mcMarginMean")).toBe("0.18");
  });

  it("clearing the margin mean returns to the base margin instead of a zero centre", () => {
    localStorage.setItem("showme.dcfs.marginBase", "0.25");
    localStorage.setItem("showme.dcfs.mcMarginMean", "0.2");
    mockFn.data = { data: okPayload(SIM_OK) };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    const band = screen.getByRole("region", { name: "DCFS simulated band" });
    const input = within(band).getByLabelText(
      "Margin mean for the simulation band",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    expect(localStorage.getItem("showme.dcfs.mcMarginMean")).toBe("");
    expect(input.value).toBe("0.25");
    expect(lastParams()).not.toHaveProperty("mc_margin_mean");
    expect(lastParams()).toHaveProperty("margin_base", 0.25);
  });

  it("typing the base margin as the centre keeps the centre following the base", () => {
    localStorage.setItem("showme.dcfs.marginBase", "0.25");
    localStorage.setItem("showme.dcfs.mcMarginMean", "0.2");
    mockFn.data = { data: okPayload(SIM_OK) };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    const band = screen.getByRole("region", { name: "DCFS simulated band" });
    const input = within(band).getByLabelText(
      "Margin mean for the simulation band",
    ) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "0.25" } });
    fireEvent.blur(input);
    expect(localStorage.getItem("showme.dcfs.mcMarginMean")).toBe("");
    expect(lastParams()).not.toHaveProperty("mc_margin_mean");
  });

  it("states the margin mean and whether it was set here in the band caption", () => {
    localStorage.setItem("showme.dcfs.marginBase", "0.25");
    localStorage.setItem("showme.dcfs.mcMarginMean", "0.2");
    mockFn.data = {
      data: okPayload({
        ...SIM_OK,
        margin_sampled: true,
        margin_base: 0.25,
        margin_mean: 0.2,
        margin_sd: 0,
        margin_sd_source: "default",
      }),
    };
    render(<DCFSPane code="DCFS" symbol="AAPL" />);
    const band = screen.getByRole("region", { name: "DCFS simulated band" });
    expect(within(band).getByText(/margin mean 20\.0% \(set here\)/)).toBeTruthy();
  });
});
