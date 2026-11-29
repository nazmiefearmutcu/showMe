/**
 * WATCH list menu: a regional basket preset becomes a named list seeded with the
 * basket's members, through the existing list-creation path. The catalogue comes
 * from the ASIA catalog view; no quote request is made while building the list.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runFunctionMock = vi.fn();
vi.mock("@/lib/functions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/functions")>();
  return { ...actual, runFunction: (...args: unknown[]) => runFunctionMock(...args) };
});
vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: vi.fn(async () => ({ data: { ohlcv: [] } })),
}));
vi.mock("@/lib/tauri", () => ({
  isInTauri: () => false,
  invoke: vi.fn(),
}));

import { WATCHPane } from "./WATCH";
import { __activeRowsForTests, resetWatchlistStoreForTests } from "@/lib/watchlist";

const CATALOG = {
  rows: [
    {
      basket: "india",
      basket_label: "India NSE large caps",
      symbol: "RELIANCE.NS",
      name: "Reliance",
    },
    {
      basket: "india",
      basket_label: "India NSE large caps",
      symbol: "TCS.NS",
      name: "TCS",
    },
    {
      basket: "japan",
      basket_label: "Japan TSE large caps",
      symbol: "7203.T",
      name: "Toyota",
    },
  ],
};

beforeEach(() => {
  resetWatchlistStoreForTests();
  localStorage.clear();
  runFunctionMock.mockReset();
  runFunctionMock.mockResolvedValue({ data: CATALOG });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("WATCH — regional basket presets", () => {
  it("loads the catalogue without quotes and offers each basket with its member count", async () => {
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    const select = screen.getByRole("combobox", {
      name: "Create a list from a regional basket",
    });
    fireEvent.focus(select);
    await waitFor(() =>
      expect(
        screen.getByRole("option", { name: "India NSE large caps (2)" }),
      ).toBeInTheDocument(),
    );
    expect(
      screen.getByRole("option", { name: "Japan TSE large caps (1)" }),
    ).toBeInTheDocument();
    expect(runFunctionMock).toHaveBeenCalledWith("ASIA", {
      params: { view: "baskets", basket: "catalog" },
    });
  });

  it("picking a basket creates a list named after it, seeded with its members, and makes it active", async () => {
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    const select = screen.getByRole("combobox", {
      name: "Create a list from a regional basket",
    });
    fireEvent.focus(select);
    await waitFor(() =>
      expect(
        screen.getByRole("option", { name: "India NSE large caps (2)" }),
      ).toBeInTheDocument(),
    );
    fireEvent.change(select, { target: { value: "india" } });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^India NSE large caps/ })).toHaveAttribute(
        "aria-pressed",
        "true",
      ),
    );
    expect(screen.getByText(/India NSE large caps: 2 added/)).toBeInTheDocument();
    expect(__activeRowsForTests().map((r) => r.symbol)).toEqual(["RELIANCE.NS", "TCS.NS"]);
  });

  it("names the state when the catalogue cannot be read, and offers no fake presets", async () => {
    runFunctionMock.mockRejectedValue(new Error("sidecar offline"));
    render(<WATCHPane code="WATCH" symbol={undefined} />);
    const select = screen.getByRole("combobox", {
      name: "Create a list from a regional basket",
    });
    fireEvent.focus(select);
    await waitFor(() =>
      expect(
        screen.getByRole("option", { name: "Baskets unavailable" }),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByRole("option", { name: /India/ })).toBeNull();
  });
});
