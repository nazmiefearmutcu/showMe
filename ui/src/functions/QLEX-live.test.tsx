import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sidecar = vi.hoisted(() => ({ fetch: vi.fn() }));

vi.mock("@/lib/sidecar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sidecar")>();
  return { ...actual, sidecarFetch: sidecar.fetch };
});

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return { ...actual, SurfaceView: () => null };
});

import { QLEXPane } from "./QLEX";

const CATALOGUE = {
  count: 1,
  modules: [{ id: "pricing", title: "Option pricing", count: 1 }],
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
          name: "strike",
          label: "Strike",
          kind: "number",
          default: null,
          required: true,
          unit: "price",
          description: "",
          min: 0.000001,
        },
      ],
      assumptions: ["Lognormal spot."],
      source: "showMe local computation.",
    },
  ],
};

beforeEach(() => {
  window.localStorage.clear();
  sidecar.fetch.mockReset();
  sidecar.fetch.mockImplementation((path: string) => {
    if (path === "/api/pricing-explorer/catalogue") return Promise.resolve(CATALOGUE);
    if (path.startsWith("/api/pricing-explorer/live-spot")) {
      return Promise.resolve({
        status: "ok",
        symbol: "AAPL",
        spot: 101.5,
        source: "yfinance option chain snapshot (keyless)",
        as_of: "2026-11-29T10:00:00+00:00",
        reason: null,
      });
    }
    return Promise.reject(new Error("unexpected " + path));
  });
});

afterEach(() => {
  cleanup();
});

const RATE_CATALOGUE = {
  count: 1,
  modules: [{ id: "pricing", title: "Option pricing", count: 1 }],
  endpoints: [
    {
      id: "bs_price",
      module: "pricing",
      title: "Black-Scholes price and Greeks",
      description: "European option value.",
      params: [
        {
          name: "rate",
          label: "Risk-free rate",
          kind: "number",
          default: 0.04,
          required: false,
          unit: "decimal",
          description: "",
          min: -0.2,
          max: 1,
        },
      ],
      assumptions: ["Flat rates."],
      source: "showMe local computation.",
    },
  ],
};

describe("QLEX FRED rate", () => {
  it("fills the rate from the allowlisted FRED series as a decimal, with its date and source", async () => {
    sidecar.fetch.mockImplementation((path: string) => {
      if (path === "/api/pricing-explorer/catalogue") return Promise.resolve(RATE_CATALOGUE);
      if (path.startsWith("/api/pricing-explorer/fred-rate")) {
        return Promise.resolve({
          status: "ok",
          series: "DGS10",
          rate: 0.0425,
          percent: 4.25,
          date: "2026-11-27",
          label: "10-year Treasury constant maturity",
          source: "FRED, Federal Reserve Bank of St. Louis (keyless CSV)",
          as_of: "2026-11-29T10:00:00+00:00",
          reason: null,
        });
      }
      return Promise.reject(new Error("unexpected " + path));
    });
    render(<QLEXPane code="QLEX" />);
    await screen.findByRole("navigation", { name: "Endpoint tree" });
    fireEvent.change(screen.getByLabelText("FRED Treasury series"), {
      target: { value: "DGS10" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Fill rate from FRED" }));
    await waitFor(() =>
      expect((screen.getByLabelText("Risk-free rate") as HTMLInputElement).value).toBe("0.0425"),
    );
    const call = sidecar.fetch.mock.calls.find((c) =>
      String(c[0]).startsWith("/api/pricing-explorer/fred-rate"),
    );
    expect(String(call?.[0])).toBe("/api/pricing-explorer/fred-rate?series=DGS10");
    expect(screen.getByText(/4.25% on 2026-11-27/)).toBeTruthy();
  });

  it("shows the provider's named state and leaves the rate untouched when FRED is unavailable", async () => {
    sidecar.fetch.mockImplementation((path: string) => {
      if (path === "/api/pricing-explorer/catalogue") return Promise.resolve(RATE_CATALOGUE);
      if (path.startsWith("/api/pricing-explorer/fred-rate")) {
        return Promise.resolve({
          status: "provider_unavailable",
          series: "DGS3MO",
          rate: null,
          percent: null,
          date: null,
          label: "3-month Treasury constant maturity",
          source: "FRED",
          as_of: "2026-11-29T10:00:00+00:00",
          reason: "FRED could not be reached: timeout",
        });
      }
      return Promise.reject(new Error("unexpected " + path));
    });
    render(<QLEXPane code="QLEX" />);
    await screen.findByRole("navigation", { name: "Endpoint tree" });
    fireEvent.click(screen.getByRole("button", { name: "Fill rate from FRED" }));
    expect(await screen.findByText("FRED could not be reached: timeout")).toBeTruthy();
    expect((screen.getByLabelText("Risk-free rate") as HTMLInputElement).value).toBe("0.04");
  });
});

describe("QLEX live spot", () => {
  it("fills the spot input from the live chain for the typed ticker, with its source and time", async () => {
    render(<QLEXPane code="QLEX" />);
    await screen.findByRole("navigation", { name: "Endpoint tree" });
    fireEvent.change(screen.getByLabelText("Ticker for live spot"), {
      target: { value: "aapl" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Fill spot from live chain" }));
    await waitFor(() =>
      expect((screen.getByLabelText("Spot") as HTMLInputElement).value).toBe("101.5"),
    );
    const call = sidecar.fetch.mock.calls.find((c) =>
      String(c[0]).startsWith("/api/pricing-explorer/live-spot"),
    );
    expect(String(call?.[0])).toBe("/api/pricing-explorer/live-spot?symbol=aapl");
    expect(screen.getByText(/as of 2026-11-29T10:00:00/)).toBeTruthy();
  });

  it("names the missing ticker without calling the provider", async () => {
    render(<QLEXPane code="QLEX" />);
    await screen.findByRole("navigation", { name: "Endpoint tree" });
    fireEvent.click(screen.getByRole("button", { name: "Fill spot from live chain" }));
    expect(await screen.findByText("Type a ticker first.")).toBeTruthy();
    expect(sidecar.fetch.mock.calls.some((c) => String(c[0]).includes("live-spot"))).toBe(
      false,
    );
  });
});
