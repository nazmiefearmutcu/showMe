/**
 * SymbolBar — asset-type slash scope ("/crypto btc", "/stock apple").
 *
 * The prefix narrows the type-ahead to one asset class on the backend; the
 * FX / ETF / index scopes have no free directory, so they say so instead of
 * offering guessed symbols.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const navigateMock = vi.fn();
vi.mock("@/lib/router", () => ({ navigate: (path: string) => navigateMock(path) }));

const requests: string[] = [];
vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: vi.fn(async (path: string) => {
    requests.push(path);
    const url = new URL(path, "http://sidecar.test");
    if (url.pathname === "/api/symbol/search") {
      const assetClass = url.searchParams.get("asset_class");
      if (assetClass === "CRYPTO") {
        return {
          query: url.searchParams.get("q"),
          results: [
            {
              symbol: "BTCUSDT",
              name: "Bitcoin",
              exchange: "Crypto",
              asset_class: "CRYPTO",
            },
          ],
          directory: "ok",
          asset_class: "CRYPTO",
          scope: "listed",
        };
      }
      if (assetClass) {
        return {
          query: url.searchParams.get("q"),
          results: [],
          directory: "ok",
          scope: "not_listed",
        };
      }
      return { query: url.searchParams.get("q"), results: [], directory: "ok" };
    }
    if (url.pathname === "/api/symbol/resolve") {
      const typed = (url.searchParams.get("symbol") ?? "").trim();
      return {
        input: typed,
        symbol: typed.toUpperCase(),
        asset_class: "EQUITY",
        changed: false,
        known: null,
        suggestions: [],
        directory: "ok",
      };
    }
    throw new Error(`unexpected request ${path}`);
  }),
}));

import { SymbolBar } from "./SymbolBar";

beforeEach(() => {
  cleanup();
  localStorage.clear();
  navigateMock.mockClear();
  requests.length = 0;
});
afterEach(() => cleanup());

function mount() {
  render(<SymbolBar code="GP" symbol="NVDA" />);
  return screen.getByLabelText("Symbol") as HTMLInputElement;
}

describe("asset-type scope", () => {
  it("sends the asset class and searches the scope term, not the prefix", async () => {
    const input = mount();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "/crypto bit" } });
    await waitFor(() =>
      expect(
        requests.some((r) => r.includes("q=bit") && r.includes("asset_class=CRYPTO")),
      ).toBe(true),
    );
    expect(requests.every((r) => !r.includes("%2Fcrypto") && !r.includes("q=%2F"))).toBe(
      true,
    );
  });

  it("offers only the scoped asset type's matches", async () => {
    const input = mount();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "/crypto bit" } });
    const list = await screen.findByTestId("symbol-bar-suggest");
    await waitFor(() => expect(list.textContent).toContain("BTCUSDT"));
    expect(list.textContent).not.toContain("NVDA");
  });

  it("Enter opens the best match of the scoped type", async () => {
    const input = mount();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "/crypto bit" } });
    await waitFor(() =>
      expect(requests.some((r) => r.includes("asset_class=CRYPTO"))).toBe(true),
    );
    await screen.findByText("Bitcoin");
    await act(async () => {
      fireEvent.submit(input.closest("form") as HTMLFormElement);
    });
    expect(navigateMock).toHaveBeenCalledWith("/symbol/BTCUSDT/GP");
  });

  it("Enter on a changed scope never opens a row fetched for the previous draft", async () => {
    const input = mount();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "/crypto bit" } });
    await screen.findByText("Bitcoin");
    fireEvent.change(input, { target: { value: "/fx eur" } });
    await act(async () => {
      fireEvent.submit(input.closest("form") as HTMLFormElement);
    });
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("an unlisted asset type opens nothing and offers no guessed symbols", async () => {
    const input = mount();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "/fx eur" } });
    await waitFor(() =>
      expect(requests.some((r) => r.includes("asset_class=FX"))).toBe(true),
    );
    await act(async () => {
      fireEvent.submit(input.closest("form") as HTMLFormElement);
    });
    expect(navigateMock).not.toHaveBeenCalled();
  });
});
