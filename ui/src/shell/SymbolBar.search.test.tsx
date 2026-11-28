/**
 * SymbolBar — search contract (owner report 2026-11-13: "meta" opened
 * METAUSDT; then: add company-name search and an invalid-symbol warning).
 *
 *   - typing shows listed companies by ticker AND by name, with the name;
 *   - a company name opens its ticker ("apple" → AAPL);
 *   - a ticker / name with no US listing is not opened silently: the bar
 *     says so, offers the nearest companies and an explicit "open anyway";
 *   - symbols the directory does not cover (crypto, venue suffixes) open
 *     without any advice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const navigateMock = vi.fn();
vi.mock("@/lib/router", () => ({ navigate: (path: string) => navigateMock(path) }));

interface Row {
  symbol: string;
  name: string;
  exchange: string;
  asset_class: string;
}
const APPLE: Row = {
  symbol: "AAPL",
  name: "Apple Inc.",
  exchange: "Nasdaq",
  asset_class: "EQUITY",
};
const AMAT: Row = {
  symbol: "AMAT",
  name: "APPLIED MATERIALS INC /DE",
  exchange: "Nasdaq",
  asset_class: "EQUITY",
};
const META: Row = {
  symbol: "META",
  name: "Meta Platforms, Inc.",
  exchange: "Nasdaq",
  asset_class: "EQUITY",
};

const requests: string[] = [];
vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: vi.fn(async (path: string) => {
    requests.push(path);
    const url = new URL(path, "http://sidecar.test");
    if (url.pathname === "/api/symbol/search") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const results = [APPLE, AMAT, META].filter(
        (r) => r.symbol.toLowerCase().startsWith(q) || r.name.toLowerCase().startsWith(q),
      );
      return { query: q, results, directory: "ok" };
    }
    if (url.pathname === "/api/symbol/resolve") {
      const typed = (url.searchParams.get("symbol") ?? "").trim();
      const key = typed.toLowerCase();
      const base = {
        input: typed,
        asset_class: "EQUITY",
        suggestions: [],
        directory: "ok",
      };
      if (key === "apple")
        return { ...base, symbol: "AAPL", known: true, name: "Apple Inc." };
      if (key === "meta") return { ...base, symbol: "META", known: true, name: META.name };
      if (key === "zzzq")
        return { ...base, symbol: "ZZZQ", known: false, suggestions: [APPLE] };
      if (key === "btc")
        return { ...base, symbol: "BTCUSDT", asset_class: "CRYPTO", known: null };
      if (key === "thyao.is") return { ...base, symbol: "THYAO.IS", known: null };
      return { ...base, symbol: typed.toUpperCase(), known: null };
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
afterEach(() => {
  cleanup();
});

function mount() {
  render(<SymbolBar code="GP" symbol="NVDA" />);
  return screen.getByLabelText("Symbol") as HTMLInputElement;
}

async function typeAndGo(input: HTMLInputElement, text: string) {
  fireEvent.change(input, { target: { value: text } });
  await act(async () => {
    fireEvent.submit(input.closest("form") as HTMLFormElement);
  });
}

describe("type-ahead", () => {
  it("lists companies by name with ticker, name and venue", async () => {
    const input = mount();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "appl" } });
    const list = await screen.findByTestId("symbol-bar-suggest");
    await waitFor(() => expect(list.textContent).toContain("Apple Inc."));
    expect(list.textContent).toContain("AAPL");
    expect(list.textContent).toContain("APPLIED MATERIALS");
    expect(list.textContent).toContain("Nasdaq");
    expect(requests.some((r) => r.startsWith("/api/symbol/search?q=appl"))).toBe(true);
  });

  it("does not query the directory while the box still shows the pane's symbol", async () => {
    const input = mount();
    fireEvent.focus(input);
    await screen.findByTestId("symbol-bar-suggest"); // recents + defaults
    await new Promise((r) => setTimeout(r, 250));
    expect(requests.filter((r) => r.startsWith("/api/symbol/search"))).toHaveLength(0);
  });

  it("picking an option opens that symbol", async () => {
    const input = mount();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "meta" } });
    const option = await screen.findByText("Meta Platforms, Inc.");
    fireEvent.mouseDown(option);
    expect(navigateMock).toHaveBeenCalledWith("/symbol/META/GP");
  });

  it("arrow keys highlight an option and Enter opens it", async () => {
    const input = mount();
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "appl" } });
    await screen.findByText("Apple Inc.");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe("symbol-bar-options-GP-0");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(navigateMock).toHaveBeenCalledWith("/symbol/AAPL/GP");
  });

  it("Escape closes the list", async () => {
    const input = mount();
    fireEvent.focus(input);
    await screen.findByTestId("symbol-bar-suggest");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByTestId("symbol-bar-suggest")).toBeNull();
  });
});

describe("submit", () => {
  it("a company name opens its ticker", async () => {
    const input = mount();
    await typeAndGo(input, "apple");
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/symbol/AAPL/GP"));
  });

  it("a lower-case ticker opens the equity, never a made-up USDT pair", async () => {
    const input = mount();
    await typeAndGo(input, "meta");
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/symbol/META/GP"));
    expect(navigateMock).not.toHaveBeenCalledWith("/symbol/METAUSDT/GP");
  });

  it("an unlisted ticker is not opened: the bar explains and offers matches", async () => {
    const input = mount();
    await typeAndGo(input, "zzzq");
    const notice = await screen.findByTestId("symbol-bar-notice");
    expect(notice.textContent).toContain("No US-listed company matches “zzzq”.");
    expect(navigateMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTitle("AAPL — Apple Inc."));
    expect(navigateMock).toHaveBeenCalledWith("/symbol/AAPL/GP");
    expect(screen.queryByTestId("symbol-bar-notice")).toBeNull();
  });

  it("'open anyway' opens the symbol exactly as resolved", async () => {
    const input = mount();
    await typeAndGo(input, "zzzq");
    fireEvent.click(await screen.findByTestId("symbol-bar-open-anyway"));
    expect(navigateMock).toHaveBeenCalledWith("/symbol/ZZZQ/GP");
  });

  it.each([
    ["btc", "/symbol/BTCUSDT/GP"],
    ["THYAO.IS", "/symbol/THYAO.IS/GP"],
  ])("symbols outside the directory (%s) open without advice", async (typed, path) => {
    const input = mount();
    await typeAndGo(input, typed);
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith(path));
    expect(screen.queryByTestId("symbol-bar-notice")).toBeNull();
  });

  it("typing again clears the advice", async () => {
    const input = mount();
    await typeAndGo(input, "zzzq");
    await screen.findByTestId("symbol-bar-notice");
    fireEvent.change(input, { target: { value: "zz" } });
    expect(screen.queryByTestId("symbol-bar-notice")).toBeNull();
  });
});
