import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sidecar = vi.hoisted(() => ({
  fetch: vi.fn(),
}));

vi.mock("@/lib/sidecar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sidecar")>();
  return { ...actual, sidecarFetch: sidecar.fetch };
});

const surfaceProps = vi.hoisted(() => ({ current: [] as Array<Record<string, unknown>> }));
const csvCalls = vi.hoisted(() => ({ current: [] as unknown[][] }));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    SurfaceView: (props: Record<string, unknown>) => {
      surfaceProps.current.push(props);
      return null;
    },
    downloadCsv: (...args: unknown[]) => {
      csvCalls.current.push(args);
      return true;
    },
  };
});

import { QLEXPane } from "./QLEX";

const CATALOGUE = {
  count: 2,
  modules: [
    { id: "pricing", title: "Option pricing", count: 1 },
    { id: "rates", title: "Short-rate bonds", count: 1 },
  ],
  endpoints: [
    {
      id: "bs_price",
      module: "pricing",
      title: "Black-Scholes price and Greeks",
      description: "European option value.",
      params: [
        {
          name: "spot",
          label: "Spot",
          kind: "number",
          default: null,
          required: true,
          unit: "price",
          description: "",
          min: 0.000001,
        },
        {
          name: "vol",
          label: "Volatility",
          kind: "number",
          default: null,
          required: true,
          unit: "decimal",
          description: "",
          min: 0.0001,
          max: 5,
        },
        {
          name: "option_type",
          label: "Option type",
          kind: "choice",
          default: "call",
          required: false,
          unit: "",
          description: "",
          choices: ["call", "put"],
        },
      ],
      assumptions: ["Lognormal spot, constant volatility."],
      source: "showMe local computation.",
    },
    {
      id: "vasicek_yield_curve",
      module: "rates",
      title: "Vasicek yield curve",
      description: "Zero yields across maturities.",
      params: [
        {
          name: "a",
          label: "Mean reversion",
          kind: "number",
          default: 0.5,
          required: false,
          unit: "per year",
          description: "",
          min: 0.0001,
        },
      ],
      assumptions: ["Gaussian short rate."],
      source: "showMe local computation.",
    },
  ],
};

const PRICE_RESULT = {
  status: "ok",
  endpoint: "bs_price",
  title: "Black-Scholes price and Greeks",
  module: "pricing",
  inputs: {},
  outputs: { price: 10.45, delta: 0.63 },
  rows: [],
  series: [],
  warnings: [],
  errors: [],
  assumptions: ["Lognormal spot, constant volatility."],
  source: "showMe local computation.",
  as_of: "2026-11-29T10:00:00+00:00",
};

const CURVE_RESULT = {
  ...PRICE_RESULT,
  endpoint: "vasicek_yield_curve",
  outputs: {},
  series: [
    {
      name: "VASICEK zero yield",
      unit: "decimal",
      x_label: "maturity (years)",
      points: [
        [1, 0.04],
        [2, 0.041],
      ],
    },
  ],
};

beforeEach(() => {
  surfaceProps.current = [];
  csvCalls.current = [];
  window.localStorage.clear();
  sidecar.fetch.mockReset();
  sidecar.fetch.mockImplementation((path: string, init?: RequestInit) => {
    if (path === "/api/pricing-explorer/catalogue") return Promise.resolve(CATALOGUE);
    if (path === "/api/pricing-explorer/run") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { endpoint: string };
      return Promise.resolve(
        body.endpoint === "vasicek_yield_curve" ? CURVE_RESULT : PRICE_RESULT,
      );
    }
    return Promise.reject(new Error(`unexpected ${path}`));
  });
});

afterEach(() => {
  cleanup();
});

async function waitForTree() {
  await screen.findByRole("navigation", { name: "Endpoint tree" });
}

describe("QLEXPane", () => {
  it("loads the catalogue, shows the module tree and the generated form", async () => {
    render(<QLEXPane code="QLEX" />);
    await waitForTree();
    expect(sidecar.fetch).toHaveBeenCalledWith("/api/pricing-explorer/catalogue");
    const tree = screen.getByRole("navigation", { name: "Endpoint tree" });
    expect(within(tree).getByRole("button", { name: "Vasicek yield curve" })).toBeTruthy();
    expect(screen.getByLabelText("Spot")).toBeTruthy();
    expect(screen.getByLabelText("Volatility")).toBeTruthy();
    const option = screen.getByLabelText("Option type") as HTMLSelectElement;
    expect(option.value).toBe("call");
    expect(screen.getByText("Assumptions and source")).toBeTruthy();
  });

  it("filters the tree by search text", async () => {
    render(<QLEXPane code="QLEX" />);
    await waitForTree();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search endpoints" }), {
      target: { value: "vasicek" },
    });
    const tree = screen.getByRole("navigation", { name: "Endpoint tree" });
    expect(
      within(tree).queryByRole("button", { name: "Black-Scholes price and Greeks" }),
    ).toBeNull();
    expect(within(tree).getByRole("button", { name: "Vasicek yield curve" })).toBeTruthy();
  });

  it("names a missing required field and sends no request", async () => {
    render(<QLEXPane code="QLEX" />);
    await waitForTree();
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.some((a) => a.textContent?.includes("Spot is required."))).toBe(true);
    expect(sidecar.fetch.mock.calls.some((c) => c[0] === "/api/pricing-explorer/run")).toBe(
      false,
    );
  });

  it("runs a valid form, posts the typed parameters and shows the scalar table with its assumptions", async () => {
    render(<QLEXPane code="QLEX" />);
    await waitForTree();
    fireEvent.change(screen.getByLabelText("Spot"), { target: { value: "100" } });
    fireEvent.change(screen.getByLabelText("Volatility"), { target: { value: "0.2" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    const table = await screen.findByRole("table", { name: "Scalar outputs" });
    expect(within(table).getByText("10.45")).toBeTruthy();
    const post = sidecar.fetch.mock.calls.find((c) => c[0] === "/api/pricing-explorer/run");
    expect(post).toBeTruthy();
    const body = JSON.parse(String((post?.[1] as RequestInit).body));
    expect(body).toEqual({
      endpoint: "bs_price",
      params: { spot: 100, vol: 0.2, option_type: "call" },
    });
    expect(screen.getByText("Lognormal spot, constant volatility.")).toBeTruthy();
  });

  it("draws a curve in the chart view with the kit's numeric lines view", async () => {
    render(<QLEXPane code="QLEX" />);
    await waitForTree();
    fireEvent.click(screen.getByRole("button", { name: "Vasicek yield curve" }));
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    fireEvent.click(await screen.findByRole("tab", { name: "Chart" }));
    await waitFor(() => expect(surfaceProps.current.length).toBeGreaterThan(0));
    const last = surfaceProps.current[surfaceProps.current.length - 1] as {
      views: string[];
      data: { x: number[] };
    };
    expect(last.views).toEqual(["lines"]);
    expect(last.data.x).toEqual([1, 2]);
  });

  it("shows the server's per-parameter errors when the run is refused with 422", async () => {
    sidecar.fetch.mockImplementation((path: string) => {
      if (path === "/api/pricing-explorer/catalogue") return Promise.resolve(CATALOGUE);
      const err = Object.assign(new Error("422"), {
        status: 422,
        detail: {
          status: "input_error",
          errors: [{ param: "vol", message: "Volatility must be at most 5." }],
        },
      });
      return Promise.reject(err);
    });
    render(<QLEXPane code="QLEX" />);
    await waitForTree();
    fireEvent.change(screen.getByLabelText("Spot"), { target: { value: "100" } });
    fireEvent.change(screen.getByLabelText("Volatility"), { target: { value: "0.2" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByText("Volatility must be at most 5.")).toBeTruthy();
  });

  it("offers the CSV download and a JSON view of the same result", async () => {
    render(<QLEXPane code="QLEX" />);
    await waitForTree();
    fireEvent.change(screen.getByLabelText("Spot"), { target: { value: "100" } });
    fireEvent.change(screen.getByLabelText("Volatility"), { target: { value: "0.2" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    await screen.findByRole("table", { name: "Scalar outputs" });
    fireEvent.click(screen.getByRole("tab", { name: "CSV" }));
    fireEvent.click(await screen.findByRole("button", { name: "Download CSV" }));
    expect(csvCalls.current[0]?.[0]).toBe("qlex-bs_price");
    fireEvent.click(screen.getByRole("tab", { name: "JSON" }));
    expect(screen.getByLabelText("Result JSON").textContent).toContain('"price": 10.45');
  });
});
