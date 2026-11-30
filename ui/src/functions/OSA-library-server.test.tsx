/**
 * OSA strategy library backed by the app (server-side): the library loads from
 * GET /api/osa/strategies, saves POST, deletes DELETE. When the app library
 * does not answer, the browser copy is shown and labelled as such.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OSAPane } from "./OSA";

const { sidecarFetch, mockFn } = vi.hoisted(() => ({
  sidecarFetch: vi.fn(),
  mockFn: {
    state: "ok" as "idle" | "loading" | "ok" | "error" | "refreshing",
    data: undefined as { data?: unknown } | undefined,
  },
}));

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: (...args: unknown[]) => sidecarFetch(...args),
}));

vi.mock("@/lib/functions", () => ({
  runFunction: vi.fn(),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: null,
    refetch: vi.fn(),
  }),
}));

const TWO_LEGS = [
  { qty: 1, strike: 190, type: "CALL", expiry: 0.5, vol: 0.3, expiryDate: "2026-12-18" },
  { qty: -1, strike: 200, type: "CALL", expiry: 0.5, vol: 0.3, expiryDate: "2026-12-18" },
];

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("showme.osa.legs", JSON.stringify(TWO_LEGS));
  mockFn.state = "ok";
  mockFn.data = undefined;
  sidecarFetch.mockReset();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("OSA library on the app", () => {
  it("shows the app library when it answers, and mirrors it to the browser copy", async () => {
    sidecarFetch.mockResolvedValue({
      status: "ok",
      count: 1,
      strategies: [
        {
          name: "Server spread",
          preset: "custom",
          saved_at: "2026-11-01T00:00:00Z",
          legs: [
            {
              qty: 1,
              type: "CALL",
              strike: 150,
              expiry_date: "2026-12-18",
              expiry: null,
              vol: null,
            },
          ],
        },
      ],
    });
    render(<OSAPane code="OSA" symbol="SPY" />);
    expect(
      await screen.findByRole("button", { name: "Load Server spread" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/app library \(saved on this machine\)/)).toBeInTheDocument();
    const mirrored = JSON.parse(localStorage.getItem("showme.osa.library") ?? "[]");
    expect(mirrored[0].legs[0].expiryDate).toBe("2026-12-18");
  });

  it("says so plainly and keeps the browser copy when the app library does not answer", async () => {
    sidecarFetch.mockRejectedValue(new Error("sidecar offline"));
    localStorage.setItem(
      "showme.osa.library",
      JSON.stringify([
        {
          name: "Local only",
          savedAt: "",
          preset: "custom",
          legs: [{ qty: 1, strike: 100, type: "CALL", expiry: null, vol: null }],
        },
      ]),
    );
    render(<OSAPane code="OSA" symbol="SPY" />);
    expect(
      await screen.findByText(/this browser only: the app library is unavailable/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Load Local only" })).toBeInTheDocument();
  });

  it("posts a saved strategy to the app library with each leg's expiry date", async () => {
    sidecarFetch.mockResolvedValue({ status: "ok", strategies: [] });
    render(<OSAPane code="OSA" symbol="SPY" />);
    await waitFor(() => expect(sidecarFetch).toHaveBeenCalled());
    sidecarFetch.mockReset();
    sidecarFetch.mockResolvedValue({ status: "ok", strategy: {} });
    fireEvent.change(screen.getByLabelText("Name for the strategy to save"), {
      target: { value: "AAPL spread" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save strategy" }));
    await waitFor(() => expect(sidecarFetch).toHaveBeenCalledTimes(1));
    const [path, init] = sidecarFetch.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/api/osa/strategies");
    expect(init.method).toBe("POST");
    const body = JSON.parse(String(init.body));
    expect(body.name).toBe("AAPL spread");
    expect(body.legs[0].expiry_date).toBe("2026-12-18");
    expect(
      await screen.findByText(/Saved "AAPL spread" to the app library/),
    ).toBeInTheDocument();
  });

  it("shows the stored expiry date in the editor after a reload", async () => {
    sidecarFetch.mockRejectedValue(new Error("offline"));
    render(<OSAPane code="OSA" symbol="SPY" />);
    expect((screen.getByLabelText("Leg 1 expiry date") as HTMLInputElement).value).toBe(
      "2026-12-18",
    );
  });
});
